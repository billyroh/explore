import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tsImport } from "tsx/esm/api";

const { browserUrl, parseCommand, parseSelector, runBrowserCommand, snapshotFromDom, BROWSER_CONTROLLER_VERSION } = await tsImport("../../src/capture/browser-driver.ts", import.meta.url);
const { chromiumExecutable } = await tsImport("../../src/capture/browser-session.ts", import.meta.url);

const ORIGIN = "http://127.0.0.1:4321";
const flags = ["--session", "expo-explore-runtime", "--platform", "web", "--level", "full", "--json"];
const MARKER = { depth: 1, type: "Other", label: JSON.stringify({ pathname: "/", segments: [], params: {} }), identifier: "expo-explore-observer",
  rect: { x: 0, y: 240, width: 1, height: 1 }, enabled: true, hittable: false };
const LINK = { depth: 1, type: "Link", role: "link", label: "Go next", identifier: "go", rect: { x: 8, y: 100, width: 60, height: 20 }, enabled: true, hittable: true };
const FIELD = { depth: 1, type: "TextField", role: "textbox", label: "Name", identifier: "name", value: "", rect: { x: 8, y: 140, width: 150, height: 20 }, enabled: true, hittable: true };
const SAVE = { depth: 2, parentIndex: 1, type: "Button", role: "button", label: "Save", identifier: "save", rect: { x: 100, y: 200, width: 80, height: 40 }, enabled: true, hittable: true };
const read = (nodes = [MARKER, LINK, FIELD, SAVE], extra = {}) => ({ title: "Home", url: `${ORIGIN}/`, viewport: { width: 640, height: 480 }, nodes, truncated: false, ...extra });

/** A page that records what the driver does and answers its in-page functions by name. */
function fakePage(options = {}) {
  const calls = [];
  let url = options.url ?? `${ORIGIN}/`;
  let typed = options.value ?? "";
  const page = {
    calls,
    url: () => url,
    title: async () => options.title ?? "Home",
    goto: async (target, gotoOptions) => { calls.push(["goto", target, gotoOptions.waitUntil]); url = target; },
    goBack: async () => { calls.push(["goBack"]); if (options.backTo) url = options.backTo; },
    evaluate: async (fn, arg) => {
      calls.push(["evaluate", fn.name, arg]);
      switch (fn.name) {
        case "readDom": return structuredClone(options.dom ?? read());
        case "settleDom": return { stable: options.stable ?? true, waitedMs: 10 };
        case "selectFocusedField": return { editable: options.editable ?? true, secure: false };
        case "focusedFieldValue": return options.fieldValue ?? typed;
        case "blurFocusedField": return true;
        case "scrollRest": return undefined;
        default: throw new Error(`unexpected in-page function ${fn.name}`);
      }
    },
    screenshot: async shotOptions => {
      calls.push(["screenshot", shotOptions.path, shotOptions.scale]);
      const png = Buffer.alloc(24);
      png.writeUInt32BE(1280, 16);
      png.writeUInt32BE(960, 20);
      return png;
    },
    mouse: {
      click: async (x, y) => { calls.push(["click", x, y]); if (options.clickTo) url = options.clickTo; },
      move: async (x, y) => { calls.push(["move", x, y]); },
      wheel: async (dx, dy) => { calls.push(["wheel", dx, dy]); },
    },
    keyboard: {
      type: async text => { calls.push(["type", text]); },
      insertText: async text => { calls.push(["insertText", text]); typed = text; },
      press: async key => { calls.push(["press", key]); if (key === "Backspace") typed = ""; },
    },
    emulateMedia: async media => { calls.push(["emulateMedia", media.colorScheme]); },
  };
  return page;
}

function harness(options = {}) {
  const page = fakePage(options);
  let clock = 0;
  const state = options.state ?? { origin: ORIGIN, viewport: { width: 640, height: 480 }, deviceScaleFactor: 2, colorScheme: "light", generation: 0 };
  const context = {
    page, state, browserName: "Chromium 151", sleep: async milliseconds => { clock += milliseconds; }, now: () => clock,
    ...(options.network ? { network: options.network(() => clock) } : {}),
    ...(options.history ? { history: async () => options.history } : {}),
    ...(options.dialog ? { dialog: options.dialog } : {}),
  };
  return { page, state, run: async argv => { const result = await runBrowserCommand([...argv, ...flags], context); return { ...result, json: result.stdout.startsWith("{") ? JSON.parse(result.stdout) : result.stdout }; } };
}

