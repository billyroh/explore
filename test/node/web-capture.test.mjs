import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { EAS_CLI_VERSION, runCiMap, webBrowserName } from '../../dist/capture/run.js';
import { captureDeepLink, webRouteLink } from '../../dist/capture/route-capture.js';
import { createSourceCapturePlan } from '../../dist/source/capture-plan.js';
import { CAPTURE_OBSERVER_IDENTIFIER } from '../../dist/capture/observer.js';
import { parseRuntimeExecutionContext } from '../../dist/review/runtime-adapter.js';
import { writeCaptureObserverPackages } from '../helpers/capture-observer-fixture.mjs';
import { resolveTargetConfig, validateExploreConfig } from '../../dist/config/explore-config.js';
import { sideAppearancePasses } from '../../dist/ci/pipeline.js';

const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const route = (id, path = `/${id}`) => ({ id, kind: 'screen', route: path ?? '/item/[id]', path,
  routeFile: path === null ? 'app/item/[id].tsx' : `app/${id}.tsx`, sourceFiles: [`app/${id}.tsx`], variant: 'default', provider: 'expo-router', logicalPath: id });
const ok = data => ({ stdout: JSON.stringify({ success: true, data }), stderr: '' });
const png = PNG.sync.write({ width: 8, height: 5, data: Buffer.alloc(8 * 5 * 4, 255) });

test('a web route link is its path under the served origin; native links keep the app scheme', () => {
  assert.equal(webRouteLink('http://127.0.0.1:4321', route('home')), 'http://127.0.0.1:4321/home');
  assert.equal(webRouteLink('http://127.0.0.1:4321/', route('index', '/')), 'http://127.0.0.1:4321/');
  assert.equal(webRouteLink('https://preview.example.com/some/path', route('notes', '/notes/ridge-trail')), 'https://preview.example.com/notes/ridge-trail');
  assert.equal(webRouteLink('http://127.0.0.1:4321', route('detail', null)), null, 'a route without a concrete path has no link');
  assert.equal(webRouteLink('http://127.0.0.1:4321', route('item', '/item/[id]')), null, 'a dynamic segment without a value has no link');
  assert.throws(() => webRouteLink('sample://', route('home')), error => error.code === 'INVALID_WEB_ORIGIN');
  assert.throws(() => webRouteLink('http://user:secret@127.0.0.1:4321', route('home')), error => error.code === 'INVALID_WEB_ORIGIN');
  assert.equal(captureDeepLink('sample', route('home')), 'sample://home');
});

