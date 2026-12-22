import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import test from 'node:test';
import { compactGraphData, launchChromium, withStaticPreview } from './render-preview.mjs';

const fixture = '<!doctype html><html><head></head><body><div id="graph"></div><div id="sidebar"></div><script>' +
  'const container={classList:{remove(){}}};const network={once(){}};network.once(\'stabilizationIterationsDone\',()=>{});</script></body></html>';

test('fallback stays on div classes retained by an inert HTML preview', () => {
  const html = withStaticPreview(fixture, 'aGVsbG8=', { nodes: 4, edges: 6 });
  assert(html.includes('<div id="graph" class="graphify-static-preview">'));
  assert(html.includes('background:url("data:image/jpeg;base64,aGVsbG8=")'));
  assert(html.includes('#graph.graphify-static-preview ~ #sidebar{display:none}'));
  assert(html.includes('Static preview: 4 communities, 6 connections.'));
  assert(!html.includes('<img'));
  assert(!html.includes('<body class='));
});

test('original interactive script still parses and removes static mode', () => {
  const html = withStaticPreview(fixture, 'aGVsbG8=', { nodes: 4, edges: 6 });
  const source = html.split('<script>')[1].split('</script>')[0];
  new Script(source).runInNewContext();
  assert(source.includes("container.classList.remove('graphify-static-preview');\nnetwork.once"));
});

test('unknown upstream initialization, empty data and invalid poster fail loud', () => {
  assert.throws(() => withStaticPreview('<html></html>', 'aGVsbG8=', { nodes: 4, edges: 6 }), /initialization changed/);
  assert.throws(() => withStaticPreview(fixture, 'bad"css', { nodes: 4, edges: 6 }), /base64/);
  assert.throws(() => withStaticPreview(fixture, 'aGVsbG8=', { nodes: 0, edges: 6 }), /Empty rendered graph/);
  const output = withStaticPreview(fixture, 'aGVsbG8=', { nodes: 4, edges: 6 });
  assert.throws(() => withStaticPreview(output, 'aGVsbG8=', { nodes: 4, edges: 6 }), /fresh HTML/);
});


test('compact data reconstructs every graph field in the original key order', () => {
  const original = {
    RAW_NODES: [
      { id: '1', label: 'GitHub / Conta', color: { background: '#fff' }, size: 4, member_count: 7 },
      { id: '2', label: 'quoted "label"', color: { background: '#000' }, size: 8, member_count: 3 },
    ],
    RAW_EDGES: [{ from: '1', to: '2', title: '2 connections', dashes: true, width: 1 }],
  };
  const source = Object.entries(original).map(([name, values]) => 'const ' + name + ' = ' + JSON.stringify(values) + ';').join('\n');
  const compact = compactGraphData(source);
  assert(compact.includes('Object.fromEntries'));
  const restored = new Script(compact + '; JSON.stringify({RAW_NODES, RAW_EDGES})').runInNewContext();
  assert.deepEqual(JSON.parse(restored), original);
  assert.deepEqual(Object.keys(JSON.parse(restored).RAW_NODES[0]), Object.keys(original.RAW_NODES[0]));
});

test('compact graph data preserves script-like labels as inert JSON values', () => {
  const label = '</script><script>globalThis.compromised=true</script> const RAW_EDGES = [1,2]; & \u2028 \u2029';
  const source = 'const RAW_NODES = ' + JSON.stringify([{ id: 'n', label }]) + ';\n' +
    'const RAW_EDGES = ' + JSON.stringify([{ from: 'n', to: 'n', title: label }]) + ';';
  const compact = compactGraphData(source);
  assert(!compact.includes('</script>'));
  assert(!compact.includes('&'));
  const restored = new Script(compact + '; JSON.stringify({RAW_NODES, RAW_EDGES, compromised: globalThis.compromised})').runInNewContext();
  assert.deepEqual(JSON.parse(restored), {
    RAW_NODES: [{ id: 'n', label }],
    RAW_EDGES: [{ from: 'n', to: 'n', title: label }],
  });
});

test('compact data rejects a changed graph emitter or inconsistent rows', () => {
  assert.throws(() => compactGraphData('<html></html>'), /RAW_NODES/);
  assert.throws(() => compactGraphData('const RAW_NODES = [];\nconst RAW_EDGES = [];'), /Empty/);
  assert.throws(() => compactGraphData('const RAW_NODES = [{"id":"a"},{"id":"b","extra":1}];\nconst RAW_EDGES = [{"from":"a","to":"b"}];'), /fields/);
});

/** A Playwright launcher whose pinned revision is 1228, over a browsers directory holding the given entries. */
function launcher(t, executables, failure) {
  const browsers = mkdtempSync(join(tmpdir(), 'arx-graphify-browsers-'));
  t.after(() => rmSync(browsers, { recursive: true, force: true }));
  for (const [entry, file] of executables) {
    mkdirSync(join(browsers, entry, 'chrome-host'), { recursive: true });
    if (file !== undefined) writeFileSync(join(browsers, entry, 'chrome-host', file), '');
  }
  const launches = [];
  return {
    browsers, launches,
    executablePath: () => join(browsers, 'chromium-1228', 'chrome-host', 'chrome'),
    launch: async (options) => {
      launches.push(options);
      if (options.executablePath === undefined) throw new Error(failure ?? "browserType.launch: Executable doesn't exist at " + browsers);
      return 'browser';
    },
  };
}

test('a host without the pinned Chromium launches the newest installed revision that has the executable', async (t) => {
  const chromium = launcher(t, [['chromium-999', 'chrome'], ['chromium-1243', 'chrome'], ['chromium-1300', undefined], ['chromium_headless_shell-1400', 'chrome']]);
  assert.equal(await launchChromium(chromium, { headless: true }), 'browser');
  assert.deepEqual(chromium.launches, [{ headless: true },
    { headless: true, executablePath: join(chromium.browsers, 'chromium-1243', 'chrome-host', 'chrome') }]);
});

test('a host without the headless shell prefers the pinned full Chromium over a newer one', async (t) => {
  const chromium = launcher(t, [['chromium-1228', 'chrome'], ['chromium-1243', 'chrome']]);
  await launchChromium(chromium, {});
  assert.equal(chromium.launches.at(-1).executablePath, chromium.executablePath());
});

test('an installed Chromium that fails to start is not replaced by another revision', async (t) => {
  const chromium = launcher(t, [['chromium-1243', 'chrome']], 'browserType.launch: Target page, context or browser has been closed');
  await assert.rejects(launchChromium(chromium, {}), /has been closed/);
  assert.equal(chromium.launches.length, 1);
});

test('a host without any Chromium names the directory and the install command', async (t) => {
  const chromium = launcher(t, [['firefox-1500', 'chrome']]);
  await assert.rejects(launchChromium(chromium, {}), error =>
    error.message.includes(chromium.browsers) && /pnpm --filter \.\/apps\/web exec playwright install chromium/.test(error.message));
});
