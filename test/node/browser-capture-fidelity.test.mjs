import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tsImport } from "tsx/esm/api";

const { bounded, pageErrorReport, runBrowserCommand, unsettledWarning, DRIVER_TIMEOUTS_MS, HOST_COMMAND_TIMEOUT_MS } = await tsImport("../../src/capture/browser-driver.ts", import.meta.url);
const { chromiumExecutable } = await tsImport("../../src/capture/browser-session.ts", import.meta.url);
const require = createRequire(import.meta.url);
const { PNG } = require("pngjs");

const ORIGIN = "http://127.0.0.1:4321";

test("each step's limit is under the host's, which is under the 60 s a caller gives a command", () => {
  for (const [step, limit] of Object.entries(DRIVER_TIMEOUTS_MS)) assert.ok(limit < HOST_COMMAND_TIMEOUT_MS, step);
  assert.ok(HOST_COMMAND_TIMEOUT_MS + 5_000 < 60_000);
});

test("bounded fails a step that does not finish, naming it, and passes one that does", async () => {
  assert.equal(await bounded("a quick step", 1_000, Promise.resolve(7)), 7);
  await assert.rejects(bounded("reading the page", 20, new Promise(() => {})), error => {
    assert.match(error.message, /did not finish reading the page/);
    assert.equal(error.details.reason, "browser_step_timeout");
    return true;
  });
});

