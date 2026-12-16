/**
 * The browser controller's host: one long-running process that owns a headless Chromium and its page, and runs each
 * agent-device command the controller executable forwards to it (browser-controller-worker.ts).
 *
 * The page's state has to outlive each command's process. A command process could attach to the browser over CDP
 * itself, but Playwright's attach resets the page's emulated `prefers-color-scheme`, and the headless shell drops an
 * emulation override when the client that set it detaches, so a dark capture would turn light between commands and
 * back during each one. Here one Playwright client stays attached for the whole session: the viewport, device scale
 * factor and color scheme are the persistent context's own settings and never lapse, and the host also sees every
 * request (for network idle) and every JavaScript dialog.
 *
 * Settings come from EXPLORE_BROWSER_HOST (JSON). When ready the host writes the state file and prints one line,
 * `READY <json>`, on stdout; it exits when told to close, on SIGTERM, or when the process that started it is gone.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, CDPSession, Dialog, Page } from "playwright-core";
import { BROWSER_CONTROLLER_VERSION, HOST_COMMAND_TIMEOUT_MS, TRACKED_TIMER_MAX_MS, runBrowserCommand, trackTimers, type BrowserBridgeState, type ColorScheme, type DriverPage, type PageError } from "./browser-driver.js";
import { chromiumExecutable } from "./browser-session.js";

export type BrowserHostSettings = {
  directory: string;
  statePath: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  colorScheme: ColorScheme;
  origin: string;
  /** The process that started the host; the host closes the browser when it is gone. */
  parentPid: number;
};

/** What the state file holds: the driver's state, and how to reach the host and the browser. */
export type BrowserStateFile = BrowserBridgeState & {
  host: { port: number; token: string; pid: number };
  browser: { name: string; executable?: string };
};

/**
 * Requests that started this long ago and are still open (a long poll) do not hold up network idle; an event stream
 * never does. The first settle after a load waits for the network for at most half its own limit (4 s of 8 s), so a
 * slow API call holds it up to that limit, and the settle then reports that requests were still loading.
 */
const LONG_LIVED_REQUEST_MS = 10_000;

/** The most page errors kept per page load. */
const MAX_PAGE_ERRORS = 20;

const log = (message: string) => process.stderr.write(`[${new Date().toISOString()}] ${message}\n`);

