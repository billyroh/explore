/**
 * Translates the agent-device commands Explore sends into actions on one browser page, and the page's answers into
 * agent-device's JSON envelopes, so capture drives a web app the way it drives a simulator. Pure: the page, the clock,
 * the network activity and JavaScript dialogs are injected, so the translation is tested against a fake page. The
 * functions passed to `page.evaluate` run in the page and must stay self-contained.
 */
import { CONTROLLER_SESSION } from "./common.js";

/** The playwright-core release this controller drives Chromium with; `--version` prints it. */
export const BROWSER_CONTROLLER_VERSION = "1.62.1";

export type Rect = { x: number; y: number; width: number; height: number };
export type ColorScheme = "light" | "dark";

/** What the controller keeps between commands, mirrored to the per-run state file. */
export type BrowserBridgeState = {
  /** The served app's origin: the app identity (`appBundleId`) of every answer, and where an app link without a URL goes. */
  origin: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  colorScheme: ColorScheme;
  generation: number;
  refs?: Record<string, { rect: Rect; type: string; secure?: boolean }>;
  /** A page load or history step since the last `wait stable`: the next one also waits for the network and fonts. */
  navigated?: boolean;
};

/** The part of a Playwright page the driver uses. */
export type DriverPage = {
  url(): string;
  title(): Promise<string>;
  goto(url: string, options: { waitUntil: "load"; timeout: number }): Promise<unknown>;
  goBack(options: { waitUntil: "commit"; timeout: number }): Promise<unknown>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  screenshot(options: { path: string; type: "png"; scale: "device"; caret: "hide"; timeout: number; fullPage?: boolean; clip?: Rect }): Promise<Buffer>;
  setViewportSize?(size: { width: number; height: number }): Promise<void>;
  mouse: { click(x: number, y: number): Promise<void>; move(x: number, y: number): Promise<void>; wheel(deltaX: number, deltaY: number): Promise<void> };
  keyboard: { type(text: string): Promise<void>; insertText(text: string): Promise<void>; press(key: string): Promise<void> };
  emulateMedia(options: { colorScheme: ColorScheme }): Promise<void>;
};

/** An error the page raised: an uncaught exception (`uncaught`) or a `console.error` call (`console`). */
export type PageError = { kind: "uncaught" | "console"; message: string };

export type BrowserDriverContext = {
  page: DriverPage;
  state: BrowserBridgeState;
  /** The browser's own name and version, reported as the device. */
  browserName: string;
  sleep: (milliseconds: number) => Promise<void>;
  now: () => number;
  /** Requests in flight on the page, and when the last one started or ended (on `now`'s clock). */
  network?: { inflight(): number; lastActivity(): number };
  /** The page's session history position, to tell a back with nowhere to go from one that changed nothing. */
  history?: () => Promise<{ index: number; length: number }>;
  /** A JavaScript dialog (alert, confirm, prompt) the page is blocked on. */
  dialog?: { pending(): { type: string; message: string } | undefined; accept(): Promise<void>; dismiss(): Promise<void> };
  /** The errors the page raised since the driver last loaded a page; `clear` forgets them when it loads the next. */
  pageErrors?: { list(): PageError[]; clear(): void };
};

/**
 * How long one step may take before its command fails, so a page that hangs (a script in an endless loop, a load that
 * never ends) fails that command and the host goes on with the next. Each is under the 60 s a caller gives a command
 * (route-capture.ts `controller`), so the caller reads the driver's own failure, not its own timeout.
 */
export const DRIVER_TIMEOUTS_MS = {
  /** A page load: an app link, a relaunch. */
  goto: 40_000,
  /** A history step. */
  back: 20_000,
  /** One screenshot. */
  screenshot: 30_000,
  /** A read or small action in the page (a snapshot, a field's text, a click), beyond any wait it was asked for. */
  step: 15_000,
} as const;

/**
 * The longest one command may run in the host before it answers that the command failed and goes on with the next
 * (browser-host.ts). The steps above end sooner; this catches anything they miss. Under the 60 s a caller allows.
 */
export const HOST_COMMAND_TIMEOUT_MS = 50_000;

/**
 * The tallest a full-page screenshot gets, in viewport heights. Six reach the end of a long list or settings page (an
 * 80-row log at 1280x800 is about 4 150 px, past four). A page taller than this is captured down to that depth and the
 * result says it was cut: an endless feed would otherwise make an image too large to compare or review (at 1280x800,
 * six screens are a 1280x4800 PNG, 2560x9600 at 2x).
 */
export const FULL_PAGE_MAX_SCREENS = 6;

export type BridgeResult = { exitCode: number; stdout: string };

const success = (data: Record<string, unknown>): BridgeResult => ({ exitCode: 0, stdout: JSON.stringify({ success: true, data }) });
const failure = (code: string, message: string, details?: Record<string, unknown>): BridgeResult =>
  ({ exitCode: 1, stdout: JSON.stringify({ success: false, error: { code, message, ...(details ? { details } : {}) } }) });

class DriverFailure extends Error {
  constructor(readonly code: string, message: string, readonly details?: Record<string, unknown>) { super(message); }
}

/** Fails with a COMMAND_FAILED that names the step when `work` has not finished within `milliseconds`. */
export async function bounded<T>(what: string, milliseconds: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DriverFailure("COMMAND_FAILED", `The page did not finish ${what} within ${Math.round(milliseconds / 1_000)} s.`,
      { reason: "browser_step_timeout", step: what, timeoutMs: milliseconds })), milliseconds);
  });
  // A step that ends after it was given up on must not surface as an unhandled rejection.
  work.catch(() => {});
  try { return await Promise.race([work, expired]); } finally { clearTimeout(timer); }
}

/** The first line of an error message, at most 300 characters. */
const firstLine = (message: string) => { const line = message.trim().split("\n")[0]!.trim(); return line.length > 300 ? `${line.slice(0, 299)}…` : line; };

/**
 * The page's errors as a command reports them: each one (at most 10) in `pageErrors`, and a warning naming the first
 * uncaught one, since a page that threw while it rendered can show nothing at all.
 */
