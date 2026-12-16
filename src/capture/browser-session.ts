/**
 * A browser session for capturing a web app: a headless Chromium that outlives each controller command, and an
 * executable that answers agent-device's commands against its page, so capture drives the browser the way it drives a
 * simulator (one command, its arguments, a JSON envelope on stdout).
 *
 * The browser is owned by a host process (browser-host.ts) started here, detached from the caller, so a caller that
 * runs each command synchronously does not block it. The executable (`<directory>/browser-controller`) forwards its
 * arguments to the host; the host's address and token are in the state file EXPLORE_BROWSER_STATE names.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserHostSettings, BrowserStateFile } from "./browser-host.js";

export type BrowserSession = { command: string; environment: NodeJS.ProcessEnv; close(): Promise<void> };

/** The browser controller's entry, run where agent-device's CLI would be. */
export const BROWSER_CONTROLLER_WORKER = fileURLToPath(new URL("./browser-controller-worker.js", import.meta.url));
const BROWSER_HOST = fileURLToPath(new URL("./browser-host.js", import.meta.url));

const STARTUP_TIMEOUT_MS = 60_000;
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Chromium for Playwright: EXPLORE_BROWSER_EXECUTABLE when set; else the headless shell of the revision the installed
 * playwright-core pins (`pinned` is its `chromium.executablePath()`), as Playwright itself launches headless; else the
 * newest headless shell or Chromium installed beside it by another Playwright release. Undefined leaves the choice,
 * and its error, to Playwright.
 */
export function chromiumExecutable(pinned: string, environment: NodeJS.ProcessEnv): string | undefined {
  if (environment.EXPLORE_BROWSER_EXECUTABLE) return environment.EXPLORE_BROWSER_EXECUTABLE;
  const match = /^(.*)[\\/]chromium-(\d+)[\\/](.+)$/.exec(pinned);
  if (!match) return existsSync(pinned) ? pinned : undefined;
  const [, root, revision, within] = match as unknown as [string, string, string, string];
  const shellIn = (directory: string): string | undefined => {
    if (!existsSync(directory)) return undefined;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const name of ["chrome-headless-shell", "chrome-headless-shell.exe", "headless_shell"]) {
        const candidate = join(directory, entry.name, name);
        if (existsSync(candidate)) return candidate;
      }
    }
    return undefined;
  };
  const installed = (prefix: string) => (existsSync(root) ? readdirSync(root) : [])
    .map(name => new RegExp(`^${prefix}-(\\d+)$`).exec(name)).filter((found): found is RegExpExecArray => !!found)
    .sort((left, right) => Number(right[1]) - Number(left[1])).map(found => join(root, found[0]));
  const candidates = [shellIn(join(root, `chromium_headless_shell-${revision}`)), pinned,
    ...installed("chromium_headless_shell").map(shellIn), ...installed("chromium").map(directory => join(directory, within))];
  return candidates.find((candidate): candidate is string => !!candidate && existsSync(candidate));
}

/** The host did not answer in time. The request reached it, so the command may have run (or may still be running). */
export class HostTimeout extends Error {
  constructor(readonly timeoutMs: number) { super(`The browser host did not answer within ${timeoutMs} ms.`); }
}

/** Sends one request to the host; resolves with its status and body, and rejects with HostTimeout after `timeoutMs`. */
export function hostRequest(host: { port: number; token: string }, path: string, body: unknown, timeoutMs?: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const outgoing = request({ host: "127.0.0.1", port: host.port, path, method: "POST", agent: false,
      headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk as Buffer));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    outgoing.on("error", reject);
    if (timeoutMs !== undefined) {
      // A deadline for the whole exchange, not only for an idle socket: the host sends nothing until it has an answer.
      const timer = setTimeout(() => outgoing.destroy(new HostTimeout(timeoutMs)), timeoutMs);
      outgoing.on("close", () => clearTimeout(timer));
    }
    outgoing.end(payload);
  });
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * Starts headless Chromium with one blank page at the given viewport, scale and color scheme, and returns the command
 * and environment that drive it like agent-device. `close()` ends the browser; it is safe to call more than once.
 */
export async function startBrowserSession(options: {
  directory: string;
  viewport: { width: number; height: number };
  colorScheme: "light" | "dark";
  deviceScaleFactor?: number;
  origin: string;
  environment: NodeJS.ProcessEnv;
}): Promise<BrowserSession> {
  const origin = new URL(options.origin).origin;
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  const statePath = join(options.directory, "browser-state.json");
  const settings: BrowserHostSettings = { directory: options.directory, statePath, viewport: { ...options.viewport },
    deviceScaleFactor: options.deviceScaleFactor ?? 1, colorScheme: options.colorScheme, origin, parentPid: process.pid };
  const logPath = join(options.directory, "browser-host.log");
  const log = await open(logPath, "a", 0o600);
  const host = (() => {
    try {
      return spawn(process.execPath, [BROWSER_HOST], { detached: true, stdio: ["ignore", "pipe", log.fd],
        env: { ...options.environment, EXPLORE_BROWSER_HOST: JSON.stringify(settings) } });
    } finally { void log.close(); }
  })();
  const pid = host.pid;
  const ready = await new Promise<{ ok: true } | { ok: false; message: string }>(resolve => {
    let buffered = "";
    const timer = setTimeout(() => resolve({ ok: false, message: `The browser did not start within ${STARTUP_TIMEOUT_MS / 1_000} s.` }), STARTUP_TIMEOUT_MS);
    const finish = (value: { ok: true } | { ok: false; message: string }) => { clearTimeout(timer); resolve(value); };
    host.stdout!.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const line = buffered.split("\n").find(item => item.startsWith("READY ") || item.startsWith("FAILED "));
      if (!line) return;
      if (line.startsWith("READY ")) finish({ ok: true });
      else {
        let message = line.slice(7);
        try { message = (JSON.parse(message) as { message: string }).message; } catch {}
        finish({ ok: false, message });
      }
    });
    host.on("error", error => finish({ ok: false, message: error.message }));
    host.on("exit", code => finish({ ok: false, message: `The browser host exited (${String(code)}) before it was ready.` }));
  });
  host.stdout!.destroy();
  host.removeAllListeners("exit");
  host.unref();
  if (!ready.ok) {
    if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
    const tail = await readFile(logPath, "utf8").then(text => text.trim().split("\n").slice(-5).join("\n"), () => "");
    throw new Error(`Could not start the browser for web capture: ${ready.message}${tail ? `\n${tail}` : ""}`);
  }

  const command = join(options.directory, "browser-controller");
  await writeFile(command, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(BROWSER_CONTROLLER_WORKER)} "$@"\n`, { mode: 0o700 });

  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const state = await readFile(statePath, "utf8").then(text => JSON.parse(text) as BrowserStateFile, () => undefined);
    if (state) await hostRequest(state.host, "/close", {}, 5_000).catch(() => {});
    const hostPid = state?.host.pid ?? pid;
    if (hostPid === undefined) return;
    // The host closes Chromium and exits; one that does not is killed, which also ends the browser it launched.
    for (let waited = 0; waited < 10_000 && alive(hostPid); waited += 100) await new Promise(resolve => setTimeout(resolve, 100));
    if (alive(hostPid)) process.kill(hostPid, "SIGKILL");
  })();

  return { command, environment: { ...options.environment, EXPLORE_BROWSER_STATE: statePath }, close };
}