async function webFixture(t, settings = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'explore-web-capture-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'app');
  mkdirSync(project);
  await writeCaptureObserverPackages(project);
  await writeFile(join(project, 'package.json'), '{"name":"example","main":"index.js"}\n');
  const routes = [route('home'), route('settings')];
  const files = new Map(routes.map(item => [item.routeFile, 'export default function Screen(){return null;}']));
  const plan = createSourceCapturePlan({ baseSha: SHA, headSha: HEAD, baseFiles: files, headFiles: files, changedFiles: [], mode: 'all', provider: 'expo-router' });
  const ids = Object.fromEntries(routes.map(item => [item.id, plan.surfaces.find(row => row.baseSurface.routeFile === item.routeFile).id]));
  const planPath = join(root, 'plan.json');
  await writeFile(planPath, JSON.stringify(plan));
  const requests = [];
  const browsers = [];
  let origin;
  let current = '/';
  let appearance;
  let snapshots = 0;
  const runner = request => {
    requests.push(request);
    const [command] = request.args;
    if (request.command === 'git') return { stdout: command === 'rev-parse' ? `${SHA}\n` : '', stderr: '' };
    if (request.command === 'npx') {
      assert.deepEqual(request.args.slice(0, 2), ['--no', 'expo']);
      if (request.args[2] === 'config') return { stdout: JSON.stringify({ name: 'Web Example', slug: 'web-example', version: '2.0.0',
        ...('web' in settings ? settings.web === undefined ? {} : { web: settings.web } : { web: { output: 'static' } }),
        ...(settings.userInterfaceStyle ? { userInterfaceStyle: settings.userInterfaceStyle } : {}) }), stderr: '' };
      assert.deepEqual(request.args.slice(2, 5), ['export', '-p', 'web']);
      assert.ok(request.environment.EXPO_OVERRIDE_METRO_CONFIG, 'the export bundles the route observer');
      const output = request.args[request.args.indexOf('--output-dir') + 1];
      mkdirSync(output, { recursive: true });
      for (const page of ['index', 'home', 'settings']) writeFileSync(join(output, `${page}.html`), `<p>${page}</p>`);
      return { stdout: '', stderr: '' };
    }
    if (request.command === 'browser-controller') {
      assert.equal(request.args[request.args.indexOf('--platform') + 1], 'web');
      assert.equal(request.args.includes('--device'), false, 'a browser names no device');
      if (command === 'open') {
        assert.equal(request.args[1], origin, 'the browser session names the served origin as its app');
        const url = new URL(request.args[2]);
        assert.equal(url.origin, origin);
        current = url.pathname;
        return ok({ appBundleId: origin, session: 'expo-explore-runtime' });
      }
      if (command === 'appstate') return ok({ appBundleId: origin, session: 'expo-explore-runtime' });
      if (command === 'wait') return ok({});
      if (command === 'settings') { appearance = request.args[2]; return ok({}); }
      if (command === 'snapshot') {
        snapshots += 1;
        return ok({ truncated: false, refsGeneration: snapshots, appBundleId: origin, nodes: [
          { identifier: 'screen-title', type: 'StaticText', label: current, visible: true },
          { identifier: CAPTURE_OBSERVER_IDENTIFIER, type: 'StaticText', visible: true,
            label: JSON.stringify({ provider: 'expo-router', pathname: current, segments: current.split('/').filter(Boolean), parameters: {} }) },
        ] });
      }
      if (command === 'screenshot') { writeFileSync(request.args[1], png); return ok({ path: request.args[1] }); }
    }
    throw new Error(`Unexpected command: ${request.command} ${request.args.join(' ')}`);
  };
  const startBrowser = async options => {
    origin = options.origin;
    appearance = options.colorScheme;
    const browser = { options, closed: false };
    browsers.push(browser);
    // The served export answers the browser's pages.
    const page = await fetch(`${options.origin}/home`);
    browser.servedHome = [page.status, await page.text()];
    // As the browser host does: its state file names the browser it launched.
    const statePath = join(options.directory, 'browser-state.json');
    await writeFile(statePath, JSON.stringify({ browser: { name: 'Chromium 141.0.7390.37' } }));
    return { command: 'browser-controller', environment: { ...options.environment, BROWSER_SESSION: 'fixture', EXPLORE_BROWSER_STATE: statePath },
      close: async () => { browser.closed = true; } };
  };
  const options = { project, mapDirectory: join(root, 'map'), outputDirectory: join(root, 'export'), name: 'Example', platform: 'web',
    buildId: 'source-capture', buildVersion: '1', gitCommit: SHA, bundleId: 'com.example.app', device: 'browser', easProfile: 'capture', expoToken: '',
    planPath, maxScreens: 120, maxActions: 500, maxDurationMinutes: 30, forceFreshBuild: false, confirmExternalRun: true, confirmTrustedSource: true,
    easCommand: 'fake-eas', repackCommand: 'fake-repack', agentDeviceCommand: 'fake-agent-device', viewport: { width: 1280, height: 800 },
    ...(settings.appearance ? { appearance: settings.appearance } : {}),
    environment: { PATH: process.env.PATH, HOME: root, EXPO_TOKEN: 'expo-private', EXPLORE_BROWSER_EXECUTABLE: '/opt/chrome/headless-shell',
      PLAYWRIGHT_BROWSERS_PATH: '/opt/ms-playwright' }, runner, startBrowser };
  return { options, requests, browsers, ids, appearance: () => appearance };
}

