/**
 * The browser controller's command line: Explore runs it where it would run agent-device, with the same arguments.
 * Each command goes to the session's browser host (browser-host.ts), which acts on the page and answers with
 * agent-device's JSON envelope; this prints it and exits 0 on success, 1 on failure. EXPLORE_BROWSER_STATE names the
 * session's state file.
 */
import { readFile } from "node:fs/promises";
import { BROWSER_CONTROLLER_VERSION, HOST_COMMAND_TIMEOUT_MS } from "./browser-driver.js";
import { HostTimeout, hostRequest } from "./browser-session.js";
import type { BrowserStateFile } from "./browser-host.js";

/**
 * How long this process waits for the host's answer: a little past the host's own limit for a command, so a command the
 * host gave up on is reported with its reason, and a host that answers nothing at all still ends this process.
 */
const ANSWER_TIMEOUT_MS = HOST_COMMAND_TIMEOUT_MS + 5_000;

const envelope = (code: string, message: string, details?: Record<string, unknown>) =>
  JSON.stringify({ success: false, error: { code, message, ...(details ? { details } : {}) } });

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--version") { process.stdout.write(`${BROWSER_CONTROLLER_VERSION}\n`); return 0; }
  const statePath = process.env.EXPLORE_BROWSER_STATE;
  if (!statePath) { process.stdout.write(envelope("INVALID_ARGS", "The browser controller needs EXPLORE_BROWSER_STATE.")); return 1; }
  let state: BrowserStateFile;
  try { state = JSON.parse(await readFile(statePath, "utf8")) as BrowserStateFile; }
  catch (error) { process.stdout.write(envelope("INVALID_ARGS", `The browser controller could not read its state file: ${error instanceof Error ? error.message : String(error)}`)); return 1; }
  let answer: { status: number; body: string };
  try { answer = await hostRequest(state.host, "/command", { argv }, ANSWER_TIMEOUT_MS); }
  catch (error) {
    if (error instanceof HostTimeout) {
      // The command reached the browser and may have acted, so it must not be sent again as if it never ran.
      process.stdout.write(envelope("COMMAND_FAILED", error.message, { reason: "browser_host_timeout", dispatched: "yes", timeoutMs: error.timeoutMs }));
      return 1;
    }
    // Nothing reached the browser, so Explore may send the command again (controller.ts remoteDaemonUnavailable).
    process.stdout.write(envelope("COMMAND_FAILED", "Remote daemon is unavailable",
      { reason: "remote_daemon_unavailable", dispatched: "no", cause: error instanceof Error ? error.message : String(error) }));
    return 1;
  }
  let result: { exitCode?: unknown; stdout?: unknown };
  try { result = JSON.parse(answer.body) as typeof result; } catch { result = {}; }
  if (answer.status !== 200 || typeof result.stdout !== "string") {
    process.stdout.write(envelope("COMMAND_FAILED", `The browser host refused the command (HTTP ${answer.status}).`));
    return 1;
  }
  process.stdout.write(result.stdout);
  return result.exitCode === 0 ? 0 : 1;
}

process.exitCode = await main();
