import assert from "node:assert/strict";
import test from "node:test";
import { tsImport } from "tsx/esm/api";

const { bounded, runBrowserCommand, DRIVER_TIMEOUTS_MS, HOST_COMMAND_TIMEOUT_MS } = await tsImport("../../src/capture/browser-driver.ts", import.meta.url);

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