test("parseCommand drops agent-device's device flags and keeps text after --", () => {
  assert.deepEqual(parseCommand(["@e3", "--session", "s", "--device", "browser", "--udid", "x", "--platform", "web", "--json", "--normalize-status-bar", "--", "--json"]),
    { positional: ["@e3", "--json"], flags: { session: "s", device: "browser", udid: "x", platform: "web", json: true, "normalize-status-bar": true } });
});

test("browserUrl opens app links at the same path on the served origin", () => {
  assert.equal(browserUrl("myapp://settings/profile?tab=2", ORIGIN), `${ORIGIN}/settings/profile?tab=2`);
  assert.equal(browserUrl("myapp:///settings", ORIGIN), `${ORIGIN}/settings`);
  assert.equal(browserUrl("myapp://", ORIGIN), `${ORIGIN}/`);
  assert.equal(browserUrl("exp://192.168.1.2:8081/--/items/3", ORIGIN), `${ORIGIN}/items/3`);
  assert.equal(browserUrl("http://example.test/a", ORIGIN), "http://example.test/a");
});

test("parseSelector reads agent-device's selector forms", () => {
  assert.deepEqual(parseSelector('role=button id="close-sheet"'), { role: "button", identifier: "close-sheet" });
  assert.deepEqual(parseSelector('role=button label="Close \\"now\\""'), { role: "button", label: 'Close "now"' });
  assert.deepEqual(parseSelector("id=save"), { identifier: "save" });
  assert.equal(parseSelector("hello world"), undefined);
});

test("snapshotFromDom adds the viewport's Application root and numbers refs after it", () => {
  const { nodes, refs } = snapshotFromDom(read());
  assert.deepEqual(nodes[0], { depth: 0, index: 0, type: "Application", ref: "e1", rect: { x: 0, y: 0, width: 640, height: 480 }, label: "Home", enabled: true, hittable: false });
  assert.deepEqual(nodes[1], { depth: 1, index: 1, parentIndex: 0, type: "Other", ref: "e2", label: MARKER.label, identifier: "expo-explore-observer",
    rect: MARKER.rect, enabled: true, hittable: false });
  // The page's parentIndex 1 (the link) is index 2 once the root is in front.
  assert.equal(nodes[4].parentIndex, 2);
  assert.deepEqual(refs.e5, { rect: SAVE.rect, type: "Button" });
});

test("--version prints the pinned playwright-core version", async () => {
  const result = await runBrowserCommand(["--version"], {});
  assert.deepEqual(result, { exitCode: 0, stdout: `${BROWSER_CONTROLLER_VERSION}\n` });
});