export function pageErrorReport(errors: readonly PageError[]): { pageErrors?: PageError[]; warnings: string[] } {
  if (!errors.length) return { warnings: [] };
  const thrown = errors.filter(error => error.kind === "uncaught");
  return { pageErrors: errors.slice(0, 10).map(error => ({ kind: error.kind, message: firstLine(error.message) })),
    warnings: thrown.length ? [`The page threw an error${thrown.length > 1 ? ` (${thrown.length} in all)` : ""}: ${firstLine(thrown[0]!.message)}`] : [] };
}

/** agent-device's flags after a command. The browser needs none of the device ones; unknown `--flags` are dropped too. */
const VALUE_FLAGS = new Set(["--session", "--device", "--platform", "--level", "--udid", "--serial", "--scope", "--bundle-id", "--timeout", "--out", "--count", "--delay"]);

export function parseCommand(argv: readonly string[]): { positional: string[]; flags: Record<string, string | true> } {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]!;
    if (value === "--") { positional.push(...argv.slice(index + 1)); break; }
    if (VALUE_FLAGS.has(value)) { flags[value.slice(2)] = argv[index + 1] ?? ""; index++; continue; }
    if (/^--[a-z][a-z0-9-]*$/.test(value)) { flags[value.slice(2)] = true; continue; }
    positional.push(value);
  }
  return { positional, flags };
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const centre = (rect: Rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });

/**
 * Where an app link opens in the browser. http and https URLs open as they are. A custom-scheme link
 * (`myapp://settings/profile`, `myapp:///settings`) or an Expo Go link (`exp://host:8081/--/settings`) opens the same
 * path on the served origin, the way Expo Router maps a link to a route.
 */
export function browserUrl(link: string, origin: string): string {
  const url = new URL(link);
  if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  let path: string;
  if (/^exps?:$/.test(url.protocol)) {
    const marker = url.pathname.indexOf("/--/");
    path = marker >= 0 ? url.pathname.slice(marker + 3) : "/";
  } else {
    path = `${url.host ? `/${url.host}` : ""}${url.pathname}`;
  }
  if (!path.startsWith("/")) path = `/${path}`;
  return new URL(`${path}${url.search}${url.hash}`, origin).href;
}

/** A page's identity as Explore checks it: the origin it shows, when it shows an http(s) page. */
export function pageOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch { return undefined; }
}

/** Whether a value names the origin itself (`http://host:port` or `http://host:port/`), not a page within it. */
function isOrigin(value: string, origin: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === new URL(origin).origin && url.pathname === "/" && !url.search && !url.hash;
  } catch { return false; }
}

/** One element as the page reports it (see readDom). */
export type DomNode = {
  depth: number; parentIndex?: number; type: string; role?: string; label?: string; identifier?: string; value?: string;
  rect: Rect; enabled: boolean; hittable: boolean; selected?: boolean; secure?: boolean;
};
export type DomRead = { title: string; url: string; viewport: { width: number; height: number }; nodes: DomNode[]; truncated: boolean };

/** The most nodes one snapshot returns; Explore refuses more than 20 000. */
export const MAX_SNAPSHOT_NODES = 15_000;

/**
 * The page as agent-device's snapshot: an `Application` root sized to the viewport (in CSS pixels, the coordinate space
 * of every rect and tap), then each element in document order. Refs are pinned by the snapshot's refsGeneration.
 */
export function snapshotFromDom(read: DomRead) {
  const { width, height } = read.viewport;
  const nodes: Record<string, unknown>[] = [];
  const refs: NonNullable<BrowserBridgeState["refs"]> = {};
  const rootRect = { x: 0, y: 0, width, height };
  nodes.push({ depth: 0, index: 0, type: "Application", ref: "e1", rect: rootRect, ...(read.title ? { label: read.title } : {}), enabled: true, hittable: false });
  refs.e1 = { rect: rootRect, type: "Application" };
  for (const node of read.nodes) {
    const index = nodes.length;
    const ref = `e${index + 1}`;
    const { depth, type, secure, parentIndex, ...rest } = node;
    // The page numbers its nodes from 0 without the root, which is index 0 here.
    nodes.push({ depth, index, parentIndex: parentIndex === undefined ? 0 : parentIndex + 1, type, ref, ...rest });
    refs[ref] = { rect: node.rect, type: node.type, ...(secure ? { secure: true } : {}) };
  }
  return { nodes, refs };
}

/**
 * Reads the page's elements. Runs in the page: everything it uses is defined inside it.
 *
 * An element is reported when it is rendered, not hidden from accessibility (aria-hidden, inert), and at least partly
 * inside the viewport and every scrolling ancestor; and when it says something: a role (explicit, or implied by its
 * tag), an identifier (data-testid, else id, as React Native Web renders testID and nativeID), an aria-label, or text
 * of its own. Inside a control (a button, link, field...) only nested controls and identified elements are reported:
 * the control's label already holds its text, as on iOS. The route marker, a 1x1 div with a testID and an
 * aria-label, is reported as an `Other` node with that identifier and label.
 */
