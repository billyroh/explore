/**
 * Serves a static web export for a web capture, in a process of its own (see serveStaticExport in web-build). It prints
 * one JSON line, `{"origin":"http://127.0.0.1:<port>"}`, once it listens, and exits when its stdin closes, which happens
 * when the capture closes the server or exits.
 */
import { listenStaticExport } from "./web-build.js";

const root = process.argv[2];
if (!root) {
  process.stderr.write("usage: web-server-worker <export directory>\n");
  process.exit(2);
}
const server = await listenStaticExport(root);
process.stdout.write(`${JSON.stringify({ origin: server.origin })}\n`);
const stop = () => { void server.close().finally(() => process.exit(0)); };
process.stdin.on("end", stop);
process.stdin.on("close", stop);
process.stdin.resume();
process.on("SIGTERM", stop);
