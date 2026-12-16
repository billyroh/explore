import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SourceRoute } from "../contracts/source-route.js";
import { CiError } from "../shared/ci-errors.js";
import { defaultRunner } from "./controller.js";
import { isWithin } from "./fs-safety.js";
import { ownedTemporaryDirectory } from "../shared/owned-temporary.js";
import { captureObserverParameterKeys, prepareCaptureObserver } from "./observer.js";
import type { CommandRunner } from "./run.js";

/** A static web export and the local server that shows it. */
export type ServedWebExport = { origin: string; directory: string; close(): Promise<void> };
/** A running static file server. */
export type StaticServer = { origin: string; close(): Promise<void> };
/** The file that answers a request path, and the status to send with it. */
export type StaticFile = { file: string; status: 200 | 404 };

/** How long `expo export -p web` may run. */
export const WEB_EXPORT_TIMEOUT_MS = 15 * 60_000;
/** The command a web capture exports with, as a person would type it. */
export const WEB_EXPORT_COMMAND = "npx expo export -p web";
/** The most lines and characters of an export failure a message keeps. */
const EXPORT_FAILURE_LINES = 4;
const EXPORT_FAILURE_CHARACTERS = 600;

/** What a capture says when the app does not export a page per route: web capture opens each route's own HTML file. */
export function webOutputNotStatic(found: string): CiError {
  return new CiError({ code: "WEB_OUTPUT_NOT_STATIC", stage: "configuration",
    message: `The app exports for web as ${found}: web capture needs one HTML page per route.`,
    nextAction: "Set expo.web.output to \"static\" in the app config (app.json or app.config.js), then rerun Explore." });
}

/**
 * The lines of `expo export` output that say why it failed: the route it could not export and the error the route
 * threw, without stack frames. Falls back to the last lines when no line names an error.
 */
export function exportFailureDetail(output: string): string {
  const lines = output
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/[A-Za-z0-9_-]{24,}/g, "<redacted>")
    .split("\n")
    .map(line => line.trim())
    .filter(line => line && !line.startsWith("at ") && !/^★|^To upgrade|^npm install -g|^Proceeding with outdated/.test(line));
  const failed = /Failed to statically export/;
  const error = /^(?:Metro error|CommandError|[A-Za-z]*Error)\b[^:]*:/;
  const seen = new Set<string>();
  const picked: string[] = [];
  for (const line of [...lines.filter(line => failed.test(line)), ...lines.filter(line => !failed.test(line) && error.test(line))]) {
    // "Error: X" and "Metro error: X" repeat one cause: keep the first.
    const key = line.replace(error, "").trim() || line;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(line.replace(/^Error:\s*/, ""));
  }
  const detail = picked.length ? picked.slice(0, EXPORT_FAILURE_LINES) : lines.slice(-6);
  const text = detail.join(" | ");
  return text.length > EXPORT_FAILURE_CHARACTERS ? `${text.slice(0, EXPORT_FAILURE_CHARACTERS - 1)}…` : text;
}

/** A failed export as the error a person can act on: the lines that name the failing route and its error, not the stack. */
function webExportFailure(error: unknown): CiError {
  const failure = error as Partial<NodeJS.ErrnoException> & { stdout?: unknown; stderr?: unknown };
  const output = `${typeof failure.stderr === "string" ? failure.stderr : ""}\n${typeof failure.stdout === "string" ? failure.stdout : ""}`;
  const detail = exportFailureDetail(output);
  const timedOut = failure.code === "ETIMEDOUT";
  const message = timedOut ? `${WEB_EXPORT_COMMAND} did not finish in ${WEB_EXPORT_TIMEOUT_MS / 60_000} minutes.`
    : `${WEB_EXPORT_COMMAND} failed: ${detail || (error instanceof Error ? error.message : String(error))}`;
  return new CiError({ code: "WEB_EXPORT_FAILED", stage: "instrumentation", message,
    nextAction: `Run ${WEB_EXPORT_COMMAND} in the app and fix the error it shows (every route must render during a static export, without browser-only APIs), then rerun Explore.`,
    cause: error });
}

/** The HTML files of an export, as paths relative to its root (`index.html`, `notes/1.html`). */
async function htmlFiles(root: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(join(root, prefix), { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory() && entry.name !== "_expo" && entry.name !== "assets") found.push(...await htmlFiles(root, path));
    else if (entry.isFile() && entry.name.endsWith(".html")) found.push(path);
  }
  return found;
}

/**
 * Whether an export is a single-page app (`web.output: "single"`): one index.html, and no page for any other route.
 * A static export writes a page for every route, and expo-router adds `+not-found.html` and `_sitemap.html`.
 */