export function readDom(options: { maxNodes: number }): DomRead {
  type Box = { x: number; y: number; width: number; height: number };
  const viewport: Box = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  const nodes: DomNode[] = [];
  let truncated = false;
  const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim().slice(0, 1_000);
  const intersect = (a: Box, b: Box): Box | undefined => {
    const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width), bottom = Math.min(a.y + a.height, b.y + b.height);
    return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : undefined;
  };
  const round = (value: number) => Math.round(value * 100) / 100;
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE", "BR", "WBR"]);
  const GENERIC = new Set(["presentation", "none", "generic"]);
  const CONTROLS = new Set(["button", "link", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "checkbox", "switch", "radio",
    "option", "textbox", "searchbox", "combobox", "slider", "spinbutton", "img", "image"]);
  const TYPES: Record<string, string> = {
    button: "Button", link: "Link", tab: "Tab", menuitem: "MenuItem", menuitemcheckbox: "MenuItem", menuitemradio: "MenuItem",
    checkbox: "CheckBox", switch: "Switch", radio: "RadioButton", option: "Cell", listitem: "Cell", textbox: "TextField",
    searchbox: "SearchField", combobox: "PopUpButton", slider: "Slider", spinbutton: "TextField", img: "Image", image: "Image",
    heading: "Heading", tablist: "TabBar", alert: "Other", dialog: "Other", alertdialog: "Other", progressbar: "ProgressIndicator",
  };
  const implicitRole = (element: Element): string | undefined => {
    const tag = element.tagName;
    if (tag === "A" || tag === "AREA") return element.hasAttribute("href") ? "link" : undefined;
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "SELECT") return "combobox";
    if (tag === "IMG") return normalize(element.getAttribute("alt")) ? "img" : undefined;
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "INPUT") {
      const type = ((element as HTMLInputElement).type || "text").toLowerCase();
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "search") return "searchbox";
      if (type === "hidden" || type === "file" || type === "color") return undefined;
      return "textbox";
    }
    if ((element as HTMLElement).isContentEditable && element.getAttribute("contenteditable") !== null) return "textbox";
    return undefined;
  };
  const labelledBy = (element: Element) => {
    const ids = element.getAttribute("aria-labelledby");
    if (!ids) return "";
    return normalize(ids.split(/\s+/).map(id => document.getElementById(id)?.textContent ?? "").join(" "));
  };
  const directText = (element: Element) => {
    let text = "";
    for (const child of Array.from(element.childNodes)) if (child.nodeType === Node.TEXT_NODE) text += child.textContent ?? "";
    return normalize(text);
  };
  const hits = (element: Element, box: Box) => {
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    if (!hit) return false;
    if (hit === element || element.contains(hit)) return true;
    const label = hit.closest("label");
    return !!label && (label as HTMLLabelElement).control === element;
  };
  const visit = (element: Element, depth: number, parentIndex: number | undefined, clip: Box, inside: "control" | "text" | undefined) => {
    if (SKIP.has(element.tagName)) return;
    if (element.getAttribute("aria-hidden") === "true" || element.hasAttribute("inert")) return;
    const style = window.getComputedStyle(element);
    if (style.display === "none") return;
    const bounds = element.getBoundingClientRect();
    const box: Box = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    const ownClip = style.position === "fixed" ? viewport : clip;
    const shown = style.visibility === "visible" && box.width > 0 && box.height > 0 ? intersect(box, ownClip) : undefined;
    const explicit = (element.getAttribute("role") ?? "").trim().split(/\s+/)[0]!.toLowerCase();
    const role = explicit && !GENERIC.has(explicit) ? explicit : implicitRole(element);
    const identifier = normalize(element.getAttribute("data-testid")) || normalize(element.id) || undefined;
    const ariaLabel = normalize(element.getAttribute("aria-label")) || labelledBy(element);
    const ownText = directText(element);
    const control = !!role && CONTROLS.has(role);
    let kind: "control" | "heading" | "text" | "other" | undefined;
    if (control) kind = "control";
    else if (inside && !identifier) kind = undefined;
    else if (role === "heading") kind = "heading";
    else if (ownText) kind = "text";
    else if (identifier || ariaLabel || (role && TYPES[role])) kind = "other";
    let index = parentIndex;
    let childDepth = depth;
    let childInside = inside;
    if (kind && shown) {
      if (nodes.length >= options.maxNodes) { truncated = true; return; }
      const tag = element.tagName;
      const input = tag === "INPUT" ? element as HTMLInputElement : undefined;
      const field = role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "combobox";
      const secure = input?.type.toLowerCase() === "password";
      let label = ariaLabel;
      if (!label && tag === "IMG") label = normalize(element.getAttribute("alt"));
      if (!label && field) {
        const labels = (element as HTMLInputElement).labels;
        label = labels && labels.length ? normalize(Array.from(labels).map(item => item.textContent ?? "").join(" ")) : "";
        if (!label) label = normalize(element.getAttribute("placeholder"));
      }
      if (!label && !field && kind !== "other") label = normalize((element as HTMLElement).innerText ?? element.textContent);
      if (!label && kind === "other") label = ownText;
      let value: string | undefined;
      let selected = element.getAttribute("aria-selected") === "true";
      const checked = element.getAttribute("aria-checked");
      if (input && (input.type === "checkbox" || input.type === "radio")) { value = input.checked ? "1" : "0"; selected ||= input.checked; }
      else if (checked === "true" || checked === "false") { value = checked === "true" ? "1" : "0"; selected ||= checked === "true"; }
      else if (tag === "SELECT") { const select = element as HTMLSelectElement; value = normalize(select.selectedOptions[0]?.textContent ?? select.value); }
      else if (input || tag === "TEXTAREA") { const text = (element as HTMLInputElement).value; value = secure ? "•".repeat(text.length) : text; }
      else if (field && (element as HTMLElement).isContentEditable) value = (element as HTMLElement).innerText;
      const enabled = !(element as HTMLInputElement).disabled && element.getAttribute("aria-disabled") !== "true";
      const type = secure ? "SecureTextField" : kind === "text" ? "StaticText" : (role && TYPES[role]) ?? "Other";
      index = nodes.length;
      nodes.push({ depth: depth + 1, ...(parentIndex === undefined ? {} : { parentIndex }), type, ...(role ? { role } : {}),
        ...(label ? { label } : {}), ...(identifier ? { identifier } : {}), ...(value !== undefined ? { value } : {}),
        rect: { x: round(box.x), y: round(box.y), width: round(box.width), height: round(box.height) },
        enabled, hittable: enabled && style.pointerEvents !== "none" && hits(element, shown),
        ...(selected ? { selected: true } : {}), ...(secure ? { secure: true } : {}) });
      childDepth = depth + 1;
    }
    if (kind === "control") childInside = "control";
    else if ((kind === "text" || kind === "heading") && childInside !== "control") childInside = "text";
    // Controls the page draws as one picture (an svg) hold nothing more to report.
    if (element.tagName.toLowerCase() === "svg") return;
    const childClip = style.overflowX !== "visible" || style.overflowY !== "visible" ? intersect(box, ownClip) ?? { x: 0, y: 0, width: 0, height: 0 } : ownClip;
    for (const child of Array.from(element.children)) {
      if (truncated) return;
      visit(child, childDepth, index, childClip, childInside);
    }
  };
  if (document.body) visit(document.body, 0, undefined, viewport, undefined);
  return { title: document.title, url: location.href, viewport: { width: viewport.width, height: viewport.height }, nodes, truncated };
}

/** What still kept a page busy when a settle gave up; each count is left out when it is zero. */
export type SettlePending = { changing?: true; animations?: number; images?: number; timers?: number };
export type SettleResult = { stable: boolean; waitedMs: number; pending?: SettlePending };

/** Timers that end later than this are not waited for: a session refresh or an idle logout is not part of loading. */
export const TRACKED_TIMER_MAX_MS = 10_000;