test("a page that never answers fails the command instead of holding it", async () => {
  const page = { url: () => `${ORIGIN}/`, title: async () => "Home", evaluate: () => new Promise(() => {}) };
  const state = { origin: ORIGIN, viewport: { width: 640, height: 480 }, deviceScaleFactor: 1, colorScheme: "light", generation: 0 };
  // The fake clock lets the network wait pass at once; the page's own settle never returns, so the step limit ends it.
  const started = Date.now();
  const original = DRIVER_TIMEOUTS_MS.step;
  const result = await runBrowserCommand(["wait", "stable", "10", "20"], { page, state, browserName: "Chromium", sleep: async () => {}, now: () => 0 })
    .then(answer => ({ ...answer, json: JSON.parse(answer.stdout) }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.json.error.code, "COMMAND_FAILED");
  assert.equal(result.json.error.details.reason, "browser_step_timeout");
  assert.ok(Date.now() - started < original + 5_000);
});

test("page errors are reported in full and the first uncaught one as a warning", () => {
  assert.deepEqual(pageErrorReport([]), { warnings: [] });
  const report = pageErrorReport([{ kind: "console", message: "Failed to load resource" }, { kind: "uncaught", message: "TypeError: x is undefined\n    at Screen (app.js:1:2)" },
    { kind: "uncaught", message: "second" }]);
  assert.deepEqual(report.pageErrors.map(error => error.message), ["Failed to load resource", "TypeError: x is undefined", "second"]);
  assert.deepEqual(report.warnings, ["The page threw an error (2 in all): TypeError: x is undefined"]);
  assert.deepEqual(pageErrorReport([{ kind: "console", message: "only logged" }]).warnings, []);
});

test("a first settle whose requests never end says the page was still loading", async () => {
  const page = { url: () => `${ORIGIN}/`, title: async () => "Home", goto: async () => {}, evaluate: async () => ({ stable: true, waitedMs: 600 }) };
  const state = { origin: ORIGIN, viewport: { width: 640, height: 480 }, deviceScaleFactor: 1, colorScheme: "light", generation: 0 };
  let clock = 0;
  const context = { page, state, browserName: "Chromium", sleep: async milliseconds => { clock += milliseconds; }, now: () => clock,
    network: { inflight: () => 1, lastActivity: () => 0 } };
  await runBrowserCommand(["open", ORIGIN, `${ORIGIN}/slow`], context);
  const settled = JSON.parse((await runBrowserCommand(["wait", "stable", "500", "8000"], context)).stdout).data;
  assert.equal(settled.stable, true);
  assert.equal(settled.networkIdle, false);
  assert.deepEqual(settled.warnings, ["Requests were still loading 4.0 s after the page loaded."]);
});

test("a settle that gives up says what was still busy", () => {
  assert.equal(unsettledWarning(8_000, { changing: true, animations: 1, images: 2, timers: 1 }),
    "The page did not settle within 8.0 s (its content or layout kept changing, 1 animation was still running, 2 images were still loading, 1 timer was still pending); the screenshot may show it part-way.");
});

const builtSession = new URL("../../dist/capture/browser-session.js", import.meta.url);
const chromiumPath = (() => {
  try { return chromiumExecutable(require("playwright-core").chromium.executablePath(), process.env); } catch { return undefined; }
})();
const skip = !existsSync(builtSession) ? "run npm run build first" : !chromiumPath ? "Playwright's Chromium is not installed" : false;

/** Pages for each way a capture went wrong, served from their own process: the test's spawnSync calls block this one. */
const SERVER = `
import { createServer } from "node:http";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
const page = (title, head, body) => '<!doctype html><html><head><title>' + title + '</title><style>body{margin:0;background:#fff}</style>' + head + '</head><body>' + body + '</body></html>';
const pages = {
  "/medium": page("Medium", "", '<div style="height:500px;background:#0a0"></div>'),
  "/late": page("Late", "", '<h1>Late</h1><div id="slot"></div><script>setTimeout(() => { document.getElementById("slot").innerHTML = \\'<img alt="Late picture" width="80" height="80" src="/picture.png?delay=600">\\'; }, 1500);</script>'),
  "/fade": page("Fade", '<style>#box{width:100px;height:100px;background:#00f;opacity:0;transition:opacity 1500ms linear}#box.in{opacity:1}</style>',
    '<div id="box" aria-label="Box"></div><script>requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById("box").classList.add("in")));</script>'),
  "/spinner": page("Spinner", '<style>@keyframes spin{to{transform:rotate(360deg)}}#s{width:40px;height:40px;background:#00f;animation:spin 1s linear infinite}</style>', '<div id="s" aria-label="Spinner"></div>'),
  "/busy": page("Busy", "", '<div id="n" aria-label="Counter">0</div><script>let n = 0; setInterval(() => { document.getElementById("n").textContent = String(++n); }, 100);</script>'),
  "/throw": page("Throw", "", '<h1>Before</h1><script>console.error("logged on purpose"); throw new TypeError("Cannot read properties of undefined (reading \\'title\\')");</script>'),
};
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/picture.png") {
    setTimeout(() => { response.writeHead(200, { "content-type": "image/png" }); response.end(PNG); }, Number(url.searchParams.get("delay") ?? 0));
    return;
  }
  response.writeHead(pages[url.pathname] ? 200 : 404, { "content-type": "text/html" });
  response.end(pages[url.pathname] ?? page("Missing", "", ""));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`;

test("a real browser waits for what the page has scheduled and reports what went wrong", { skip, timeout: 180_000 }, async () => {
  const { startBrowserSession } = await import(builtSession);
  const server = spawn(process.execPath, ["--input-type=module", "-e", SERVER], { stdio: ["ignore", "pipe", "inherit"] });
  const directory = mkdtempSync(join(tmpdir(), "explore-browser-fidelity-"));
  let session;
  try {
    const port = await new Promise((resolve, reject) => { server.stdout.once("data", data => resolve(Number(String(data).trim()))); server.once("exit", reject); });
    const origin = `http://127.0.0.1:${port}`;
    session = await startBrowserSession({ directory, viewport: { width: 400, height: 300 }, colorScheme: "light", deviceScaleFactor: 2, origin, environment: process.env });
    const run = (...args) => {
      const result = spawnSync(session.command, [...args, "--session", "expo-explore-runtime", "--platform", "web", "--level", "full", "--json"],
        { env: session.environment, encoding: "utf8", timeout: 60_000 });
      const json = JSON.parse(result.stdout);
      assert.equal(result.status, json.success ? 0 : 1, result.stdout);
      return json;
    };
    const open = path => { assert.equal(run("open", origin, `${origin}${path}`).success, true); return run("wait", "stable", "500", "8000").data; };
    const shot = (name, ...flags) => {
      const path = join(directory, `${name}.png`);
      const answer = run("screenshot", path, ...flags);
      assert.equal(answer.success, true, JSON.stringify(answer));
      return { data: answer.data, png: PNG.sync.read(readFileSync(path)) };
    };
    const pixel = (png, x, y) => { const at = (png.width * y + x) * 4; return [...png.data.subarray(at, at + 3)]; };

    // 2. An image the page shows 1.5 s after load, which loads 0.6 s later, is waited for.
    const late = open("/late");
    assert.equal(late.stable, true, JSON.stringify(late));
    assert.ok(late.waitedMs >= 1_900, `waited ${late.waitedMs} ms`);
    assert.ok(run("snapshot").data.nodes.some(node => node.type === "Image" && node.label === "Late picture"));
    // A fade-in runs to its end before the page counts as settled; a spinner that never ends is not waited for.
    const fade = open("/fade");
    assert.equal(fade.stable, true);
    assert.ok(fade.waitedMs >= 1_200, `waited ${fade.waitedMs} ms`);
    assert.deepEqual(pixel(shot("fade").png, 50, 50), [0, 0, 255]);
    const spinner = open("/spinner");
    assert.equal(spinner.stable, true);
    assert.ok(spinner.waitedMs < 3_000, `waited ${spinner.waitedMs} ms`);
    // 3. A page that never settles is captured with a warning that says so.
    assert.equal(run("open", origin, `${origin}/busy`).success, true);
    const busy = run("wait", "stable", "300", "1500").data;
    assert.equal(busy.stable, false);
    assert.equal(busy.pending.changing, true);
    assert.match(busy.warnings[0], /^The page did not settle within 1\.\d s \(its content or layout kept changing/);

    // 6. A page that threw: its errors are in the settle's and the screenshot's answers, and a new page starts clean.
    const thrown = open("/throw");
    assert.deepEqual(thrown.pageErrors, [{ kind: "console", message: "logged on purpose" },
      { kind: "uncaught", message: "Cannot read properties of undefined (reading 'title')" }]);
    assert.deepEqual(thrown.warnings, ["The page threw an error: Cannot read properties of undefined (reading 'title')"]);
    assert.deepEqual(shot("throw").data.warnings, thrown.warnings);
    assert.equal(open("/medium").pageErrors, undefined);
  } finally {
    await session?.close();
    server.kill();
    rmSync(directory, { recursive: true, force: true });
  }
});