async function main(): Promise<void> {
  const settings = JSON.parse(process.env.EXPLORE_BROWSER_HOST ?? "null") as BrowserHostSettings | null;
  if (!settings) throw new Error("EXPLORE_BROWSER_HOST is not set.");
  let playwright: typeof import("playwright-core");
  try { playwright = await import("playwright-core"); }
  catch { throw new Error("playwright-core is not installed; install @expo/explore's optional dependencies to capture web apps."); }
  const executable = chromiumExecutable(playwright.chromium.executablePath(), process.env);
  const profile = join(settings.directory, "browser-profile");
  const context: BrowserContext = await playwright.chromium.launchPersistentContext(profile, {
    headless: true, ...(executable ? { executablePath: executable } : {}),
    viewport: settings.viewport, deviceScaleFactor: settings.deviceScaleFactor, colorScheme: settings.colorScheme,
    // Playwright talks to Chromium over a pipe; no DevTools port is opened, so nothing else on the machine can drive
    // the browser or read the app's pages.
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
  });
  log(`launched ${executable ?? "Playwright's default Chromium"}`);
  // Before any of the page's own scripts: count the timers it sets, so a settle can wait for what they will show.
  await context.addInitScript(trackTimers, TRACKED_TIMER_MAX_MS);

  /** The page commands act on: the newest one open, as a phone shows the app last brought forward. */
  const pages: Page[] = [];
  const watched = new WeakMap<Page, { inflight: Map<object, number>; lastActivity: number; dialog?: Dialog; cdp?: CDPSession; errors: PageError[] }>();
  const watch = (page: Page) => {
    const record = { inflight: new Map<object, number>(), lastActivity: performance.now(), errors: [] } as NonNullable<ReturnType<typeof watched.get>>;
    watched.set(page, record);
    pages.push(page);
    page.on("request", request => {
      if (request.resourceType() === "eventsource") return;
      record.inflight.set(request, performance.now()); record.lastActivity = performance.now();
    });
    const done = (request: object) => { record.inflight.delete(request); record.lastActivity = performance.now(); };
    page.on("requestfinished", done);
    page.on("requestfailed", done);
    page.on("dialog", dialog => {
      // Leaving a page never waits on the person: a beforeunload prompt is accepted at once.
      if (dialog.type() === "beforeunload") { dialog.accept().catch(() => {}); return; }
      record.dialog = dialog;
    });
    const error = (entry: PageError) => {
      if (record.errors.length < MAX_PAGE_ERRORS) record.errors.push(entry);
      log(`page ${entry.kind === "uncaught" ? "threw" : "logged an error"}: ${entry.message.split("\n")[0]!.slice(0, 300)}`);
    };
    page.on("pageerror", thrown => error({ kind: "uncaught", message: thrown.message || String(thrown) }));
    page.on("console", message => { if (message.type() === "error") error({ kind: "console", message: message.text() }); });
    page.on("close", () => { const index = pages.indexOf(page); if (index >= 0) pages.splice(index, 1); });
  };
  context.pages().forEach(watch);
  context.on("page", watch);
  if (!pages.length) await context.newPage();
  const current = () => {
    const page = pages.at(-1);
    if (!page) throw new Error("The browser has no open page.");
    return page;
  };
  const cdpFor = async (page: Page) => {
    const record = watched.get(page)!;
    record.cdp ??= await context.newCDPSession(page);
    return record.cdp;
  };
  const version = await cdpFor(current()).then(cdp => cdp.send("Browser.getVersion")).then(answer => answer.product.replace(/^HeadlessChrome\//, ""), () => "");
  const browserName = version ? `Chromium ${version}` : "Chromium";

  const state: BrowserBridgeState = { origin: settings.origin, viewport: settings.viewport, deviceScaleFactor: settings.deviceScaleFactor,
    colorScheme: settings.colorScheme, generation: 0 };
  const token = randomBytes(24).toString("hex");
  const writeState = async (port: number) => {
    const file: BrowserStateFile = { ...state, host: { port, token, pid: process.pid },
      browser: { name: browserName, ...(executable ? { executable } : {}) } };
    const temporary = `${settings.statePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(file, null, 2), { mode: 0o600 });
    await rename(temporary, settings.statePath);
  };

  const run = async (argv: string[]) => {
    const page = current();
    const record = watched.get(page)!;
    return runBrowserCommand(argv, {
      page: page as unknown as DriverPage, state, browserName,
      sleep: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
      now: () => performance.now(),
      network: {
        inflight: () => [...record.inflight.values()].filter(started => performance.now() - started < LONG_LIVED_REQUEST_MS).length,
        lastActivity: () => record.lastActivity,
      },
      history: async () => {
        const history = await (await cdpFor(page)).send("Page.getNavigationHistory");
        return { index: history.currentIndex, length: history.entries.length };
      },
      dialog: {
        pending: () => record.dialog ? { type: record.dialog.type(), message: record.dialog.message() } : undefined,
        accept: async () => { const dialog = record.dialog; delete record.dialog; await dialog?.accept(); },
        dismiss: async () => { const dialog = record.dialog; delete record.dialog; await dialog?.dismiss(); },
      },
      pageErrors: { list: () => [...record.errors], clear: () => { record.errors.length = 0; } },
    });
  };

  let closing = false;
  const shutdown = async (reason: string) => {
    if (closing) return;
    closing = true;
    log(`closing: ${reason}`);
    server.close();
    const timer = setTimeout(() => process.exit(0), 10_000);
    await context.close().catch(() => {});
    clearTimeout(timer);
    process.exit(0);
  };
  // Commands run one at a time, in the order they arrive, even when a caller gave up on an earlier one.
  let queue: Promise<unknown> = Promise.resolve();
  const authorized = (request: IncomingMessage) => {
    const given = Buffer.from(String(request.headers.authorization ?? ""));
    const expected = Buffer.from(`Bearer ${token}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const answer = (response: ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const server = createServer((request, response) => {
    if (request.method !== "POST" || !authorized(request)) { answer(response, 403, { error: "forbidden" }); return; }
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      if (request.url === "/close") { answer(response, 200, { closing: true }); void shutdown("closed by the session"); return; }
      if (request.url !== "/command") { answer(response, 404, { error: "not found" }); return; }
      let argv: string[];
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { argv?: unknown };
        if (!Array.isArray(body.argv) || !body.argv.every(item => typeof item === "string")) throw new Error("argv must be a list of strings");
        argv = body.argv as string[];
      } catch (error) { answer(response, 400, { error: error instanceof Error ? error.message : String(error) }); return; }
      const result = queue.then(async () => {
        const started = performance.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        // A command still running at the limit is answered as failed and left behind, so the next one is not stuck
        // behind it; the driver's own step limits normally end it well before.
        const expired = new Promise<{ exitCode: number; stdout: string }>(resolve => {
          timer = setTimeout(() => resolve({ exitCode: 1, stdout: JSON.stringify({ success: false, error: { code: "COMMAND_FAILED",
            message: `The browser did not finish ${argv[0] ?? "the command"} within ${HOST_COMMAND_TIMEOUT_MS / 1_000} s.`,
            details: { reason: "browser_command_timeout", timeoutMs: HOST_COMMAND_TIMEOUT_MS } } }) }), HOST_COMMAND_TIMEOUT_MS);
        });
        const outcome = await Promise.race([run(argv).catch(error => ({ exitCode: 1, stdout: JSON.stringify({ success: false,
          error: { code: "COMMAND_FAILED", message: error instanceof Error ? error.message : String(error) } }) })), expired]);
        clearTimeout(timer);
        await writeState(port).catch(error => log(`could not write the state file: ${String(error)}`));
        log(`${argv[0] ?? ""} ${argv[1]?.startsWith("-") ? "" : argv[0] === "fill" || argv[0] === "type" ? "…" : argv[1] ?? ""} -> ${outcome.exitCode} in ${Math.round(performance.now() - started)} ms`);
        return outcome;
      });
      queue = result;
      void result.then(outcome => answer(response, 200, outcome));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await writeState(port);

  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => void shutdown(signal));
  setInterval(() => {
    try { process.kill(settings.parentPid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") void shutdown("the process that started the browser is gone"); }
  }, 1_000);
  context.on("close", () => void shutdown("the browser closed"));
  process.stdout.write(`READY ${JSON.stringify({ port, pid: process.pid, browser: browserName, version: BROWSER_CONTROLLER_VERSION })}\n`);
}

main().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  log(`failed: ${message}`);
  process.stdout.write(`FAILED ${JSON.stringify({ message })}\n`);
  process.exitCode = 1;
});