/**
 * Counts the page's pending timers, so a settle can wait for a change the page has scheduled (an image shown 2.5 s after
 * load, a "Loading..." placeholder replaced after a delay) when nothing else is moving yet. Installed before the page's
 * own scripts (Playwright's init script). A timer counts while it is pending when it was set for at most
 * TRACKED_TIMER_MAX_MS, and not from inside another counted timer's callback, so a polling loop is waited for once and
 * not forever. Runs in the page: everything it uses is defined inside it.
 */
export function trackTimers(maxDelayMs: number): void {
  const page = window as unknown as Record<string, unknown>;
  if (page.__exploreTimers) return;
  const set = window.setTimeout.bind(window), clear = window.clearTimeout.bind(window);
  const pending = new Set<number>();
  let inside = 0, lastFired = 0;
  const tracked = function (handler: unknown, delay?: number, ...args: unknown[]): number {
    const ms = Number(delay) || 0;
    if (typeof handler !== "function" || ms > maxDelayMs || inside > 0) return set(handler as TimerHandler, delay, ...args);
    const id: number = set(function (this: unknown) {
      pending.delete(id);
      lastFired = performance.now();
      inside++;
      try { return (handler as (...values: unknown[]) => unknown).apply(this, args); } finally { inside--; }
    }, delay);
    pending.add(id);
    return id;
  };
  window.setTimeout = tracked as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => { if (id !== undefined) pending.delete(id); clear(id); }) as typeof window.clearTimeout;
  Object.defineProperty(page, "__exploreTimers", { enumerable: false, value: Object.freeze({
    pending: () => pending.size,
    lastFired: () => lastFired,
    // The settle's own waits must not count as the page's.
    wait: (milliseconds: number) => new Promise(resolve => set(resolve, milliseconds)),
  }) });
}

/**
 * Waits in the page until it has stopped changing for `intervalMs`, for at most `timeoutMs`. The page has stopped
 * when neither its DOM nor any element's box has changed (so content that moves without a DOM change, a transition,
 * counts; what an endless animation moves does not), no animation that ends is running (an image fading in; a spinner that never ends is not waited for), every
 * image it shows has loaded or failed, and no timer the page set (see trackTimers) is still pending. A timer firing
 * counts as a change, since what it does may render a moment later. When it gives up, `pending` says what was busy.
 */
