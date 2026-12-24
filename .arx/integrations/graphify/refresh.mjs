/**
 * Run from the repository root before each top-level final response, even without source changes.
 * Read the graph/report/diagram before every task. This entry refreshes ignored artifacts only;
 * it does not install hooks or enforce agent instructions. Requires the existing venv and MCP SDK.
 * Extraction/clustering are bounded to ten minutes each, the live smoke to 45 seconds, and preview to 120 seconds.
 * ARX_GRAPHIFY_TIMEOUT_SCALE (a decimal from 1 to 10, default 1) multiplies these and the smoke/preview inner bounds.
 * Existing graph/report/HTML remain readable during refresh; changed mtimes prove their regeneration.
 * Any existing lock refuses concurrent writers; remove an abandoned lock only after checking its owner.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { branchStamp } from './stamp.mjs';

/** Render named-function call edges from scoped live query text, not inferred runtime relationships.
 * @param {Array<{title: string, file: string, text: string}>} queries Live query evidence.
 * @returns {string} Markdown with escaped Mermaid labels and source locations.
 */
export function renderIntegrations(queries) {
  const escape = value => value.replace(/[&"<>\[\]\x60\r\n]/g, char => '&#' + char.charCodeAt(0) + ';');
  const sections = queries.map(({ title, file, text }, index) => {
    const nodes = new Map();
    for (const match of text.matchAll(/^NODE (.+) \[src=(\S+) loc=(\S+) community=.*\]$/gm)) {
      if (!match[1].startsWith('.')) nodes.set(match[1], match[2] + ':' + match[3]);
    }
    assert(nodes.size > 0, title + ': no scoped source nodes');
    const ids = new Map([...nodes.keys()].map((label, i) => [label, 'n' + index + '_' + i]));
    const edges = [...text.matchAll(/^EDGE (.+) --calls \[EXTRACTED context=call\]--> (.+) at=(\S+)$/gm)]
      .filter(match => ids.has(match[1]) && ids.has(match[2]));
    const diagram = [...ids].map(([label, id]) => '  ' + id + '["' + escape(label) + '"]')
      .concat(edges.map(match => '  ' + ids.get(match[1]) + ' --> ' + ids.get(match[2])));
    const locations = [...nodes].map(([label, location]) => '- ' + escape(label) + ': ' + escape(location) + '.')
      .concat(edges.map(match => '- ' + escape(match[1]) + ' → ' + escape(match[2]) + ': ' + escape(match[3]) + '.'));
    return '## ' + title + '\n\nQuery evidence: [' + file + '](' + file + ').\n\n```mermaid\nflowchart LR\n' + diagram.join('\n') + '\n```\n\n' + locations.join('\n');
  });
  return '# Architecture integrations extracted with Graphify\n\nLive scoped AST queries provide navigation evidence, not runtime verification. Ambiguous member calls are omitted. The protocol smoke does not prove browser rendering.\n\n' + sections.join('\n\n') + '\n';
}

/** Read the slow-host multiplier for every refresh, live-smoke, and preview time bound.
 * @param {Record<string, string | undefined>} env Environment holding the optional ARX_GRAPHIFY_TIMEOUT_SCALE.
 * @returns {number} 1 when the variable is unset; otherwise its decimal value from 1 to 10. Throws on any other value.
 */
export function timeoutScale(env = process.env) {
  const raw = env.ARX_GRAPHIFY_TIMEOUT_SCALE;
  if (raw === undefined) return 1;
  const scale = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  assert(scale >= 1 && scale <= 10, 'Invalid ARX_GRAPHIFY_TIMEOUT_SCALE ' + JSON.stringify(raw) + ': expected a decimal from 1 to 10 with a dot separator, such as 1.5');
  return scale;
}

/** Scale a default time bound.
 * @param {number} milliseconds Bound for an unscaled host.
 * @param {number} scale Multiplier returned by timeoutScale.
 * @returns {number} Whole milliseconds, as spawnSync requires.
 */
export function bound(milliseconds, scale) {
  return Math.round(milliseconds * scale);
}

/** Describe the stamp that the pull request of the current branch needs. A clone that cannot produce one still refreshes.
 * @param {string} root Repository root.
 * @returns {string} The line to print after a successful refresh.
 */
export function describeStamp(root) {
  try {
    const value = branchStamp(root);
    return value ? 'Graphify stamp for the pull request body: ' + value : 'No Graphify stamp needed: the branch changes no code.';
  } catch (error) { return 'No Graphify stamp: ' + error.message; }
}

/** Require the local installs a refresh uses, naming the command that creates a missing one.
 * @param {string} root Repository root.
 * @param {string} python Interpreter of the Graphify environment.
 * @returns {void} Throws when the workspace dependencies or the interpreter is missing.
 */
function requireInstalls(root, python) {
  try { createRequire(resolve(root, 'packages/mcp/mcp-client/package.json')).resolve('@modelcontextprotocol/sdk/client/index.js'); }
  catch (error) { throw new Error('Missing workspace dependencies; run: pnpm install', { cause: error }); }
  assert(existsSync(python), 'Missing Graphify Python: ' + python + '; create it with section 2 of docs/cookbook/project-analysis-integrations.md');
}

/** List the manifest files whose current content the graph may not hold: those modified at or after an extraction started.
 * Graphify reads each file early in the extraction but records its hash at the end, so a file edited in between is
 * recorded as current while the graph holds its previous content, and no later incremental extraction reads it again.
 * Files created after Graphify listed the sources are missing here; the next extraction finds them because the manifest
 * has no entry for them.
 * @param {string} root Repository root that the manifest paths are relative to.
 * @param {string} manifestPath Graphify's manifest.
 * @param {number} startedAt Extraction start in epoch milliseconds.
 * @returns {string[]} Manifest paths modified since the start; a deleted file is not listed.
 */
export function changedSince(root, manifestPath, startedAt) {
  return Object.keys(JSON.parse(readFileSync(manifestPath, 'utf8')))
    .filter(file => (statSync(resolve(root, file), { throwIfNoEntry: false })?.mtimeMs ?? -1) >= startedAt);
}

/** Record that an extraction starts now, and make it read every file that the previous one may have recorded wrongly.
 * The previous start is the modification time of `extraction-started`, so it comes from the same clock as the source
 * files' times. Without that record every existing file is read again. The entries leave the manifest before the
 * extraction runs, so a failed extraction does not lose them; a deleted file keeps its entry, which is how Graphify
 * finds the deletion. Graphify's per-file extraction cache is removed because it has the same gap: it stores a result
 * under the hash that the file has after the result was computed.
 * @param {string} root Repository root.
 * @param {string} out Graphify output directory.
 * @returns {number} The recorded start in epoch milliseconds.
 */
export function beginExtraction(root, out) {
  const manifestPath = resolve(out, 'manifest.json');
  const record = resolve(out, 'extraction-started');
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    for (const file of changedSince(root, manifestPath, statSync(record, { throwIfNoEntry: false })?.mtimeMs ?? 0)) delete manifest[file];
    writeFileSync(manifestPath + '.next', JSON.stringify(manifest, null, 2));
    renameSync(manifestPath + '.next', manifestPath);
  }
  rmSync(resolve(out, 'cache/ast'), { recursive: true, force: true });
  writeFileSync(record, '');
  return statSync(record).mtimeMs;
}

/** Refresh all artifacts from cwd; publish success only after live counts and required outputs pass.
 * @returns {void} Throws on missing prerequisites, lock contention, or any failed subprocess/output.
 */
export function refresh() {
  const root = process.cwd();
  const out = resolve(root, '.artifacts/graphify');
  mkdirSync(out, { recursive: true });
  const lock = resolve(out, 'refresh.lock');
  let fd;
  try { fd = openSync(lock, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Graphify refresh lock already exists: ' + lock + '; check its owner before removing it.');
    throw error;
  }
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n');
    const remove = file => {
      try { unlinkSync(resolve(out, file)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    };
    remove('last-refresh.json');
    const python = process.env.ARX_GRAPHIFY_PYTHON || resolve(root, '.cache/graphify-venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const scale = timeoutScale();
    for (const path of ['AGENTS.md', 'packages/mcp/mcp-client/package.json', '.arx/integrations/graphify/check.mjs', '.arx/integrations/graphify/render-preview.mjs']) {
      assert(statSync(resolve(root, path)).isFile(), 'Missing prerequisite: ' + path);
    }
    requireInstalls(root, python);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|SECRET|TOKEN|PASSWORD/i.test(key)));
    Object.assign(env, { GRAPHIFY_OUT: out, GRAPHIFY_QUERY_LOG_DISABLE: '1', PYTHONDONTWRITEBYTECODE: '1' });
    const run = (command, args, timeout) => {
      const result = spawnSync(command, args, { cwd: root, env, timeout, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      if (result.error || result.signal || result.status !== 0) {
        throw new Error('Graphify command failed: ' + command + ' ' + args.join(' ') + '; status=' + result.status + '; signal=' + result.signal + '; error=' + (result.error?.message || 'none') + '\n' + result.stderr);
      }
    };
    const previous = new Map();
    for (const file of ['graph.json', 'GRAPH_REPORT.md', 'graph.html', 'graph-static.jpg']) {
      try { previous.set(file, statSync(resolve(out, file), { bigint: true }).mtimeNs); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const regenerated = file => assert.notEqual(statSync(resolve(out, file), { bigint: true }).mtimeNs, previous.get(file), 'Graphify did not regenerate ' + file);
    for (const file of ['verification.json', 'catalog-integration.txt', 'mcp-integration.txt', 'skill-integration.txt']) remove(file);
    const startedAt = beginExtraction(root, out);
    const requireSettledFiles = () => {
      const changed = changedSince(root, resolve(out, 'manifest.json'), startedAt);
      assert(changed.length === 0, 'Files changed during the refresh, so the graph may not hold them; run it again after the edits: ' +
        changed.slice(0, 10).join(', ') + (changed.length > 10 ? ' and ' + (changed.length - 10) + ' more' : ''));
    };
    run(python, ['-m', 'graphify', 'extract', '.', '--code-only', '--max-workers', '2', '--timing'], bound(600_000, scale));
    regenerated('graph.json');
    requireSettledFiles();
    run(python, ['-m', 'graphify', 'cluster-only', '.', '--no-label'], bound(600_000, scale));
    regenerated('GRAPH_REPORT.md');
    regenerated('graph.html');
    run(process.execPath, [resolve(root, '.arx/integrations/graphify/check.mjs')], bound(45_000, scale));
    run(process.execPath, [resolve(root, '.arx/integrations/graphify/render-preview.mjs')], bound(120_000, scale));
    regenerated('graph-static.jpg');
    for (const file of ['graph.json', 'GRAPH_REPORT.md', 'ARCHITECTURE_INTEGRATIONS.md', 'graph.html']) {
      assert(readFileSync(resolve(out, file), 'utf8').trim(), 'Empty Graphify artifact: ' + file);
    }
    const jpeg = readFileSync(resolve(out, 'graph-static.jpg'));
    assert(jpeg.length > 4 && jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg.at(-2) === 0xff && jpeg.at(-1) === 0xd9, 'Missing or invalid JPEG preview');
    assert(statSync(resolve(out, 'graph.html')).size <= 2 * 1024 * 1024, 'Graphify HTML exceeds the 2 MiB Web preview limit');
    const artifacts = Object.fromEntries(['graph.json', 'GRAPH_REPORT.md', 'ARCHITECTURE_INTEGRATIONS.md', 'graph.html', 'graph-static.jpg'].map(file => {
      const { size, mtimeMs } = statSync(resolve(out, file));
      assert(size > 0, 'Empty Graphify artifact: ' + file);
      return [file, { size, mtimeMs }];
    }));
    const graph = JSON.parse(readFileSync(resolve(out, 'graph.json'), 'utf8'));
    assert(Array.isArray(graph.nodes) && graph.nodes.length > 0, 'Graph has no nodes');
    assert(Array.isArray(graph.links) && graph.links.length > 0, 'Graph has no edges');
    const evidence = JSON.parse(readFileSync(resolve(out, 'verification.json'), 'utf8'));
    assert.equal(evidence.status, 'passed', 'Live smoke failed');
    assert.equal(Number(evidence.graphStats.text.match(/^Nodes: (\d+)/m)?.[1]), graph.nodes.length, 'Live node count differs');
    assert.equal(Number(evidence.graphStats.text.match(/^Edges: (\d+)/m)?.[1]), graph.links.length, 'Live edge count differs');
    requireSettledFiles();
    writeFileSync(resolve(out, 'last-refresh.json'), JSON.stringify({ status: 'passed', refreshedAt: new Date().toISOString(), nodes: graph.nodes.length, edges: graph.links.length, artifacts }, null, 2) + '\n');
  } finally {
    try { closeSync(fd); } finally { unlinkSync(lock); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    // Read before the extraction, so code committed while it runs is never stamped.
    const stamp = describeStamp(process.cwd());
    refresh();
    console.log(stamp);
  }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