test('a web capture exports and serves the checkout and drives a browser: no Expo Services, Expo Build, repack or agent-device', async t => {
  const f = await webFixture(t);
  const result = await runCiMap(f.options);
  assert.equal(result.runStatus, 'complete');
  assert.equal(f.requests.some(request => ['fake-eas', 'fake-repack', 'fake-agent-device', 'eas', 'agent-device', 'xcrun', 'adb'].includes(request.command)), false,
    'only git, the checkout\'s expo CLI and the browser run');
  assert.equal(f.requests.some(request => request.environment.EXPO_TOKEN !== undefined), false, 'nothing gets the Expo token');
  const [browser] = f.browsers;
  assert.deepEqual(browser.options.viewport, { width: 1280, height: 800 });
  assert.equal(browser.options.environment.EXPLORE_BROWSER_EXECUTABLE, '/opt/chrome/headless-shell', 'the browser override reaches the browser host');
  assert.equal(browser.options.environment.PLAYWRIGHT_BROWSERS_PATH, '/opt/ms-playwright');
  assert.equal(browser.options.environment.EXPO_TOKEN, undefined);
  assert.equal(f.requests.some(request => request.command === 'npx' && request.environment.EXPLORE_BROWSER_EXECUTABLE !== undefined), false, 'the export does not get it');
  assert.equal(browser.options.colorScheme, 'light');
  assert.match(browser.options.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(browser.servedHome, [200, '<p>home</p>']);
  assert.equal(browser.closed, true, 'the browser session is closed after the capture');
  await assert.rejects(fetch(`${browser.options.origin}/home`), 'the export server is stopped after the capture');
  const opened = f.requests.filter(request => request.command === 'browser-controller' && request.args[0] === 'open').map(request => new URL(request.args[2]).pathname);
  assert.deepEqual(opened, ['/home', '/settings'], 'each route opens by its path under the origin, with no root link in between');
  const bundle = JSON.parse(await readFile(join(f.options.outputDirectory, 'bundle.json'), 'utf8'));
  assert.equal(bundle.platform, 'web');
  assert.deepEqual(Object.keys(bundle.images), [f.ids.home, f.ids.settings]);
  assert.equal(bundle.outcomes[f.ids.home].landing, 'verified');
  assert.equal(bundle.easBuildId, `web-${SHA.slice(0, 12)}`);
  assert.equal(bundle.images[f.ids.home].buildId, bundle.easBuildId);
  assert.equal(bundle.easProjectId, 'web:web-example');
  assert.equal(bundle.appName, 'Web Example');
  assert.equal(result.easBuildId, null);
  assert.equal(result.simulatorSessionId, null);
  assert.deepEqual(result.app, { name: 'Web Example', version: '2.0.0' });
  assert.equal(result.simulatorRuntime.provider, 'browser');
  assert.equal(result.simulatorRuntime.controller, 'browser');
  assert.equal(result.simulatorRuntime.deviceModel, 'Chromium 141.0.7390.37 (1280×800)', 'the device is the browser the host launched');
  assert.equal(result.simulatorRuntime.orientation, 'landscape');
  const execution = JSON.parse(await readFile(join(f.options.outputDirectory, 'execution.json'), 'utf8'));
  assert.equal(parseRuntimeExecutionContext(execution).provider, 'browser');
  const map = JSON.parse(await readFile(join(f.options.outputDirectory, 'screen-map.json'), 'utf8'));
  assert.equal(map.run.platform, 'web');
  assert.equal(map.run.controller, 'browser');
  assert.equal(map.run.build.source, 'local');
  assert.equal(map.run.bundleId, browser.options.origin);
});

test('a web app that follows the system appearance is captured light, then dark in the same browser', async t => {
  const f = await webFixture(t, { userInterfaceStyle: 'automatic' });
  const result = await runCiMap(f.options);
  assert.equal(result.runStatus, 'complete');
  assert.equal(f.browsers.length, 1);
  assert.deepEqual(f.requests.filter(request => request.args[0] === 'settings').map(request => request.args.slice(1, 3)), [['appearance', 'dark']]);
  const bundle = JSON.parse(await readFile(join(f.options.outputDirectory, 'bundle.json'), 'utf8'));
  assert.deepEqual(Object.keys(bundle.images).sort(), [f.ids.home, `${f.ids.home}@dark`, f.ids.settings, `${f.ids.settings}@dark`].sort());
  assert.deepEqual(result.simulatorRuntime.colorSchemes, ['light', 'dark']);
});

test('a web capture stops before the export when the app does not export a page per route', async t => {
  for (const [web, found] of [[undefined, /web\.output is not set, so it is "single"/], [{ output: 'single' }, /web\.output "single"/], [{ output: 'server' }, /web\.output "server"/]]) {
    const f = await webFixture(t, { web });
    await assert.rejects(runCiMap(f.options), error => error.code === 'WEB_OUTPUT_NOT_STATIC' && found.test(error.message)
      && error.nextAction.includes('Set expo.web.output to "static"'), JSON.stringify(web));
    assert.equal(f.requests.some(request => request.args[2] === 'export'), false, 'nothing is exported');
    assert.equal(f.browsers.length, 0, 'no browser starts');
  }
});

test('an interrupt stops a web capture between routes: no route opens after it', async t => {
  const f = await webFixture(t);
  const interrupt = new AbortController();
  const reason = Object.assign(new Error('The review was interrupted.'), { code: 'LOCAL_REVIEW_INTERRUPTED' });
  const runner = f.options.runner;
  f.options.runner = request => {
    // As a signal or a worker message does: the interrupt arrives as an event, while the first route's commands run.
    if (request.command === 'browser-controller' && request.args[0] === 'open') setTimeout(() => interrupt.abort(reason), 0);
    return runner(request);
  };
  f.options.signal = interrupt.signal;
  await assert.rejects(runCiMap(f.options), error => error.code === 'LOCAL_REVIEW_INTERRUPTED' || /interrupted/.test(error.message));
  const opened = f.requests.filter(request => request.command === 'browser-controller' && request.args[0] === 'open').map(request => new URL(request.args[2]).pathname);
  assert.deepEqual(opened, ['/home'], 'the second route never opens');
  assert.equal(f.browsers[0].closed, true, 'the browser is still closed');
});

test('a setup open step in the app scheme opens the same path on the served origin', async t => {
  for (const [settings, url] of [[{ scheme: 'example' }, 'example://settings?tab=2'], [{}, 'example:///settings?tab=2']]) {
    const f = await webFixture(t);
    if (settings.scheme) f.options.scheme = settings.scheme;
    else {
      // Without app.scheme in config, the app config's own scheme names the app's links.
      const runner = f.options.runner;
      f.options.runner = request => request.command === 'npx' && request.args[2] === 'config'
        ? { stdout: JSON.stringify({ ...JSON.parse(runner(request).stdout), scheme: 'example' }), stderr: '' } : runner(request);
    }
    f.options.setup = [{ action: 'open', url }];
    const result = await runCiMap(f.options);
    assert.equal(result.runStatus, 'complete', url);
    const [first] = f.requests.filter(request => request.command === 'browser-controller' && request.args[0] === 'open').map(request => new URL(request.args[2]));
    assert.equal(first.origin, f.browsers[0].options.origin, url);
    assert.equal(`${first.pathname}${first.search}`, '/settings?tab=2', url);
  }
  const other = await webFixture(t);
  other.options.scheme = 'example';
  other.options.setup = [{ action: 'open', url: 'otherapp://settings' }];
  const outcome = await runCiMap(other.options).then(result => result, error => error);
  const setupFailure = JSON.stringify(outcome);
  assert.match(setupFailure, /SETUP_LINK_OUTSIDE_APP|does not belong/, 'another app\'s scheme is still refused');
});

test('the browser name comes from the browser host state, else Chromium', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'explore-web-browser-name-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'browser-state.json');
  assert.equal(await webBrowserName(undefined), 'Chromium');
  assert.equal(await webBrowserName(state), 'Chromium', 'no state file');
  await writeFile(state, JSON.stringify({ browser: { name: 'Chromium 141.0.7390.37' } }));
  assert.equal(await webBrowserName(state), 'Chromium 141.0.7390.37');
  await writeFile(state, JSON.stringify({ browser: { name: 'Chromium\n<script>' } }));
  assert.equal(await webBrowserName(state), 'Chromium', 'an unexpected name is not recorded');
});