export async function settleDom(options: { intervalMs: number; timeoutMs: number; fonts: boolean }): Promise<SettleResult> {
  const started = performance.now();
  const timers = (window as unknown as { __exploreTimers?: { pending(): number; lastFired(): number; wait(milliseconds: number): Promise<unknown> } }).__exploreTimers;
  const wait = (milliseconds: number) => timers ? timers.wait(milliseconds) : new Promise(resolve => setTimeout(resolve, milliseconds));
  if (options.fonts && document.fonts) {
    await Promise.race([document.fonts.ready, wait(options.timeoutMs)]);
  }
  let lastChange = performance.now();
  const observer = new MutationObserver(() => { lastChange = performance.now(); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const layout = () => {
    // A spinner turns forever and its box with it; what an endless animation moves is left out, as it is not waited for.
    const endless = new Set<Element>();
    for (const animation of document.getAnimations?.() ?? []) {
      const target = (animation.effect as KeyframeEffect | null)?.target;
      if (target && animation.playState === "running" && animation.effect?.getComputedTiming().endTime === Infinity) endless.add(target);
    }
    const elements = document.getElementsByTagName("*");
    const parts: string[] = [String(elements.length), String(window.scrollX), String(window.scrollY)];
    for (let index = 0; index < elements.length && index < 8_000; index++) {
      const element = elements[index]!;
      if (endless.size && [...endless].some(target => target.contains(element))) { parts.push("~"); continue; }
      const box = element.getBoundingClientRect();
      parts.push(`${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.width)},${Math.round(box.height)}`);
    }
    return parts.join(";");
  };
  const busy = () => {
    let animations = 0, images = 0;
    for (const animation of document.getAnimations?.() ?? []) {
      if (animation.playState !== "running") continue;
      const end = animation.effect?.getComputedTiming().endTime;
      if (typeof end === "number" && Number.isFinite(end)) animations++;
    }
    for (const image of Array.from(document.images)) {
      if (image.complete) continue;
      // A lazy image off screen does not load until it is scrolled to.
      if (image.loading === "lazy") {
        const box = image.getBoundingClientRect();
        if (box.bottom < 0 || box.right < 0 || box.top > window.innerHeight || box.left > window.innerWidth) continue;
      }
      images++;
    }
    return { animations, images, timers: timers?.pending() ?? 0 };
  };
  let previous = layout();
  try {
    for (;;) {
      await wait(50);
      const now = performance.now();
      const current = layout();
      if (current !== previous) { previous = current; lastChange = now; }
      if (timers && timers.lastFired() > lastChange) lastChange = timers.lastFired();
      const pending = busy();
      const quiet = now - lastChange >= options.intervalMs;
      if (quiet && !pending.animations && !pending.images && !pending.timers) return { stable: true, waitedMs: Math.round(now - started) };
      if (now - started >= options.timeoutMs) {
        return { stable: false, waitedMs: Math.round(now - started), pending: { ...(quiet ? {} : { changing: true as const }),
          ...(pending.animations ? { animations: pending.animations } : {}), ...(pending.images ? { images: pending.images } : {}),
          ...(pending.timers ? { timers: pending.timers } : {}) } };
      }
    }
  } finally { observer.disconnect(); }
}

/** One count in a sentence: "1 image", "2 images". */
const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What a settle that gave up says about the page, for the command's warnings. */
export function unsettledWarning(waitedMs: number, pending: SettlePending | undefined): string {
  const parts = [
    ...(pending?.changing ? ["its content or layout kept changing"] : []),
    ...(pending?.animations ? [`${counted(pending.animations, "animation was", "animations were")} still running`] : []),
    ...(pending?.images ? [`${counted(pending.images, "image was", "images were")} still loading`] : []),
    ...(pending?.timers ? [`${counted(pending.timers, "timer was", "timers were")} still pending`] : []),
  ];
  return `The page did not settle within ${(waitedMs / 1_000).toFixed(1)} s${parts.length ? ` (${parts.join(", ")})` : ""}; the screenshot may show it part-way.`;
}

/**
 * How far the page reaches below the viewport. The document's own scroll counts unless the page turns it off (an Expo
 * web app sets `overflow: hidden` on the body and scrolls inside a React Native ScrollView); the main inner scroller is
 * the scrolling element that shows the largest area, when it covers at least half of `screen` (the capture's viewport,
 * which a full-page screenshot makes taller for a while) each way. Runs in the page: everything it uses is defined
 * inside it.
 */
export function measurePage(screen: { width: number; height: number }): { viewport: { width: number; height: number }; documentHeight: number; scrollerExtra: number } {
  const width = window.innerWidth, height = window.innerHeight;
  const root = document.scrollingElement ?? document.documentElement;
  const clipped = (element: Element | null) => !!element && /^(hidden|clip)$/.test(window.getComputedStyle(element).overflowY);
  const documentHeight = clipped(document.documentElement) || clipped(document.body) ? height : Math.max(height, root.scrollHeight);
  let best = 0, scrollerExtra = 0;
  for (const element of Array.from(document.querySelectorAll("*"))) {
    if (element === root || element === document.body) continue;
    const extra = element.scrollHeight - element.clientHeight;
    if (extra <= 1 || !/^(auto|scroll|overlay)$/.test(window.getComputedStyle(element).overflowY)) continue;
    const box = element.getBoundingClientRect();
    const shownWidth = Math.min(box.right, width) - Math.max(box.left, 0), shownHeight = Math.min(box.bottom, height) - Math.max(box.top, 0);
    if (shownWidth < screen.width / 2 || shownHeight < screen.height / 2) continue;
    if (shownWidth * shownHeight > best) { best = shownWidth * shownHeight; scrollerExtra = extra; }
  }
  return { viewport: { width, height }, documentHeight, scrollerExtra };
}

/** The focused editable element, its text selected so typing replaces it. Runs in the page. */
export function selectFocusedField(point: { x: number; y: number }): { editable: boolean; secure: boolean } {
  const editable = (element: Element | null): element is HTMLElement => !!element && (element instanceof HTMLInputElement
    ? !["button", "submit", "reset", "image", "checkbox", "radio", "range", "file", "color", "hidden"].includes(element.type)
    : element instanceof HTMLTextAreaElement || (element as HTMLElement).isContentEditable);
  let active: Element | null = document.activeElement;
  if (!editable(active)) {
    // The press landed on a wrapper (a label, a container): focus the field drawn there.
    const hit = document.elementFromPoint(point.x, point.y);
    const field = hit?.closest("input, textarea, [contenteditable]") ?? hit?.querySelector("input, textarea, [contenteditable]") ?? null;
    if (editable(field)) { field.focus(); active = field; }
  }
  if (!editable(active)) return { editable: false, secure: false };
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) active.select();
  else {
    const range = document.createRange();
    range.selectNodeContents(active);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  return { editable: true, secure: active instanceof HTMLInputElement && active.type.toLowerCase() === "password" };
}

/** The focused field's text, or undefined when no field has the focus. Runs in the page. */
export function focusedFieldValue(): string | undefined {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return active.value;
  if (active instanceof HTMLElement && active.isContentEditable) return active.innerText.replace(/\n$/, "");
  return undefined;
}

/** Ends editing: blurs the focused field. Whether a field had the focus. Runs in the page. */
export function blurFocusedField(): boolean {
  const active = document.activeElement;
  const editing = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || (active instanceof HTMLElement && active.isContentEditable);
  if (active instanceof HTMLElement) active.blur();
  return editing;
}

/** Waits for the scroll a wheel started to come to rest. Runs in the page. */
export async function scrollRest(): Promise<void> {
  const timers = (window as unknown as { __exploreTimers?: { wait(milliseconds: number): Promise<unknown> } }).__exploreTimers;
  const position = () => {
    let sum = window.scrollX * 7 + window.scrollY;
    const elements = document.querySelectorAll("*");
    for (let index = 0; index < elements.length && index < 8_000; index++) {
      const element = elements[index]!;
      if (element.scrollTop || element.scrollLeft) sum += element.scrollTop * 13 + element.scrollLeft * 17 + index;
    }
    return sum;
  };
  let previous = position(), still = 0;
  for (let tick = 0; tick < 40 && still < 3; tick++) {
    await (timers ? timers.wait(50) : new Promise(resolve => setTimeout(resolve, 50)));
    const current = position();
    still = current === previous ? still + 1 : 0;
    previous = current;
  }
}

/** A selector as agent-device takes it: `id=…`, `label=…`, or `role=<role> id="…"` / `role=<role> label="…"`. */
export function parseSelector(value: string): { role?: string; identifier?: string; label?: string } | undefined {
  const parts: Record<string, string> = {};
  const pattern = /(role|id|label|text)=(?:"((?:[^"\\]|\\.)*)"|(\S+))/g;
  let consumed = "";
  for (let match = pattern.exec(value); match; match = pattern.exec(value)) {
    parts[match[1]!] = match[2] !== undefined ? JSON.parse(`"${match[2]}"`) as string : match[3]!;
    consumed += match[0];
  }
  if (!consumed || value.replace(pattern, "").trim()) return undefined;
  return { ...(parts.role ? { role: parts.role.toLowerCase() } : {}), ...(parts.id ? { identifier: parts.id } : {}),
    ...(parts.label ?? parts.text ? { label: parts.label ?? parts.text } : {}) };
}

