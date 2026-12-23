import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { beginExtraction, bound, changedSince, describeStamp, renderIntegrations, timeoutScale } from './refresh.mjs';

const entry = fileURLToPath(new URL('./refresh.mjs', import.meta.url));
const root = resolve(dirname(entry), '../../..');
const source = readFileSync(entry, 'utf8');

function temporary(t) {
  const cwd = mkdtempSync(resolve(tmpdir(), 'arx-graphify-refresh-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(resolve(cwd, '.artifacts/graphify'), { recursive: true });
  writeFileSync(resolve(cwd, '.artifacts/graphify/last-refresh.json'), '{"status":"passed"}\n');
  return cwd;
}

function launch(cwd, python, env = {}) {
  // A pnpm bin shim, such as the one that starts run-gates, exports a NODE_PATH that resolves this checkout's
  // dependencies from any directory. Without it, the child sees only what the temporary root holds.
  const result = spawnSync(process.execPath, [entry], { cwd, env: { ...process.env, NODE_PATH: undefined, ARX_GRAPHIFY_PYTHON: python, ...env }, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.equal(existsSync(resolve(cwd, '.artifacts/graphify/last-refresh.json')), false);
  assert.equal(existsSync(resolve(cwd, '.artifacts/graphify/refresh.lock')), false);
  return result.stderr;
}

function prerequisites(cwd) {
  for (const file of ['AGENTS.md', 'packages/mcp/mcp-client/package.json', '.arx/integrations/graphify/check.mjs', '.arx/integrations/graphify/render-preview.mjs']) {
    const target = resolve(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.endsWith('.json') ? '{}' : '');
  }
  symlinkSync(resolve(root, 'packages/mcp/mcp-client/node_modules'), resolve(cwd, 'packages/mcp/mcp-client/node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
}

test('extract precedes offline clustering and live smoke, with HTML enabled', () => {
  const extract = source.indexOf("run(python, ['-m', 'graphify', 'extract', '.', '--code-only', '--max-workers', '2', '--timing']");
  const cluster = source.indexOf("run(python, ['-m', 'graphify', 'cluster-only', '.', '--no-label']");
  const smoke = source.indexOf('run(process.execPath');
  const preview = source.indexOf("run(process.execPath, [resolve(root, '.arx/integrations/graphify/render-preview.mjs')], bound(120_000, scale))");
  assert(extract > 0 && cluster > extract && smoke > cluster && preview > smoke);
  const runs = source.match(/^ +run\(/gm)?.length;
  assert.equal(runs, 4);
  assert.equal(source.match(/^ {4}run\(.*, bound\(\d[\d_]*, scale\)\);$/gm)?.length, runs);
  const scaleAt = source.indexOf('const scale = timeoutScale();');
  assert(scaleAt > 0 && scaleAt < extract);
  assert(source.indexOf("regenerated('graph-static.jpg')") > preview);
  assert(source.includes("'graph-static.jpg'].map"));
  assert(source.includes('Missing or invalid JPEG preview'));
  assert(source.includes('2 MiB Web preview limit'));
  assert(!source.includes('graph-static.png'));
  assert(!source.includes('--no-viz'));
  assert(source.indexOf("remove('last-refresh.json')") < extract);
  assert(source.indexOf("writeFileSync(resolve(out, 'last-refresh.json')") > smoke);
  assert(source.includes("    requireSettledFiles();\n    writeFileSync(resolve(out, 'last-refresh.json')"));
  const settledAfterExtract = source.indexOf('requireSettledFiles();', extract);
  assert(settledAfterExtract > extract && settledAfterExtract < cluster);
});

test('the timeout scale defaults to 1, accepts decimals from 1 to 10, and yields whole-millisecond bounds', () => {
  assert.equal(timeoutScale({}), 1);
  for (const [raw, scale] of [['1', 1], ['2.5', 2.5], ['10', 10]]) assert.equal(timeoutScale({ ARX_GRAPHIFY_TIMEOUT_SCALE: raw }), scale);
  for (const raw of ['', '0', '0.5', '10.5', '-2', 'abc', '2x', ' 2', '1e1', 'Infinity']) {
    assert.throws(() => timeoutScale({ ARX_GRAPHIFY_TIMEOUT_SCALE: raw }), /Invalid ARX_GRAPHIFY_TIMEOUT_SCALE/);
  }
  assert.equal(bound(45_000, 2.5), 112_500);
  assert.equal(bound(1, 1.5), 2);
});

test('the live smoke and the poster scale every time bound they set', () => {
  for (const file of ['check.mjs', 'render-preview.mjs']) {
    const text = readFileSync(new URL('./' + file, import.meta.url), 'utf8');
    assert.match(text, /const scale = timeoutScale\(\);/, file);
    assert.doesNotMatch(text.replace(/bound\(\d[\d_]*, scale\)/g, ''), /\b\d+_000\b/, file);
  }
  const preview = readFileSync(new URL('./render-preview.mjs', import.meta.url), 'utf8');
  assert.match(preview, /launchChromium\(chromium, \{ headless: true, timeout: bound\(\d[\d_]*, scale\) \}\)/);
  assert.match(preview, /page\.setDefaultTimeout\(bound\(\d[\d_]*, scale\)\)/);
});

test('an invalid timeout scale fails before any Graphify subprocess and cannot retain stale success', t => {
  const cwd = temporary(t);
  prerequisites(cwd);
  const stderr = launch(cwd, process.execPath, { ARX_GRAPHIFY_TIMEOUT_SCALE: 'slow' });
  assert.match(stderr, /Invalid ARX_GRAPHIFY_TIMEOUT_SCALE "slow"/);
  assert.doesNotMatch(stderr, /Graphify command failed/);
});

test('a clone that cannot be compared with origin/master gets a reason instead of a stamp', t => {
  assert.match(describeStamp(temporary(t)), /^No Graphify stamp: git status failed: .*not a git repository/s);
});

test('missing repository prerequisites remove stale success and release lock', t => {
  assert.match(launch(temporary(t), process.execPath), /AGENTS.md/);
});

test('missing Python cannot retain stale success', t => {
  const cwd = temporary(t);
  prerequisites(cwd);
  assert.match(launch(cwd, resolve(cwd, 'missing-python')), /Missing Graphify Python: .*missing-python; create it with section 2 of docs\/cookbook\/project-analysis-integrations\.md/);
});

test('missing workspace dependencies name the install command', t => {
  const cwd = temporary(t);
  prerequisites(cwd);
  unlinkSync(resolve(cwd, 'packages/mcp/mcp-client/node_modules'));
  assert.match(launch(cwd, process.execPath), /Missing workspace dependencies; run: pnpm install/);
});

test('a real failed subprocess is not reported as a successful refresh', t => {
  const cwd = temporary(t);
  prerequisites(cwd);
  // Node rejects Python's -m argument before any Graphify extraction can run.
  for (const file of ['graph.json', 'GRAPH_REPORT.md', 'graph.html', 'graph-static.jpg']) writeFileSync(resolve(cwd, '.artifacts/graphify', file), 'previous artifact');
  assert.match(launch(cwd, process.execPath), /Graphify command failed:.*graphify extract/);
  for (const file of ['graph.json', 'GRAPH_REPORT.md', 'graph.html', 'graph-static.jpg']) assert.equal(readFileSync(resolve(cwd, '.artifacts/graphify', file), 'utf8'), 'previous artifact');
});

test('a subprocess spawn error cannot publish success', { skip: process.platform === 'win32' }, t => {
  const cwd = temporary(t);
  prerequisites(cwd);
  const python = resolve(cwd, 'not-executable');
  writeFileSync(python, '', { mode: 0o600 });
  assert.match(launch(cwd, python), /Graphify command failed:.*error=.*EACCES/);
});

test('files modified since the extraction started are listed, and deleted ones are not', t => {
  const cwd = temporary(t);
  const manifest = resolve(cwd, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ 'old.ts': {}, 'edited.ts': {}, 'deleted.ts': {} }));
  for (const [file, seconds] of [['old.ts', 1000], ['edited.ts', 2000]]) {
    writeFileSync(resolve(cwd, file), '');
    utimesSync(resolve(cwd, file), seconds, seconds);
  }
  assert.deepEqual(changedSince(cwd, manifest, 1_500_000), ['edited.ts']);
});

test('an extraction reads every existing file again when the previous start is unknown', t => {
  const cwd = temporary(t);
  const out = resolve(cwd, '.artifacts/graphify');
  const manifest = resolve(out, 'manifest.json');
  const entries = JSON.stringify({ 'old.ts': {}, 'deleted.ts': {} });
  writeFileSync(resolve(cwd, 'old.ts'), '');
  utimesSync(resolve(cwd, 'old.ts'), 1000, 1000);
  writeFileSync(manifest, entries);
  beginExtraction(cwd, out);
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), { 'deleted.ts': {} });
  writeFileSync(manifest, entries);
  beginExtraction(cwd, out);
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), JSON.parse(entries));
});

const python = resolve(root, '.cache/graphify-venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const skip = !existsSync(python) && 'requires the Graphify environment';
const extractIn = (cwd, out) => {
  const result = spawnSync(python, ['-m', 'graphify', 'extract', '.', '--code-only'],
    { cwd, env: { ...process.env, GRAPHIFY_OUT: out, GRAPHIFY_QUERY_LOG_DISABLE: '1' }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(resolve(out, 'graph.json'), 'utf8');
};

for (const recorded of [true, false]) test('a function added while an extraction ran appears after the next one, ' + (recorded ? 'with' : 'without') + ' a recorded start', { skip }, t => {
  const cwd = temporary(t);
  const out = resolve(cwd, '.artifacts/graphify');
  const file = resolve(cwd, 'module.ts');
  writeFileSync(file, 'export function before() { return 1 }\n');
  const startedAt = beginExtraction(cwd, out);
  assert.match(extractIn(cwd, out), /"before\(\)"/);

  // An edit between Graphify's read of a file and its manifest write leaves exactly this state: the new hash is
  // recorded and the graph has the old content.
  writeFileSync(file, 'export function before() { return 1 }\nexport function added() { return before() }\n');
  const graph = readFileSync(resolve(out, 'graph.json'));
  const analysis = readFileSync(resolve(out, '.graphify_analysis.json'));
  extractIn(cwd, out);
  writeFileSync(resolve(out, 'graph.json'), graph);
  writeFileSync(resolve(out, '.graphify_analysis.json'), analysis);
  assert.doesNotMatch(extractIn(cwd, out), /"added\(\)"/);

  assert.deepEqual(changedSince(cwd, resolve(out, 'manifest.json'), startedAt), ['module.ts']);
  if (!recorded) unlinkSync(resolve(out, 'extraction-started'));
  beginExtraction(cwd, out);
  assert.match(extractIn(cwd, out), /"added\(\)"/);
});

test('a function added before its file was cached appears after the next extraction', { skip }, t => {
  const cwd = temporary(t);
  const out = resolve(cwd, '.artifacts/graphify');
  const file = resolve(cwd, 'module.py');
  const cached = () => readdirSync(resolve(out, 'cache/ast'), { recursive: true }).filter(name => name.endsWith('.json'));
  writeFileSync(file, 'def before():\n    return 1\n');
  beginExtraction(cwd, out);
  extractIn(cwd, out);
  const [previous] = cached();

  // An edit between Graphify's parse of a file and its cache write leaves exactly this state: the entry named by the
  // new content's hash holds the result for the old content.
  writeFileSync(file, 'def before():\n    return 1\n\ndef added():\n    return before()\n');
  assert.match(extractIn(cwd, out), /"added\(\)"/);
  const current = cached().find(name => name !== previous);
  copyFileSync(resolve(out, 'cache/ast', previous), resolve(out, 'cache/ast', current));
  unlinkSync(resolve(out, 'manifest.json'));
  assert.doesNotMatch(extractIn(cwd, out), /"added\(\)"/);

  beginExtraction(cwd, out);
  assert.match(extractIn(cwd, out), /"added\(\)"/);
});

test('an existing lock refuses writes and retains the other owner lock', t => {
  const cwd = temporary(t);
  const lock = resolve(cwd, '.artifacts/graphify/refresh.lock');
  writeFileSync(lock, 'other owner');
  const result = spawnSync(process.execPath, [entry], { cwd, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /lock already exists/);
  assert.equal(readFileSync(lock, 'utf8'), 'other owner');
});

test('renderer uses scoped extracted calls and escapes Mermaid labels', () => {
  const text = [
    'NODE a"<&>() [src=packages/a.ts loc=L1 community=Community 0]',
    'NODE b() [src=packages/b.ts loc=L2 community=Community 0]',
    'NODE .dispose() [src=packages/c.ts loc=L3 community=Community 0]',
    'EDGE a"<&>() --calls [EXTRACTED context=call]--> b() at=packages/a.ts:L4',
    'EDGE b() --calls [EXTRACTED context=call]--> .dispose() at=packages/b.ts:L5',
    'EDGE b() --calls [INFERRED context=call]--> a"<&>() at=packages/b.ts:L6',
    'EDGE unknown() --calls [EXTRACTED context=call]--> b() at=packages/b.ts:L7',
  ].join('\n');
  const result = renderIntegrations([{ title: 'Scoped calls', file: 'query.txt', text }]);
  assert.match(result, /n0_0\["a&#34;&#60;&#38;&#62;\(\)"\]/);
  assert.match(result, /n0_0 --> n0_1/);
  assert.equal((result.match(/ --> /g) || []).length, 1);
  assert(!result.includes('.dispose'));
  assert.match(result, /packages\/a.ts:L1/);
  assert.match(result, /packages\/a.ts:L4/);
  assert.match(result, /does not prove browser rendering/);
});

test('renderer rejects absent source evidence but permits a registry node without calls', () => {
  assert.throws(() => renderIntegrations([{ title: 'Missing', file: 'query.txt', text: 'No matching nodes' }]), /no scoped source nodes/);
  assert.match(renderIntegrations([{ title: 'Registry', file: 'skill.txt', text: 'NODE SkillRegistry [src=packages/skill/skill/src/index.ts loc=L357 community=Community 0]' }]), /SkillRegistry/);
});