test('the Agent API names a web device without the "unknown" OS version', async t => {
  const { readZipDirectory, readZipEntry } = await import('../../dist/report/zip-reader.js');
  const { loadReport, agentApiReply } = await import('../../dist/report/agent-api.js');
  const { zipReportDirectory } = await import('../../dist/report/preview-deploy.js');
  const fixture = new Uint8Array(await readFile(new URL('../fixtures/example-review-artifact.zip', import.meta.url)));
  const report = JSON.parse(new TextDecoder().decode(await readZipEntry(fixture, readZipDirectory(fixture).get('review.json'), 50_000_000)));
  report.review.runtime.platform = 'web';
  report.review.runtime.device = { model: 'Chromium 141.0.7390.37 (1280×800)', osVersion: 'unknown' };
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'explore-web-agent-api-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, 'review.json'), JSON.stringify(report));
  const loaded = await loadReport(await zipReportDirectory(folder));
  const reply = await agentApiReply({ pageUrl: 'https://example.test/p/token', platforms: ['web'], expiresAt: null }, loaded, '/', new URLSearchParams(), 'application/json');
  assert.equal(JSON.parse(reply.body).app.device, 'Chromium 141.0.7390.37 (1280×800)');
});

test('the runtime execution context accepts a browser only for web', () => {
  const context = { provider: 'browser', controller: 'browser', controllerPackageVersion: 'unknown', easCliVersion: EAS_CLI_VERSION, platform: 'web',
    deviceModel: 'Chrome 1280×800', osVersion: 'unknown', locale: 'unknown', orientation: 'landscape', colorScheme: 'light', sessionLifecycle: 'stopped' };
  assert.equal(parseRuntimeExecutionContext(context).controller, 'browser');
  assert.throws(() => parseRuntimeExecutionContext({ ...context, platform: 'ios' }), /disagree/);
  assert.throws(() => parseRuntimeExecutionContext({ ...context, controller: 'agent-device' }), /disagree|version/);
});