/** Runs one agent-device command against the page and answers as agent-device would. */
export async function runBrowserCommand(argv: readonly string[], context: BrowserDriverContext): Promise<BridgeResult> {
  const { page, state } = context;
  if (argv[0] === "--version") return { exitCode: 0, stdout: `${BROWSER_CONTROLLER_VERSION}\n` };
  const [command, ...rest] = argv;
  const { positional, flags } = parseCommand(rest);

  const device = { platform: "web", target: "browser", name: context.browserName, id: "chromium" };
  const identity = (title: string) => {
    const origin = pageOrigin(page.url());
    return { session: CONTROLLER_SESSION, ...(origin ? { appBundleId: origin, appName: title || origin } : {}), platform: "web", target: "browser",
      url: page.url(), device, identifiers: { session: CONTROLLER_SESSION, ...(origin ? { appBundleId: origin } : {}), deviceName: device.name, deviceId: device.id } };
  };
  const dialogOpen = () => {
    const dialog = context.dialog?.pending();
    if (dialog) throw new DriverFailure("COMMAND_FAILED", `A JavaScript ${dialog.type} is open; answer it with alert accept or alert dismiss.`);
  };
  const evaluate = <R, A>(fn: (arg: A) => R | Promise<R>, arg: A, milliseconds: number = DRIVER_TIMEOUTS_MS.step) =>
    bounded(`running ${fn.name || "a script"}`, milliseconds, page.evaluate(fn, arg));
  const step = <T>(what: string, work: Promise<T>) => bounded(what, DRIVER_TIMEOUTS_MS.step, work);
  const read = async (): Promise<DomRead> => evaluate(readDom, { maxNodes: MAX_SNAPSHOT_NODES });
  const snapshot = async () => {
    const current = await read();
    state.generation += 1;
    const converted = snapshotFromDom(current);
    state.refs = converted.refs;
    return { current, nodes: converted.nodes };
  };
  const resolveRef = (value: string) => {
    const match = /^@?(e\d+)(?:~s(\d+))?$/.exec(value);
    if (!match) return undefined;
    if (match[2] && Number(match[2]) !== state.generation) throw new DriverFailure("COMMAND_FAILED", `Element reference ${value} is stale; take a new snapshot.`);
    const target = state.refs?.[match[1]!];
    if (!target) throw new DriverFailure("COMMAND_FAILED", `Element reference ${value} is not in the last snapshot.`);
    return target;
  };
  /** A press target: an element reference, a selector, or x and y in CSS pixels. */
  const target = async (args: readonly string[]): Promise<{ point: { x: number; y: number }; rect?: Rect; secure?: boolean }> => {
    const first = args[0] ?? "";
    const ref = resolveRef(first);
    if (ref) return { point: centre(ref.rect), rect: ref.rect, ...(ref.secure ? { secure: true } : {}) };
    const x = Number(args[0]), y = Number(args[1]);
    if (args.length >= 2 && finite(x) && finite(y)) return { point: { x, y } };
    const selector = parseSelector(args.join(" "));
    if (!selector) throw new DriverFailure("INVALID_ARGS", `${command} needs an element reference, a selector, or x and y.`);
    const { nodes } = await snapshot();
    const match = nodes.find(node => node.type !== "Application" && node.hittable === true
      && (selector.identifier === undefined || node.identifier === selector.identifier)
      && (selector.label === undefined || node.label === selector.label)
      && (selector.role === undefined || String(node.role ?? node.type).toLowerCase() === selector.role || String(node.type).toLowerCase() === selector.role));
    if (!match) throw new DriverFailure("COMMAND_FAILED", `No visible element matches ${args.join(" ")}.`);
    const rect = match.rect as Rect;
    return { point: centre(rect), rect };
  };
  const navigate = async (url: string) => {
    // Errors belong to the page they came from: a new load starts a new list.
    context.pageErrors?.clear();
    state.navigated = true;
    await page.goto(url, { waitUntil: "load", timeout: DRIVER_TIMEOUTS_MS.goto });
  };
  const errorReport = () => pageErrorReport(context.pageErrors?.list() ?? []);
  /** A settle after a resize or before a screenshot: short, and never fatal. */
  const quickSettle = () => evaluate(settleDom, { intervalMs: 150, timeoutMs: 2_000, fonts: false }).catch(() => undefined);
  const shoot = (path: string, extra: { fullPage?: boolean; clip?: Rect } = {}) =>
    page.screenshot({ path, type: "png", scale: "device", caret: "hide", timeout: DRIVER_TIMEOUTS_MS.screenshot, ...extra });
  /**
   * A screenshot of the whole page, down to FULL_PAGE_MAX_SCREENS viewport heights. A page that scrolls its document is
   * taken by Playwright's full-page screenshot. A page that scrolls inside an element (an Expo web app's ScrollView)
   * is taken in a window made taller by what that element hides, so the element grows and shows all of it, and the
   * window is then put back. A scroller that does not grow with the window is taken as the viewport, with a warning.
   */
  const fullPageShot = async (path: string): Promise<{ png: Buffer; pageHeight: number; height: number; warnings: string[] }> => {
    const { width, height } = state.viewport;
    const cap = height * FULL_PAGE_MAX_SCREENS;
    const measured = await evaluate(measurePage, state.viewport);
    const documentExtra = measured.documentHeight - measured.viewport.height;
    if (measured.scrollerExtra > 1 && measured.scrollerExtra >= documentExtra && page.setViewportSize) {
      let target = height, extra = measured.scrollerExtra, resized = false;
      const warnings: string[] = [];
      try {
        // The scroller's content can itself depend on the window's height; a few rounds reach its full depth.
        for (let round = 0; round < 3 && extra > 1 && target < cap; round++) {
          target = Math.min(cap, target + extra);
          await step("resizing the window", page.setViewportSize({ width, height: target }));
          resized = true;
          await quickSettle();
          const next = await evaluate(measurePage, state.viewport);
          if (next.scrollerExtra >= extra - 1) {
            if (round === 0) {
              await step("resizing the window", page.setViewportSize({ width, height }));
              resized = false;
              await quickSettle();
              const png = await shoot(path);
              return { png, pageHeight: height + measured.scrollerExtra, height, warnings: [
                "The page scrolls inside an area that does not grow with the window; the screenshot shows its first screen only."] };
            }
            break;
          }
          extra = next.scrollerExtra;
        }
        const png = await shoot(path);
        const pageHeight = target + Math.max(0, extra);
        if (extra > 1) warnings.push(`The page is about ${Math.round(pageHeight)} px tall; the screenshot shows its first ${target} px.`);
        return { png, pageHeight, height: target, warnings };
      } finally {
        if (resized) {
          await step("resizing the window", page.setViewportSize({ width, height }));
          await quickSettle();
        }
      }
    }
    if (documentExtra > 1) {
      const shown = Math.min(measured.documentHeight, cap);
      const png = await shoot(path, { fullPage: true, clip: { x: 0, y: 0, width, height: shown } });
      return { png, pageHeight: measured.documentHeight, height: shown,
        warnings: measured.documentHeight > cap ? [`The page is ${measured.documentHeight} px tall; the screenshot shows its first ${shown} px.`] : [] };
    }
    return { png: await shoot(path), pageHeight: height, height, warnings: [] };
  };

  try {
    switch (command) {
      case "open": {
        dialogOpen();
        // `open <app> <url>`, `open <url>`, or `open <app>`. The app is the origin (the identity every answer gives) or
        // any other name; either opens the origin, as an app opens at its first screen.
        const appOnly = (value: string) => !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) || isOrigin(value, state.origin);
        const link = positional.length >= 2 ? positional[1]! : positional[0] !== undefined && !appOnly(positional[0]) ? positional[0] : undefined;
        if (link) {
          let url: string;
          try { url = browserUrl(link, state.origin); }
          catch { throw new DriverFailure("INVALID_ARGS", `Not a URL: ${link}`); }
          await navigate(url);
          return success({ ...identity(await step("reading the title", page.title())), url: page.url() });
        }
        // agent-device's plain open brings a running app forward and keeps its state; --relaunch starts it afresh.
        if (flags.relaunch === true || pageOrigin(page.url()) !== new URL(state.origin).origin) await navigate(new URL("/", state.origin).href);
        return success(identity(await step("reading the title", page.title())));
      }
      case "snapshot": {
        const dialog = context.dialog?.pending();
        if (dialog) {
          // The page cannot be read while a dialog blocks it; report the dialog as agent-device reports an alert.
          const { width, height } = state.viewport;
          state.generation += 1;
          state.refs = { e1: { rect: { x: 0, y: 0, width, height }, type: "Application" } };
          return success({ nodes: [
            { depth: 0, index: 0, type: "Application", ref: "e1", rect: { x: 0, y: 0, width, height }, enabled: true, hittable: false },
            { depth: 1, index: 1, parentIndex: 0, type: "Alert", ref: "e2", rect: { x: 0, y: 0, width, height }, label: dialog.message || `JavaScript ${dialog.type}`, enabled: true, hittable: false },
          ], truncated: false, refsGeneration: state.generation, keyboardVisible: false, snapshotQuality: { state: "healthy", backend: "browser" } });
        }
        const { current, nodes } = await snapshot();
        const origin = pageOrigin(current.url);
        return success({ nodes, truncated: current.truncated, refsGeneration: state.generation, keyboardVisible: false,
          ...(origin ? { appBundleId: origin, appName: current.title || origin } : {}), url: current.url,
          snapshotQuality: { state: "healthy", backend: "browser" } });
      }
      case "appstate": {
        const origin = pageOrigin(page.url());
        const title = context.dialog?.pending() ? "" : await step("reading the title", page.title());
        return success({ ...(origin ? { appBundleId: origin, appName: title || origin } : {}), session: CONTROLLER_SESSION,
          state: origin ? "runningForeground" : "unknown", surface: origin ? "app" : "home", platform: "web", url: page.url(), device });
      }
      case "alert": {
        const dialog = context.dialog?.pending();
        const action = positional[0];
        if (action === "get") {
          if (!dialog) return failure("COMMAND_FAILED", "alert not found");
          return success({ message: dialog.message, items: dialog.type === "alert" ? ["OK"] : ["Cancel", "OK"] });
        }
        if (action === "accept" || action === "dismiss") {
          if (!dialog) return failure("COMMAND_FAILED", "alert not found");
          if (action === "accept") await context.dialog!.accept(); else await context.dialog!.dismiss();
          return success({ action, button: action === "accept" ? "OK" : dialog.type === "alert" ? "OK" : "Cancel" });
        }
        return failure("INVALID_ARGS", `Unsupported alert command: ${action ?? ""}`);
      }
      case "press":
      case "click": {
        dialogOpen();
        const { point } = await target(positional);
        const before = page.url();
        await step("a click", page.mouse.click(point.x, point.y));
        if (page.url() !== before) state.navigated = true;
        return success({ action: "press", x: point.x, y: point.y });
      }
      case "fill": {
        dialogOpen();
        const { point, secure } = await target(positional.slice(0, 1));
        const text = positional.slice(1).join(" ");
        await step("a click", page.mouse.click(point.x, point.y));
        const focused = await evaluate(selectFocusedField, point);
        if (!focused.editable) return failure("COMMAND_FAILED", "The element did not take the keyboard focus as a text field.");
        if (text) await step("typing", page.keyboard.insertText(text));
        else await step("typing", page.keyboard.press("Backspace"));
        const value = await evaluate(focusedFieldValue, undefined);
        // The field's text is compared, never echoed: it can be a secret.
        if (value !== text) return failure("COMMAND_FAILED", "The field does not hold the requested text after typing it.", secure || focused.secure ? undefined : { length: value?.length ?? null });
        return success({ action: "fill" });
      }
      case "type": {
        dialogOpen();
        await bounded("typing", DRIVER_TIMEOUTS_MS.step + positional.join(" ").length * 50, page.keyboard.type(positional.join(" ")));
        return success({ action: "type" });
      }
      case "keyboard": {
        if (positional[0] !== "dismiss") return failure("INVALID_ARGS", `Unsupported keyboard command: ${positional[0] ?? ""}`);
        dialogOpen();
        const wasEditing = await evaluate(blurFocusedField, undefined);
        // A browser draws no software keyboard: ending the edit is all a dismiss does.
        return success({ platform: "web", action: "dismiss", wasVisible: wasEditing, dismissed: wasEditing, visible: false });
      }
      case "scroll": {
        dialogOpen();
        const ref = positional.find(value => /^@?e\d+(?:~s\d+)?$/.test(value));
        const words = positional.filter(value => value !== ref);
        const direction = (words[0] ?? "down").toLowerCase();
        if (!["up", "down", "left", "right", "top", "bottom"].includes(direction)) throw new DriverFailure("INVALID_ARGS", `Unsupported scroll direction: ${direction}`);
        const at = ref ? centre(resolveRef(ref)!.rect) : { x: state.viewport.width / 2, y: state.viewport.height / 2 };
        const amount = Number(words[1]);
        const vertical = direction === "down" || direction === "up" || direction === "top" || direction === "bottom";
        const span = vertical ? state.viewport.height : state.viewport.width;
        // As agent-device swipes 40% of the screen; an amount up to 1 is a share of the viewport, above 1 pixels.
        const distance = direction === "top" || direction === "bottom" ? 1_000_000 : finite(amount) && amount > 0 ? (amount <= 1 ? amount * span : amount) : span * 0.4;
        const sign = direction === "down" || direction === "right" || direction === "bottom" ? 1 : -1;
        await step("moving the pointer", page.mouse.move(at.x, at.y));
        await step("scrolling", page.mouse.wheel(vertical ? 0 : sign * distance, vertical ? sign * distance : 0));
        await evaluate(scrollRest, undefined);
        return success({ action: "scroll", direction });
      }
      case "swipe": {
        dialogOpen();
        const [x1, y1, x2, y2] = positional.slice(0, 4).map(Number);
        if (![x1, y1, x2, y2].every(finite)) throw new DriverFailure("INVALID_ARGS", "swipe needs x1 y1 x2 y2.");
        // A finger dragged up scrolls the content down: the wheel moves by the drag's opposite, over where it started.
        await step("moving the pointer", page.mouse.move(x1!, y1!));
        await step("scrolling", page.mouse.wheel(x1! - x2!, y1! - y2!));
        await evaluate(scrollRest, undefined);
        return success({ action: "swipe" });
      }
      case "back": {
        dialogOpen();
        const history = await context.history?.();
        if (history && history.index <= 0) {
          return failure("COMMAND_FAILED", "The page has no earlier history entry to go back to.", { reason: "back_swipe_not_dispatched", dispatched: "no" });
        }
        const before = page.url();
        await page.goBack({ waitUntil: "commit", timeout: DRIVER_TIMEOUTS_MS.back });
        state.navigated = true;
        // A history step within the app (pushState) changes the URL without a load; give it a moment to land.
        for (let poll = 0; poll < 10 && page.url() === before; poll++) await context.sleep(50);
        if (page.url() === before) return failure("COMMAND_FAILED", "Going back left the page's address unchanged.", { reason: "back_swipe_no_change", dispatched: "yes" });
        return success({ action: "back", mode: flags.system === true ? "system" : "in-app" });
      }
      case "wait": {
        if (positional[0] === "stable") {
          const intervalMs = finite(Number(positional[1])) ? Number(positional[1]) : 500;
          const timeoutMs = finite(Number(positional[2])) ? Number(positional[2]) : 8_000;
          // A page blocked on a dialog cannot change.
          if (context.dialog?.pending()) return success({ stable: true });
          const started = context.now();
          let networkIdle: boolean | undefined;
          const first = state.navigated === true;
          if (first && context.network) {
            // The first settle after a load also waits for the network to go quiet for 500 ms, as Playwright's networkidle.
            networkIdle = false;
            while (context.now() - started < timeoutMs / 2) {
              if (context.network.inflight() === 0 && context.now() - context.network.lastActivity() >= 500) { networkIdle = true; break; }
              await context.sleep(50);
            }
          }
          const left = Math.max(intervalMs, timeoutMs - (context.now() - started));
          // The page's own wait ends at `left`; the margin covers a page too busy to answer at once.
          const settled = await evaluate(settleDom, { intervalMs, timeoutMs: left, fonts: first }, left + DRIVER_TIMEOUTS_MS.step);
          state.navigated = false;
          const waitedMs = Math.round(context.now() - started);
          const errors = errorReport();
          // Stable is the page's own: a request that never ends (an event stream) must not fail every settle. Either way
          // the answer says what was still busy, as agent-device's `warnings`, so the capture can say so.
          const warnings = [
            ...(settled.stable ? [] : [unsettledWarning(waitedMs, settled.pending)]),
            ...(networkIdle === false ? [`Requests were still loading ${(Math.round(timeoutMs / 2) / 1_000).toFixed(1)} s after the page loaded.`] : []),
            ...errors.warnings,
          ];
          return success({ stable: settled.stable, waitedMs, ...(networkIdle !== undefined ? { networkIdle } : {}),
            ...(settled.pending ? { pending: settled.pending } : {}), ...(errors.pageErrors ? { pageErrors: errors.pageErrors } : {}),
            ...(warnings.length ? { warnings } : {}) });
        }
        const milliseconds = Number(positional[0]);
        if (!finite(milliseconds) || milliseconds < 0) throw new DriverFailure("INVALID_ARGS", "wait needs a number of milliseconds or `stable`.");
        await context.sleep(milliseconds);
        return success({ waitedMs: milliseconds });
      }
      case "screenshot": {
        const path = positional[0];
        if (!path) throw new DriverFailure("INVALID_ARGS", "screenshot needs a path.");
        // `--full-page` takes the whole page, not only the viewport (see fullPageShot).
        const full = flags["full-page"] === true ? await fullPageShot(path) : undefined;
        const png = full?.png ?? await shoot(path);
        const size = png.length >= 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : {};
        const errors = errorReport();
        const warnings = [...(full?.warnings ?? []), ...errors.warnings];
        return success({ path, ...size,
          ...(full ? { viewport: { ...state.viewport }, fullPage: { pageHeight: Math.round(full.pageHeight), height: full.height, truncated: full.pageHeight > full.height + 1 } } : {}),
          ...(errors.pageErrors ? { pageErrors: errors.pageErrors } : {}), ...(warnings.length ? { warnings } : {}) });
      }
      case "settings": {
        const scheme = positional[1];
        if (positional[0] !== "appearance" || (scheme !== "light" && scheme !== "dark")) {
          return failure("UNSUPPORTED_OPERATION", `The browser controller only changes the appearance (light or dark), not ${positional.join(" ")}.`);
        }
        await step("changing the color scheme", page.emulateMedia({ colorScheme: scheme }));
        state.colorScheme = scheme;
        return success({ setting: "appearance", value: scheme });
      }
      case "apps": return success({ apps: [] });
      case "session": return success({ sessions: [] });
      case "logs": return failure("UNSUPPORTED_OPERATION", "The browser controller does not provide device logs to Explore.");
      case "install":
      case "fold":
      case "record":
      case "reset-reader":
        return failure("UNSUPPORTED_OPERATION", `${command} is not available for a web app in a browser.`);
      default: return failure("INVALID_ARGS", `Unsupported command for the browser controller: ${command ?? ""}`);
    }
  } catch (error) {
    if (error instanceof DriverFailure) return failure(error.code, error.message, error.details);
    return failure("COMMAND_FAILED", error instanceof Error ? error.message.split("\n")[0]! : String(error));
  }
}
