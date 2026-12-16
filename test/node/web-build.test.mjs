import assert from 'node:assert/strict';
import test from 'node:test';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { exportAndServeWeb, resolveStaticPath, serveStaticExport, staticContentType } from '../../dist/capture/web-build.js';
import { writeCaptureObserverPackages } from '../helpers/capture-observer-fixture.mjs';

async function temporary(t, prefix) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeFiles(root, files) {
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), contents);
  }
}

async function exportFixture(t, { notFound = true } = {}) {
  const parent = await temporary(t, 'explore-web-test-');
  const root = join(parent, 'export');
  await writeFiles(root, {
    'index.html': '<p>home</p>', 'about.html': '<p>about</p>', 'notes/index.html': '<p>notes</p>', 'notes/a b.html': '<p>spaced</p>',
    'blog.html': '<p>blog page</p>', 'blog/index.html': '<p>blog index</p>', '_expo/static/js/web/entry.js': 'console.log(1);', 'x.js': 'x',
    ...(notFound ? { '+not-found.html': '<p>missing</p>' } : {}),
  });
  await writeFile(join(parent, 'secret.html'), 'secret');
  return root;
}

const resolved = async (root, path) => {
  const found = await resolveStaticPath(root, path);
  return found && { file: found.file.slice(root.length), status: found.status };
};

test('resolveStaticPath tries the exact file, then .html, then index.html', async t => {
  const root = await exportFixture(t);
  assert.deepEqual(await resolved(root, '/'), { file: '/index.html', status: 200 });
  assert.deepEqual(await resolved(root, '/about'), { file: '/about.html', status: 200 });
  assert.deepEqual(await resolved(root, '/about.html'), { file: '/about.html', status: 200 });
  assert.deepEqual(await resolved(root, '/notes'), { file: '/notes/index.html', status: 200 });
  assert.deepEqual(await resolved(root, '/notes/'), { file: '/notes/index.html', status: 200 });
  assert.deepEqual(await resolved(root, '/blog'), { file: '/blog.html', status: 200 }, 'a page file wins over a folder index');
  assert.deepEqual(await resolved(root, '/x.js'), { file: '/x.js', status: 200 });
  assert.deepEqual(await resolved(root, '/_expo/static/js/web/entry.js'), { file: '/_expo/static/js/web/entry.js', status: 200 });
});

test('resolveStaticPath ignores the query, decodes the path and refuses to leave the root', async t => {
  const root = await exportFixture(t);
  assert.deepEqual(await resolved(root, '/about?tab=1#top'), { file: '/about.html', status: 200 });
  assert.deepEqual(await resolved(root, '/notes/a%20b'), { file: '/notes/a b.html', status: 200 });
  assert.deepEqual(await resolved(root, '/%61bout'), { file: '/about.html', status: 200 });
  for (const path of ['/../secret', '/..%2fsecret', '/%2e%2e/secret.html', '/notes/../../secret', '/%E0%A4%A', '/about%00']) {
    assert.deepEqual(await resolved(root, path), { file: '/+not-found.html', status: 404 }, path);
  }
  assert.deepEqual(await resolved(root, '/missing'), { file: '/+not-found.html', status: 404 });
  assert.deepEqual(await resolved(root, '/about/'), { file: '/+not-found.html', status: 404 }, 'a trailing slash only matches index.html');
});

test('resolveStaticPath returns nothing for a missing page when the export has no +not-found.html', async t => {
  const root = await exportFixture(t, { notFound: false });
  assert.equal(await resolveStaticPath(root, '/missing'), undefined);
});

test('staticContentType maps common web extensions', () => {
  assert.equal(staticContentType('/a/index.html'), 'text/html; charset=utf-8');
  assert.equal(staticContentType('/a/entry.JS'), 'text/javascript; charset=utf-8');
  assert.equal(staticContentType('/a/font.woff2'), 'font/woff2');
  assert.equal(staticContentType('/a/unknown.bin'), 'application/octet-stream');
});