export async function isSinglePageExport(directory: string, routes: readonly SourceRoute[]): Promise<boolean> {
  const pages = await htmlFiles(directory);
  if (pages.some(page => page !== "index.html")) return false;
  return routes.some(route => route.path !== null && route.path.split(/[?#]/, 1)[0] !== "/");
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
};

/** The Content-Type for a served file, by its extension. */
export function staticContentType(file: string): string {
  return CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
}

async function regularFile(path: string, root: string): Promise<string | undefined> {
  try {
    if (!(await stat(path)).isFile()) return undefined;
    // A link inside the export must not serve a file outside it.
    const real = await realpath(path);
    return isWithin(root, real) ? real : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG") return undefined;
    throw error;
  }
}

/**
 * The file a static Expo export serves for a URL path, as `expo serve` resolves it: the exact file, then `<path>.html`,
 * then `<path>/index.html`. Anything else is a 404 with `+not-found.html` when the export has one.
 */
export async function resolveStaticPath(root: string, urlPath: string): Promise<StaticFile | undefined> {
  const base = await realpath(root);
  const notFound = async (): Promise<StaticFile | undefined> => {
    const file = await regularFile(join(base, "+not-found.html"), base);
    return file ? { file, status: 404 } : undefined;
  };
  const pathname = urlPath.split(/[?#]/, 1)[0] ?? "";
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); }
  catch { return notFound(); }
  if (!decoded.startsWith("/") || decoded.includes("\0")) return notFound();
  const target = join(base, decoded);
  if (!isWithin(base, target)) return notFound();
  const candidates = decoded.endsWith("/") ? [join(target, "index.html")] : [target, `${target}.html`, join(target, "index.html")];
  for (const candidate of candidates) {
    if (!isWithin(base, candidate)) continue;
    const file = await regularFile(candidate, base);
    if (file) return { file, status: 200 };
  }
  return notFound();
}

async function answer(root: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" }).end("Method not allowed.\n");
    return;
  }
  const found = await resolveStaticPath(root, request.url ?? "/");
  if (!found) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found.\n");
    return;
  }
  const { size } = await stat(found.file);
  response.writeHead(found.status, { "Content-Type": staticContentType(found.file), "Content-Length": size });
  if (request.method === "HEAD") { response.end(); return; }
  await new Promise<void>((done, fail) => {
    const stream = createReadStream(found.file);
    stream.on("error", fail);
    response.on("close", () => { stream.destroy(); done(); });
    stream.pipe(response).on("finish", done);
  });
}

/** The process entry that serves an export (web-server-worker), started by serveStaticExport. */
export const WEB_SERVER_WORKER = fileURLToPath(new URL("./web-server-worker.js", import.meta.url));
/** How long the server process may take to say where it listens. */
const SERVER_START_TIMEOUT_MS = 15_000;

/**
 * Serve a static export directory on 127.0.0.1 at a random port, from a child process. The capture drives the browser
 * with synchronous commands (spawnSync), which block this process's event loop: a server in this process could not
 * answer the page while a command waits for it. The child exits when this process closes its stdin, including when it dies.
 */
export async function serveStaticExport(root: string): Promise<StaticServer> {
  const base = await realpath(root);
  const child = spawn(process.execPath, [WEB_SERVER_WORKER, base], { stdio: ["pipe", "pipe", "inherit"] });
  const origin = await new Promise<string>((done, fail) => {
    let buffered = "";
    const timer = setTimeout(() => { child.kill(); fail(new Error("The web server did not start in time.")); }, SERVER_START_TIMEOUT_MS);
    const finish = (error?: Error, value?: string) => {
      clearTimeout(timer);
      child.stdout.removeAllListeners("data");
      child.removeAllListeners("exit");
      if (error) fail(error); else done(value!);
    };
    child.once("error", error => finish(error));
    child.once("exit", code => finish(new Error(`The web server exited (${code}) before it listened.`)));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      const line = buffered.split("\n", 1)[0];
      if (line === undefined || !buffered.includes("\n")) return;
      try {
        const parsed = JSON.parse(line) as { origin?: unknown };
        if (typeof parsed.origin !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(parsed.origin)) throw new Error("no origin");
        finish(undefined, parsed.origin);
      } catch { child.kill(); finish(new Error(`The web server answered without an origin: ${line.slice(0, 200)}`)); }
    });
  });
  let closed: Promise<void> | undefined;
  return {
    origin,
    close: () => closed ??= new Promise<void>(done => {
      if (child.exitCode !== null || child.signalCode !== null) { done(); return; }
      child.once("exit", () => done());
      child.stdin.end();
      child.kill();
    }),
  };
}