test('a web review plans one browser for every appearance and reads no Expo Build profile', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'explore-web-passes-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  // An eas that works and declares both appearances: without the web guard, the plan would read it and split the passes.
  const marker = join(root, 'eas-called');
  const eas = join(root, 'eas');
  await writeFile(eas, `#!/bin/sh\ntouch '${marker}'\necho '{"appConfig":{"userInterfaceStyle":"automatic"}}'\n`, { mode: 0o755 });
  const resolved = target => resolveTargetConfig(validateExploreConfig({ app: { bundleId: 'com.example.app', easProfile: 'explore' }, device: { name: 'iPhone 17 Pro' },
    capture: { maxSessions: 8 }, targets: { web: { platform: 'web' }, iphone: { platform: 'ios' } } }), { target });
  const input = { share: 8, sides: 1, routes: 40, project: root, easCommand: eas };
  // The fixture is live: a native target reads the profile and splits light and dark into two sessions.
  assert.deepEqual(await sideAppearancePasses(resolved('iphone'), { PATH: process.env.PATH }, input), [['light'], ['dark']]);
  await rm(marker);
  const config = resolved('web');
  assert.equal(config.app.platform, 'web');
  assert.equal(await sideAppearancePasses(config, { PATH: process.env.PATH }, input), undefined);
  await assert.rejects(readFile(marker), { code: 'ENOENT' }, 'the web branch never runs eas config');
});