test("open navigates an app link on the origin and answers with the origin as the app identity", async () => {
  const { page, state, run } = harness({ url: "about:blank" });
  const result = await run(["open", ORIGIN, "myapp://next"]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(page.calls, [["goto", `${ORIGIN}/next`, "load"]]);
  assert.equal(result.json.data.appBundleId, ORIGIN);
  assert.equal(result.json.data.session, "expo-explore-runtime");
  assert.deepEqual(result.json.data.identifiers, { session: "expo-explore-runtime", appBundleId: ORIGIN, deviceName: "Chromium 151", deviceId: "chromium" });
  assert.equal(state.navigated, true);
});

test("a plain open keeps the running page; --relaunch loads the origin afresh", async () => {
  const kept = harness({ url: `${ORIGIN}/deep` });
  assert.equal((await kept.run(["open", ORIGIN])).exitCode, 0);
  assert.deepEqual(kept.page.calls, []);
  const relaunched = harness({ url: `${ORIGIN}/deep` });
  await relaunched.run(["open", ORIGIN, "--relaunch"]);
  assert.deepEqual(relaunched.page.calls, [["goto", `${ORIGIN}/`, "load"]]);
  const blank = harness({ url: "about:blank" });
  await blank.run(["open", "com.example.app"]);
  assert.deepEqual(blank.page.calls, [["goto", `${ORIGIN}/`, "load"]]);
});

test("snapshot reports the page's nodes with a new refs generation and the app identity", async () => {
  const { state, run } = harness();
  const first = await run(["snapshot", "--force-full"]);
  const second = await run(["snapshot", "--force-full"]);
  assert.equal(first.json.data.refsGeneration, 1);
  assert.equal(second.json.data.refsGeneration, 2);
  assert.equal(second.json.data.truncated, false);
  assert.equal(second.json.data.appBundleId, ORIGIN);
  assert.equal(second.json.data.keyboardVisible, false);
  assert.equal(second.json.data.nodes.find(node => node.identifier === "expo-explore-observer").label, MARKER.label);
  assert.equal(state.refs.e3.type, "Link");
});

test("press taps the centre of a pinned ref, refuses a stale one, and takes x y or a selector", async () => {
  const { page, run } = harness();
  await run(["snapshot"]);
  assert.equal((await run(["press", "@e3~s1"])).exitCode, 0);
  assert.deepEqual(page.calls.at(-1), ["click", 38, 110]);
  const stale = await run(["press", "@e3~s7"]);
  assert.equal(stale.exitCode, 1);
  assert.match(stale.json.error.message, /stale/);
  await run(["click", "12", "34"]);
  assert.deepEqual(page.calls.at(-1), ["click", 12, 34]);
  await run(["press", "role=button", 'id="save"']);
  assert.deepEqual(page.calls.at(-1), ["click", 140, 220]);
  assert.equal((await run(["press", 'role=button label="Missing"'])).json.error.code, "COMMAND_FAILED");
});

test("fill focuses the field, replaces its text and checks it without echoing it", async () => {
  const { page, run } = harness();
  await run(["snapshot"]);
  assert.equal((await run(["fill", "@e4~s1", "Ada", "Lovelace"])).exitCode, 0);
  assert.deepEqual(page.calls.slice(-4).map(call => call.slice(0, 2)), [["click", 83], ["evaluate", "selectFocusedField"], ["insertText", "Ada Lovelace"], ["evaluate", "focusedFieldValue"]]);
  const wrong = harness({ fieldValue: "something else" });
  await wrong.run(["snapshot"]);
  const failed = await wrong.run(["fill", "@e4~s1", "secret-value"]);
  assert.equal(failed.exitCode, 1);
  assert.doesNotMatch(failed.stdout, /secret-value|something else/);
  const notField = harness({ editable: false });
  await notField.run(["snapshot"]);
  assert.equal((await notField.run(["fill", "@e3~s1", "x"])).json.error.code, "COMMAND_FAILED");
});

test("back steps the page's history and says when there is nowhere to go or nothing changed", async () => {
  const none = await harness({ history: { index: 0, length: 1 } }).run(["back"]);
  assert.equal(none.exitCode, 1);
  assert.deepEqual(none.json.error.details, { reason: "back_swipe_not_dispatched", dispatched: "no" });
  const unchanged = await harness({ history: { index: 1, length: 2 } }).run(["back"]);
  assert.deepEqual(unchanged.json.error.details, { reason: "back_swipe_no_change", dispatched: "yes" });
  const moved = harness({ history: { index: 1, length: 2 }, url: `${ORIGIN}/next`, backTo: `${ORIGIN}/` });
  const result = await moved.run(["back"]);
  assert.equal(result.exitCode, 0);
  assert.equal(moved.state.navigated, true);
});

test("the first wait stable after a load waits for the network and fonts, later ones only for the page", async () => {
  let inflight = 1;
  let last = 0;
  const { page, run } = harness({ network: clock => ({ inflight: () => { if (clock() >= 300) { inflight = 0; last ||= 300; } return inflight; }, lastActivity: () => last }) });
  await run(["open", ORIGIN, `${ORIGIN}/next`]);
  const first = await run(["wait", "stable", "500", "8000"]);
  assert.equal(first.json.data.stable, true);
  assert.equal(first.json.data.networkIdle, true);
  assert.deepEqual(page.calls.find(call => call[1] === "settleDom")[2].fonts, true);
  const second = await run(["wait", "stable", "500", "8000"]);
  assert.equal(second.json.data.networkIdle, undefined);
  assert.deepEqual(page.calls.filter(call => call[1] === "settleDom").at(-1)[2], { intervalMs: 500, timeoutMs: 8000, fonts: false });
  assert.deepEqual((await run(["wait", "250"])).json.data, { waitedMs: 250 });
  assert.equal((await run(["wait", "soon"])).json.error.code, "INVALID_ARGS");
});

test("scroll and swipe turn into the mouse wheel over the page", async () => {
  const { page, run } = harness();
  await run(["scroll", "down"]);
  assert.deepEqual(page.calls.slice(-3, -1), [["move", 320, 240], ["wheel", 0, 192]]);
  await run(["scroll", "left", "100"]);
  assert.deepEqual(page.calls.at(-2), ["wheel", -100, 0]);
  await run(["scroll", "bottom"]);
  assert.deepEqual(page.calls.at(-2), ["wheel", 0, 1_000_000]);
  await run(["swipe", "100", "400", "100", "100"]);
  assert.deepEqual(page.calls.slice(-3, -1), [["move", 100, 400], ["wheel", 0, 300]]);
  assert.equal((await run(["scroll", "sideways"])).json.error.code, "INVALID_ARGS");
});

test("settings appearance switches the page's color scheme and keeps it in the state", async () => {
  const { page, state, run } = harness();
  assert.equal((await run(["settings", "appearance", "dark"])).exitCode, 0);
  assert.deepEqual(page.calls, [["emulateMedia", "dark"]]);
  assert.equal(state.colorScheme, "dark");
  assert.equal((await run(["settings", "wifi", "off"])).json.error.code, "UNSUPPORTED_OPERATION");
});

test("a JavaScript dialog is reported as an alert and answered by alert accept", async () => {
  let pending = { type: "confirm", message: "Discard changes?" };
  let answered;
  const dialog = { pending: () => pending, accept: async () => { answered = "accept"; pending = undefined; }, dismiss: async () => { answered = "dismiss"; pending = undefined; } };
  const { run } = harness({ dialog });
  const snapshot = await run(["snapshot"]);
  assert.deepEqual(snapshot.json.data.nodes.map(node => node.type), ["Application", "Alert"]);
  assert.equal(snapshot.json.data.nodes[1].label, "Discard changes?");
  assert.equal((await run(["press", "1", "1"])).exitCode, 1);
  assert.deepEqual((await run(["alert", "get"])).json.data, { message: "Discard changes?", items: ["Cancel", "OK"] });
  assert.equal((await run(["alert", "accept"])).exitCode, 0);
  assert.equal(answered, "accept");
  assert.deepEqual((await run(["alert", "get"])).json, { success: false, error: { code: "COMMAND_FAILED", message: "alert not found" } });
});

test("screenshot, appstate, keyboard dismiss and the stubbed commands answer as agent-device does", async () => {
  const { page, run } = harness();
  assert.deepEqual((await run(["screenshot", "/tmp/x.png"])).json.data, { path: "/tmp/x.png", width: 1280, height: 960 });
  assert.deepEqual(page.calls.at(-1), ["screenshot", "/tmp/x.png", "device"]);
  const appstate = (await run(["appstate"])).json.data;
  assert.equal(appstate.appBundleId, ORIGIN);
  assert.equal(appstate.appName, "Home");
  assert.equal(appstate.state, "runningForeground");
  assert.deepEqual((await run(["keyboard", "dismiss"])).json.data, { platform: "web", action: "dismiss", wasVisible: true, dismissed: true, visible: false });
  assert.deepEqual((await run(["apps"])).json.data, { apps: [] });
  for (const command of ["install", "fold", "record", "logs"]) assert.equal((await run([command, "x"])).json.error.code, "UNSUPPORTED_OPERATION");
  assert.equal((await run(["teleport"])).json.error.code, "INVALID_ARGS");
  const blank = await harness({ url: "about:blank" }).run(["appstate"]);
  assert.equal(blank.json.data.appBundleId, undefined);
});

test("chromiumExecutable prefers the pinned headless shell, then the newest one installed", () => {
  const root = mkdtempSync(join(tmpdir(), "explore-browsers-"));
  try {
    const pinned = join(root, "chromium-1234", "chrome-mac-arm64", "Chrome");
    const shell = revision => join(root, `chromium_headless_shell-${revision}`, "chrome-headless-shell-mac-arm64", "chrome-headless-shell");
    const make = path => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, ""); };
    assert.equal(chromiumExecutable(pinned, {}), undefined);
    make(shell(1255)); make(shell(1259));
    assert.equal(chromiumExecutable(pinned, {}), shell(1259));
    make(pinned);
    assert.equal(chromiumExecutable(pinned, {}), pinned);
    make(shell(1234));
    assert.equal(chromiumExecutable(pinned, {}), shell(1234));
    assert.equal(chromiumExecutable(pinned, { EXPLORE_BROWSER_EXECUTABLE: "/opt/chrome" }), "/opt/chrome");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// One real session: a headless Chromium driven through the generated executable, one process per command, as capture does.
const require = createRequire(import.meta.url);
const builtSession = new URL("../../dist/capture/browser-session.js", import.meta.url);
const chromiumPath = (() => {
  try { return chromiumExecutable(require("playwright-core").chromium.executablePath(), process.env); } catch { return undefined; }
})();
const skip = !existsSync(builtSession) ? "run npm run build first" : !chromiumPath ? "Playwright's Chromium is not installed" : false;

/** The static app, served from its own process: the test's spawnSync calls block this one. */
const SERVER = `
import { createServer } from "node:http";
const marker = path => '<div data-testid="expo-explore-observer" aria-label=\\'' + JSON.stringify({ pathname: path, segments: path.split("/").filter(Boolean), params: {} }) + '\\' style="position:absolute;left:0;top:50%;width:1px;height:1px;pointer-events:none"></div>';
const page = (title, body) => '<!doctype html><html><head><title>' + title + '</title><style>body{margin:0;background:#fff}@media (prefers-color-scheme: dark){body{background:#000}}</style></head><body>' + body
  + '<div id="scheme" aria-label="unknown" style="width:10px;height:10px"></div><script>const m = matchMedia("(prefers-color-scheme: dark)"); const s = () => document.getElementById("scheme").setAttribute("aria-label", m.matches ? "dark" : "light"); s(); m.addEventListener("change", s);</script>'
  + '<div style="height:3000px"></div></body></html>';
const server = createServer((request, response) => {
  const path = new URL(request.url, "http://localhost").pathname;
  response.writeHead(200, { "content-type": "text/html" });
  response.end(path === "/next" ? page("Next", marker("/next") + "<h1>Next page</h1>")
    : page("Home", marker("/") + '<h1>Home</h1><a href="/next" style="display:inline-block;padding:8px">Go next</a><input data-testid="name" placeholder="Name">'));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`;

test("a real browser session answers the commands capture sends", { skip, timeout: 120_000 }, async () => {
  const { startBrowserSession } = await import(builtSession);
  const server = spawn(process.execPath, ["--input-type=module", "-e", SERVER], { stdio: ["ignore", "pipe", "inherit"] });
  const directory = mkdtempSync(join(tmpdir(), "explore-browser-session-"));
  let session;
  try {
    const port = await new Promise((resolve, reject) => { server.stdout.once("data", data => resolve(Number(String(data).trim()))); server.once("exit", reject); });
    const origin = `http://127.0.0.1:${port}`;
    session = await startBrowserSession({ directory, viewport: { width: 400, height: 300 }, colorScheme: "light", deviceScaleFactor: 2, origin, environment: process.env });
    // No DevTools port: Playwright drives Chromium over a pipe, so nothing else on the machine can attach to the browser.
    assert.equal(existsSync(join(directory, "browser-profile", "DevToolsActivePort")), false);
    assert.equal(JSON.parse(readFileSync(session.environment.EXPLORE_BROWSER_STATE, "utf8")).cdpEndpoint, undefined);
    const timings = {};
    const run = (...args) => {
      const started = performance.now();
      const result = spawnSync(session.command, [...args, "--session", "expo-explore-runtime", "--platform", "web", "--level", "full", "--json"],
        { env: session.environment, encoding: "utf8", timeout: 60_000 });
      timings[args[0]] = Math.round(performance.now() - started);
      const json = JSON.parse(result.stdout);
      assert.equal(result.status, json.success ? 0 : 1, result.stdout);
      return json;
    };
    const snapshot = () => { const json = run("snapshot", "--force-full"); assert.equal(json.success, true, JSON.stringify(json)); return json.data; };
    const marker = nodes => JSON.parse(nodes.find(node => node.identifier === "expo-explore-observer").label);

    const opened = run("open", origin, `${origin}/`);
    assert.equal(opened.data.appBundleId, origin);
    assert.equal(run("wait", "stable", "300", "8000").data.stable, true);

    const home = snapshot();
    assert.deepEqual(home.nodes[0].rect, { x: 0, y: 0, width: 400, height: 300 });
    const observer = home.nodes.find(node => node.identifier === "expo-explore-observer");
    assert.deepEqual(observer.rect, { x: 0, y: 150, width: 1, height: 1 });
    assert.deepEqual(marker(home.nodes), { pathname: "/", segments: [], params: {} });
    const link = home.nodes.find(node => node.type === "Link");
    assert.equal(link.label, "Go next");
    assert.match(link.ref, /^e\d+$/);
    assert.ok(link.rect.width > 0 && link.rect.height > 0 && link.hittable);

    assert.equal(run("click", `@${link.ref}~s${home.refsGeneration}`).success, true);
    run("wait", "stable", "300", "8000");
    assert.equal(marker(snapshot().nodes).pathname, "/next");
    assert.equal(run("back").success, true);
    run("wait", "stable", "300", "8000");
    const back = snapshot();
    assert.equal(marker(back.nodes).pathname, "/");

    const field = back.nodes.find(node => node.identifier === "name");
    assert.equal(run("fill", `@${field.ref}~s${back.refsGeneration}`, "Ada Lovelace").success, true);
    assert.equal(snapshot().nodes.find(node => node.identifier === "name").value, "Ada Lovelace");

    const heading = nodes => nodes.find(node => node.type === "Heading").rect.y;
    const before = heading(snapshot().nodes);
    assert.equal(run("scroll", "down", "50").success, true);
    assert.equal(heading(snapshot().nodes), before - 50);
    run("scroll", "top");

    const shot = join(directory, "screen.png");
    assert.deepEqual(run("screenshot", shot).data, { path: shot, width: 800, height: 600 });
    const png = readFileSync(shot);
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [800, 600]);

    const scheme = () => snapshot().nodes.find(node => node.identifier === "scheme").label;
    assert.equal(scheme(), "light");
    assert.equal(run("settings", "appearance", "dark").success, true);
    assert.equal(scheme(), "dark");
    // It stays dark across later command processes, not only the one that set it.
    run("appstate");
    assert.equal(scheme(), "dark");

    const state = run("appstate").data;
    assert.equal(state.appBundleId, origin);
    assert.equal(state.appName, "Home");
    assert.equal(run("alert", "get").error.message, "alert not found");
    console.log(`browser command timings (ms, process start to envelope): ${JSON.stringify(timings)}`);

    // close() ends the host and its browser, and a second close() is harmless.
    const { host } = JSON.parse(readFileSync(session.environment.EXPLORE_BROWSER_STATE, "utf8"));
    await session.close();
    await session.close();
    assert.throws(() => process.kill(host.pid, 0));
    assert.equal(spawnSync(session.command, ["appstate"], { env: session.environment, encoding: "utf8" }).status, 1);
  } finally {
    await session?.close();
    server.kill();
    rmSync(directory, { recursive: true, force: true });
  }
});