/** Serve a static export directory on 127.0.0.1 at a random port, in this process. web-server-worker runs it. */
export async function listenStaticExport(root: string): Promise<StaticServer> {
  const base = await realpath(root);
  const server = createServer((request, response) => {
    answer(base, request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }).end("The file could not be read.\n");
      else response.destroy();
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => { server.off("error", fail); done(); });
  });
  const { port } = server.address() as AddressInfo;
  let closed: Promise<void> | undefined;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => closed ??= new Promise<void>((done, fail) => {
      server.close(error => error ? fail(error) : done());
      server.closeAllConnections();
    }),
  };
}

/**
 * Export an Expo checkout for web with the capture observer bundled in (`expo export -p web`), then serve it on
 * 127.0.0.1. The observer files and the export live in a temporary directory outside the checkout; `close()` stops the
 * server and removes that directory. A caller's `outputDirectory` is kept.
 */
export async function exportAndServeWeb(options: {
  project: string;
  routes: readonly SourceRoute[];
  /** Where the export goes; must be outside the checkout. A temporary directory by default. */
  outputDirectory?: string;
  /** The restricted environment the export runs with, e.g. `baseEnvironment(process.env)`. */
  environment: NodeJS.ProcessEnv;
  runner?: CommandRunner;
  progress?: (message: string) => void;
  signal?: AbortSignal;
}): Promise<ServedWebExport> {
  const runner = options.runner ?? defaultRunner;
  const progress = options.progress ?? (() => undefined);
  options.signal?.throwIfAborted();
  const project = await realpath(options.project);
  const providers = [...new Set(options.routes.map(route => route.provider))];
  if (providers.length !== 1) throw new CiError({ code: "CAPTURE_OBSERVER_PROVIDER_AMBIGUOUS", stage: "instrumentation",
    message: providers.length ? `The routes use more than one navigation provider: ${providers.join(", ")}.` : "There are no routes to export.",
    nextAction: "Capture one navigation provider at a time." });
  let outputDirectory: string | undefined;
  if (options.outputDirectory !== undefined) {
    outputDirectory = resolve(options.outputDirectory);
    if (isWithin(project, outputDirectory)) throw new Error("The web export directory must be outside the application checkout.");
  }
  // Named for this process, so a second Ctrl+C removes it at once and a later run prunes it if the process was killed.
  const root = await ownedTemporaryDirectory("explore-web");
  let server: StaticServer | undefined;
  try {
    let observer: Awaited<ReturnType<typeof prepareCaptureObserver>>;
    try {
      observer = await prepareCaptureObserver({ project, outputDirectory: join(root, "observer"), provider: providers[0]!,
        parameterKeys: captureObserverParameterKeys(options.routes) });
    } catch (error) {
      throw new CiError({ code: "CAPTURE_OBSERVER_UNSUPPORTED", stage: "instrumentation",
        message: error instanceof Error ? error.message : "The route observer could not be prepared.",
        nextAction: "Check the installed Expo and navigation package compatibility for automatic capture instrumentation.", cause: error });
    }
    const directory = outputDirectory ?? join(root, "export");
    options.signal?.throwIfAborted();
    progress("Exporting the app for web.");
    // `--no` stops npx from downloading Expo: the export uses the checkout's own installed CLI.
    try {
      runner({
        command: "npx",
        args: ["--no", "expo", "export", "-p", "web", "--output-dir", directory],
        cwd: project,
        environment: { ...options.environment, ...observer.environment, CI: "1", EXPO_NO_TELEMETRY: "1" },
        timeoutMs: WEB_EXPORT_TIMEOUT_MS,
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      throw webExportFailure(error);
    }
    options.signal?.throwIfAborted();
    const index = await lstat(join(directory, "index.html")).catch(() => undefined);
    if (!index?.isFile()) throw new CiError({ code: "WEB_EXPORT_FAILED", stage: "instrumentation",
      message: `${WEB_EXPORT_COMMAND} wrote no index.html.`,
      nextAction: "Set expo.web.output to \"static\" in the app config, then run npx expo export -p web to check the app exports." });
    if (await isSinglePageExport(directory, options.routes)) throw webOutputNotStatic("a single page (web.output \"single\")");
    server = await serveStaticExport(directory);
    progress(`Serving the web export at ${server.origin}.`);
    const started = server;
    let closed: Promise<void> | undefined;
    return {
      origin: started.origin,
      directory,
      close: () => closed ??= started.close().finally(() => rm(root, { recursive: true, force: true })),
    };
  } catch (error) {
    await server?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