test('serveStaticExport serves files over HTTP on 127.0.0.1', async t => {
  const root = await exportFixture(t);
  const server = await serveStaticExport(root);
  t.after(() => server.close());
  assert.match(server.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const page = await fetch(`${server.origin}/about?x=1`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(await page.text(), '<p>about</p>');
  const script = await fetch(`${server.origin}/x.js`);
  assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(await script.text(), 'x');
  const missing = await fetch(`${server.origin}/missing`);
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), '<p>missing</p>');
  const head = await fetch(`${server.origin}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String('<p>home</p>'.length));
  const post = await fetch(`${server.origin}/`, { method: 'POST' });
  assert.equal(post.status, 405);
  await post.arrayBuffer();
  await server.close();
  await assert.rejects(fetch(`${server.origin}/`));
});

async function projectFixture(t) {
  const root = await temporary(t, 'explore-web-export-test-');
  const project = join(root, 'app');
  await mkdir(project);
  await writeFile(join(project, 'package.json'), '{"main":"expo-router/entry"}');
  await writeCaptureObserverPackages(project);
  return project;
}

const noteRoute = { id: 'note', provider: 'expo-router', kind: 'screen', logicalPath: '/notes/[id]', route: '/notes/1', path: '/notes/1',
  routeFile: 'app/notes/[id].tsx', sourceFiles: [], variant: 'default', parameters: { id: '1' } };

/** A fake runner that records the export command and writes the given files to its output directory. */
function fakeExport(files) {
  const calls = [];
  const runner = request => {
    calls.push({ ...request, metroConfig: request.environment.EXPO_OVERRIDE_METRO_CONFIG && readFileSync(request.environment.EXPO_OVERRIDE_METRO_CONFIG, 'utf8') });
    const directory = request.args[request.args.indexOf('--output-dir') + 1];
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), contents);
    }
    return { stdout: '', stderr: '' };
  };
  return { calls, runner };
}

test('exportAndServeWeb exports with the capture observer, serves the export and cleans up on close', async t => {
  const project = await projectFixture(t);
  const { calls, runner } = fakeExport({ 'index.html': '<p>home</p>', 'notes/1.html': '<p>note</p>' });
  const messages = [];
  const served = await exportAndServeWeb({ project, routes: [noteRoute], environment: { PATH: '/usr/bin', CI: 'true' }, runner,
    progress: message => messages.push(message) });
  t.after(() => served.close());
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.command, 'npx');
  assert.deepEqual(call.args, ['--no', 'expo', 'export', '-p', 'web', '--output-dir', served.directory]);
  assert.equal(call.cwd, await realpath(project));
  assert.equal(call.timeoutMs, 15 * 60_000);
  assert.deepEqual({ PATH: call.environment.PATH, CI: call.environment.CI, EXPO_NO_TELEMETRY: call.environment.EXPO_NO_TELEMETRY },
    { PATH: '/usr/bin', CI: '1', EXPO_NO_TELEMETRY: '1' });
  const metro = call.environment.EXPO_OVERRIDE_METRO_CONFIG;
  assert.match(metro, /metro\.config\.cjs$/);
  assert.match(call.metroConfig, /explore-observer-/);
  assert.match(call.metroConfig, /PROXIES = \{"node_modules\/expo-router\/build\/react-navigation\/core\/SceneView\.js"/);
  const realProject = await realpath(project);
  for (const path of [metro, served.directory]) assert.ok(!path.startsWith(`${realProject}/`), `${path} is outside the checkout`);
  assert.deepEqual(messages, ['Exporting the app for web.', `Serving the web export at ${served.origin}.`]);
  const note = await fetch(`${served.origin}/notes/1`);
  assert.equal(note.status, 200);
  assert.equal(await note.text(), '<p>note</p>');
  await served.close();
  await assert.rejects(lstat(metro));
  await assert.rejects(lstat(served.directory));
  await assert.rejects(fetch(`${served.origin}/`));
});

test('exportAndServeWeb removes the observer files when the export has no index.html', async t => {
  const project = await projectFixture(t);
  const { calls, runner } = fakeExport({ 'app.js': '' });
  await assert.rejects(exportAndServeWeb({ project, routes: [noteRoute], environment: {}, runner }), { code: 'WEB_EXPORT_FAILED' });
  await assert.rejects(lstat(calls[0].environment.EXPO_OVERRIDE_METRO_CONFIG));
});

test('exportAndServeWeb refuses an output directory inside the checkout and mixed providers', async t => {
  const project = await projectFixture(t);
  const { calls, runner } = fakeExport({});
  await assert.rejects(exportAndServeWeb({ project, routes: [noteRoute], outputDirectory: join(project, 'dist'), environment: {}, runner }),
    /outside the application checkout/);
  await assert.rejects(exportAndServeWeb({ project, routes: [noteRoute, { ...noteRoute, id: 'other', provider: 'react-navigation' }], environment: {}, runner }),
    { code: 'CAPTURE_OBSERVER_PROVIDER_AMBIGUOUS' });
  assert.equal(calls.length, 0);
});

test('exportAndServeWeb keeps a caller output directory after close', async t => {
  const project = await projectFixture(t);
  const outputDirectory = join(await temporary(t, 'explore-web-output-'), 'site');
  const { runner } = fakeExport({ 'index.html': '<p>home</p>' });
  const served = await exportAndServeWeb({ project, routes: [noteRoute], outputDirectory, environment: {}, runner });
  assert.equal(served.directory, outputDirectory);
  assert.equal(await (await fetch(`${served.origin}/`)).text(), '<p>home</p>');
  await served.close();
  assert.equal(await readFile(join(outputDirectory, 'index.html'), 'utf8'), '<p>home</p>');
});
