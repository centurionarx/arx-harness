import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { branchStamp, pullRequestStamp } from '../../.arx/integrations/graphify/stamp.mjs'
import {
  countVisibleUnits,
  issueSnapshot,
  nextResolvingIssueStatus,
  parseReferences,
  pullRequestErrors,
  pullRequestSnapshot,
  retainIssueReferences,
  resolvingIssueStatusCommand,
  requiresPullRequestPolicy,
  validateBody,
  validateGraphStamp,
  validateIssue,
  validatePullRequest,
} from './policy.mjs'

/** Two Han characters, built from code points so this spec holds no Chinese text itself. */
const han = String.fromCodePoint(0x4e2d, 0x6587)

const withDetails = (summary) =>
  `${summary}\n\n<details><summary>Aceite e detalhes</summary>A preencher.</details>`

const legalIssue = {
  title: 'Concluir a validação da gestão de Issues',
  body: withDetails('Concluir a validação da gestão de Issues.'),
  assignees: [],
  labels: [],
  type: 'Idea',
  priority: null,
  status: 'In review',
  state: 'open',
  stateReason: null,
}

const canonicalKinds = [
  'kind/feature',
  'kind/bug-fix',
  'kind/doc',
  'kind/testing',
  'kind/cleanup',
  'kind/dependency',
]

// Keep an independent oracle rather than importing the implementation's reserved set.
const legacyLabels = [
  'kind/bug',
  'kind/documentation',
  'feature',
  'bug-fix',
  'doc',
  'cleanup',
  'testing',
  'dependencies',
  'ci',
  'cli',
  'llm',
  'web-search',
]

const reviewedPull = (labels) => ({
  isDraft: false,
  authorType: 'User',
  reviewRequestCount: 1,
  reviewCount: 0,
  labels,
  references: { all: [2], resolving: [], related: [2] },
  issues: new Map([[2, { priority: null }]]),
})

test('counts only text outside details', () => {
  assert.deepEqual(countVisibleUnits(`${han} GitHub Project.<details>texto oculto</details>`), {
    units: 4,
    balanced: true,
    detailsCount: 1,
    allCollapsed: true,
  })
})

test('requires a balanced default-collapsed details region', () => {
  assert.deepEqual(validateBody({ body: 'Trabalho concluído.', assignees: [] }), [
    'o corpo precisa ter uma seção <details> recolhida por padrão',
  ])
  assert.deepEqual(
    validateBody({
      body: 'Trabalho concluído.\n\n<details open><summary>Detalhes</summary>A preencher.</details>',
      assignees: [],
    }),
    ['details precisa vir recolhido por padrão, sem o atributo open'],
  )
  assert.deepEqual(
    validateBody({ body: 'Trabalho concluído.\n\n<details><summary>Detalhes</summary>', assignees: [] }),
    ['toda tag details precisa ser fechada'],
  )
})

test('requires Owner for multiple assignees', () => {
  assert.deepEqual(
    validateBody({
      body: withDetails('Trabalho concluído.'),
      assignees: ['tianyicui', 'tianyicui-bot'],
    }),
    ['com várias Assignees, a primeira linha não vazia precisa ser Owner: @login'],
  )
})

test('accepts an intended Owner while assignment permission is pending', () => {
  assert.deepEqual(
    validateBody({
      body: withDetails('Owner: @octocat\n\nTrabalho concluído.'),
      assignees: [],
    }),
    [],
  )
  assert.deepEqual(
    validateBody({
      body: withDetails('Owner: @octocat\n\nTrabalho concluído.'),
      assignees: ['hubot'],
    }),
    ['com zero ou uma Assignee, não escreva a linha Owner'],
  )
})

test('allows optional metadata in every open Status', () => {
  assert.deepEqual(validateIssue(legalIssue), [])
  for (const status of ['Inbox', 'Backlog', 'Ready', 'In progress', 'In review']) {
    assert.deepEqual(validateIssue({ ...legalIssue, status }), [])
  }
})

test('rejects metadata prefixes in an Issue title', () => {
  const errors = validateIssue({ ...legalIssue, title: '[Bug] Corrigir o erro de recuperação' })
  assert.ok(errors.includes('o título da Issue não pode ter prefixo de Type, Priority, Status, area ou Owner'))
})

test('rejects Chinese text in an Issue title', () => {
  const errors = validateIssue({ ...legalIssue, title: `Corrigir o rótulo ${han}` })
  assert.deepEqual(errors, ['o título da Issue não pode ter texto em chinês'])
})

test('reserves PR kind and legacy labels for pull requests', () => {
  for (const label of [
    ...canonicalKinds,
    'kind/experimental',
    ...legacyLabels,
  ]) {
    assert.ok(
      validateIssue({ ...legalIssue, labels: [label] }).some((error) =>
        error.startsWith('a Issue não pode usar kind de PR nem rótulos antigos: '),
      ),
      label,
    )
  }
  assert.deepEqual(validateIssue({ ...legalIssue, labels: ['area/web', 'source/member'] }), [])
})

test('keeps terminal Status aligned with the native close reason', () => {
  assert.deepEqual(
    validateIssue({ ...legalIssue, status: 'Done', state: 'closed', stateReason: 'completed' }),
    [],
  )
  assert.deepEqual(
    validateIssue({
      ...legalIssue,
      status: 'No action',
      state: 'closed',
      stateReason: 'not_planned',
    }),
    [],
  )
  assert.ok(validateIssue({ ...legalIssue, status: 'Done' }).includes('Done exige o motivo de fechamento Completed'))
})

test('separates resolving and informational references', () => {
  assert.deepEqual(
    parseReferences({
      body: 'Fixes #12\nRelated to #4\nRefs centurionarx/example-repo#7',
      repository: 'centurionarx/example-repo',
    }),
    { all: [4, 7, 12], resolving: [12], related: [4, 7] },
  )
})

test('does not treat pull request references as Issue associations', () => {
  const references = {
    all: [123, 1180, 1181],
    resolving: [123, 1180],
    related: [1181],
  }
  const issues = new Map([
    [1180, {}],
    [1181, {}],
  ])

  assert.deepEqual(retainIssueReferences(references, issues), {
    all: [1180, 1181],
    resolving: [1180],
    related: [1181],
  })
})

test('allows informational references without cross-object constraints', () => {
  const errors = validatePullRequest({
    isDraft: false,
    authorType: 'User',
    reviewRequestCount: 1,
    reviewCount: 0,
    labels: ['kind/cleanup', 'area/infra'],
    references: { all: [4], resolving: [], related: [4] },
    issues: new Map([[4, { type: 'Bug', priority: 'P0', labels: ['area/web'] }]]),
  })
  assert.deepEqual(errors, [])
})

test('enforces highest resolving Priority without Type or area synchronization', () => {
  const pull = {
    isDraft: false,
    authorType: 'User',
    reviewRequestCount: 0,
    reviewCount: 1,
    labels: ['kind/cleanup', 'p0', 'area/web'],
    references: { all: [2, 3], resolving: [2, 3], related: [] },
    issues: new Map([
      [2, { type: 'Feature', priority: 'P2', labels: ['area/web'] }],
      [3, { type: 'Bug', priority: 'P0', labels: ['area/session'] }],
    ]),
  }
  assert.deepEqual(validatePullRequest(pull), [])
  assert.ok(
    validatePullRequest({ ...pull, labels: ['kind/cleanup', 'p2', 'area/web'] }).includes(
      'a Priority do PR deveria ser p0',
    ),
  )
})

test('requires policy only after a human PR enters review', () => {
  assert.equal(
    requiresPullRequestPolicy({
      isDraft: false,
      authorType: 'User',
      reviewRequestCount: 1,
      reviewCount: 0,
    }),
    true,
  )
  assert.equal(
    requiresPullRequestPolicy({
      isDraft: false,
      authorType: 'User',
      reviewRequestCount: 0,
      reviewCount: 0,
    }),
    false,
  )
})

test('maps only explicit review handoffs to review status commands', () => {
  assert.equal(
    resolvingIssueStatusCommand('pull_request', {
      action: 'review_requested',
    }),
    'review-requested',
  )
  assert.equal(
    resolvingIssueStatusCommand('pull_request_review', {
      action: 'submitted',
      review: { state: 'changes_requested' },
    }),
    'changes-requested',
  )
  for (const state of ['approved', 'commented']) {
    assert.equal(
      resolvingIssueStatusCommand('pull_request_review', {
        action: 'submitted',
        review: { state },
      }),
      null,
    )
  }
  assert.equal(
    resolvingIssueStatusCommand('pull_request_review', {
      action: 'dismissed',
      review: { state: 'changes_requested' },
    }),
    null,
  )
})

test('keeps ordinary pull request events as forward-only implementation signals', () => {
  for (const action of ['opened', 'edited', 'synchronize', 'reopened', 'labeled', 'unlabeled']) {
    assert.equal(resolvingIssueStatusCommand('pull_request', { action }), 'implementation')
  }
  assert.equal(
    resolvingIssueStatusCommand('pull_request', { action: 'review_request_removed' }),
    null,
  )
})

test('toggles automation-owned work on request changes and repeated review request', () => {
  for (const status of ['Inbox', 'Backlog', 'Ready']) {
    assert.equal(nextResolvingIssueStatus(status, 'implementation'), 'In progress')
    assert.equal(nextResolvingIssueStatus(status, 'review-requested'), 'In review')
    assert.equal(nextResolvingIssueStatus(status, 'changes-requested'), 'In progress')
  }
  let status = nextResolvingIssueStatus(
    'In review',
    'changes-requested',
    'arx-issue-management',
  )
  assert.equal(status, 'In progress')
  status = nextResolvingIssueStatus(status, 'review-requested')
  assert.equal(status, 'In review')
})

test('preserves human review status and terminal Issues', () => {
  assert.equal(nextResolvingIssueStatus('In progress', 'implementation'), null)
  assert.equal(nextResolvingIssueStatus('In review', 'implementation'), null)
  assert.equal(nextResolvingIssueStatus('In review', 'review-requested'), null)
  assert.equal(nextResolvingIssueStatus('In review', 'changes-requested', 'tianyicui'), null)
  assert.equal(nextResolvingIssueStatus('In review', 'changes-requested'), null)
  assert.equal(nextResolvingIssueStatus('Done', 'review-requested'), null)
  assert.equal(nextResolvingIssueStatus('No action', 'changes-requested'), null)
  assert.equal(nextResolvingIssueStatus(null, 'review-requested'), null)
})

test('keeps lifecycle projection independent of PR metadata enforcement', () => {
  const pull = {
    isDraft: false,
    authorType: 'User',
    reviewRequestCount: 1,
    reviewCount: 0,
    labels: [],
    references: { all: [2], resolving: [2], related: [] },
    issues: new Map([[2, { priority: null }]]),
  }

  assert.ok(validatePullRequest(pull).length > 0)
  assert.equal(nextResolvingIssueStatus('Inbox', 'review-requested'), 'In review')
})

test('exempts Draft, Bot, and App PRs', () => {
  const invalid = {
    isDraft: false,
    labels: [],
    references: { all: [], resolving: [], related: [] },
    issues: new Map(),
    reviewRequestCount: 1,
    reviewCount: 0,
  }
  assert.deepEqual(validatePullRequest({ ...invalid, authorType: 'Bot' }), [])
  assert.deepEqual(validatePullRequest({ ...invalid, authorType: 'App' }), [])
  assert.deepEqual(validatePullRequest({ ...invalid, authorType: 'User', isDraft: true }), [])
  assert.ok(validatePullRequest({ ...invalid, authorType: 'User' }).length > 0)
})

test('requires repository PR labels in the enforcement scope', () => {
  const errors = validatePullRequest({
    isDraft: false,
    authorType: 'User',
    reviewRequestCount: 1,
    reviewCount: 0,
    labels: [],
    references: { all: [2], resolving: [], related: [2] },
    issues: new Map([[2, { priority: null }]]),
  })
  assert.ok(errors.includes('o PR precisa ter exatamente um kind/* permitido; tem 0'))
  assert.ok(errors.includes('o PR precisa ter pelo menos um area/*'))
})

test('accepts exactly the canonical kinds with extensible areas', () => {
  for (const kind of canonicalKinds) {
    assert.deepEqual(validatePullRequest(reviewedPull([kind, 'area/future-domain'])), [], kind)
  }
})

test('rejects multiple, unknown, legacy, and Issue-source PR labels', () => {
  assert.ok(
    validatePullRequest(
      reviewedPull(['kind/feature', 'kind/doc', 'area/web']),
    ).includes('o PR precisa ter exatamente um kind/* permitido; tem 2'),
  )
  assert.ok(
    validatePullRequest(reviewedPull(['kind/experimental', 'area/web'])).includes(
      'o PR tem kind/* não suportado: kind/experimental',
    ),
  )
  for (const label of legacyLabels) {
    assert.ok(
      validatePullRequest(reviewedPull(['kind/feature', 'area/web', label])).some((error) =>
        error.startsWith('o PR tem rótulos antigos: '),
      ),
      label,
    )
  }
  assert.ok(
    validatePullRequest(
      reviewedPull(['kind/feature', 'area/web', 'source/internal-pr']),
    ).includes('source/* é só para Issues: source/internal-pr'),
  )
})

test('allows missing Priority only when resolving Issues are also unprioritized', () => {
  const pull = {
    isDraft: false,
    authorType: 'User',
    reviewRequestCount: 1,
    reviewCount: 0,
    labels: ['kind/feature', 'area/web'],
    references: { all: [2], resolving: [2], related: [] },
    issues: new Map([[2, { priority: null }]]),
  }
  assert.deepEqual(validatePullRequest(pull), [])
  assert.ok(
    validatePullRequest({ ...pull, issues: new Map([[2, { priority: 'P2' }]]) }).includes(
      'a Priority do PR deveria ser p2',
    ),
  )
  assert.ok(
    validatePullRequest({ ...pull, labels: [...pull.labels, 'p2'] }).includes(
      'um PR com Priority que resolve Issues exige Priority em cada Issue resolvida',
    ),
  )
})

function serveApi(t, responses) {
  const previousToken = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  t.after(() => {
    if (previousToken === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = previousToken
  })
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { pathname, searchParams } = new URL(url)
    const respond = responses.get(pathname.replace(/^\/repos\/[^/]+\/[^/]+/, ''))
    assert(respond, `unexpected request ${url}`)
    return respond(searchParams)
  })
}

test('issue snapshots treat a missing number or a pull request as no Issue and keep other API failures fatal', async (t) => {
  serveApi(t, new Map([
    ['/issues/744', () => new Response('{"message":"Not Found"}', { status: 404 })],
    ['/issues/20', () => Response.json({ number: 20, pull_request: {} })],
    ['/issues/9', () => new Response('unavailable', { status: 500 })],
  ]))

  assert.equal(await issueSnapshot(744, null), null)
  assert.equal(await issueSnapshot(20, null), null)
  await assert.rejects(issueSnapshot(9, null), /GET \/repos\/.+\/issues\/9: 500/)
})

const blob = (digit) => digit.repeat(40)
const changedCode = [{ filename: 'packages/a/src/index.ts', status: 'modified', sha: blob('1') }]
const stampedPull = (overrides) => ({ isDraft: false, isStacked: false, authorType: 'User', body: '', files: changedCode, ...overrides })

test('requires the Graphify stamp of the current head from a ready human PR that changes code', () => {
  const stamp = pullRequestStamp(changedCode)
  assert.match(validateGraphStamp(stampedPull())[0], /não tem o selo do Graphify deste head/)
  assert.deepEqual(validateGraphStamp(stampedPull({ body: `Selo: ${stamp}` })), [])
  const pushed = [{ ...changedCode[0], sha: blob('2') }]
  assert.equal(validateGraphStamp(stampedPull({ body: `Selo: ${stamp}`, files: pushed })).length, 1)
  for (const exempt of [
    { isDraft: true },
    { isStacked: true },
    { authorType: 'Bot' },
    { files: [{ filename: 'docs/testing.md', status: 'modified', sha: blob('1') }, { filename: 'package.json', status: 'modified', sha: blob('2') }] },
  ]) {
    assert.deepEqual(validateGraphStamp(stampedPull(exempt)), [])
  }
})

test('the PR check reads every page of files and exempts a PR stacked on another branch', async (t) => {
  const files = Array.from({ length: 101 }, (_, index) => ({ filename: `src/${index}.ts`, status: 'modified', sha: blob('1') }))
  const pull = { body: '', draft: false, user: { type: 'User' }, labels: [], base: { ref: 'master', repo: { default_branch: 'master' } } }
  serveApi(t, new Map([
    ['/pulls/7', () => Response.json(pull)],
    ['/pulls/7/files', (query) => Response.json(files.slice((query.get('page') - 1) * 100, query.get('page') * 100))],
    ['/pulls/7/requested_reviewers', () => Response.json({ users: [], teams: [] })],
    ['/pulls/7/reviews', () => Response.json([])],
  ]))
  const errorCount = async () => pullRequestErrors(await pullRequestSnapshot(7)).length

  assert.equal(await errorCount(), 1)
  pull.body = `Selo: ${pullRequestStamp(files.slice(0, 100))}`
  assert.equal(await errorCount(), 1)
  pull.body = `Selo: ${pullRequestStamp(files)}`
  assert.equal(await errorCount(), 0)
  pull.body = ''
  pull.base.ref = 'claude/lower-layer'
  assert.equal(await errorCount(), 0)
})

test('the branch stamp equals the stamp of the files GitHub lists and ignores what master changed', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'arx-graph-stamp-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const write = (path, text) => writeFileSync(join(root, path), text)
  const commit = () => {
    git('add', '--all')
    git('commit', '--quiet', '--message', 'change')
  }
  const markMaster = () => git('update-ref', 'refs/remotes/origin/master', 'master')

  git('init', '--quiet', '--initial-branch', 'master')
  for (const path of ['edited.ts', 'deleted.py', 'moved.mjs', 'other.ts']) write(path, `original ${path}\n`)
  commit()
  markMaster()
  git('checkout', '--quiet', '-b', 'topic')
  assert.equal(branchStamp(root), null)

  write('edited.ts', 'changed\n')
  assert.throws(() => branchStamp(root), /uncommitted code: edited\.ts/)
  write('added file.tsx', 'new\n')
  write('notes.md', 'prose\n')
  rmSync(join(root, 'deleted.py'))
  renameSync(join(root, 'moved.mjs'), join(root, 'target.mjs'))
  commit()
  const sha = (path) => git('rev-parse', `HEAD:${path}`)
  const listed = [
    { filename: 'added file.tsx', status: 'added', sha: sha('added file.tsx') },
    { filename: 'deleted.py', status: 'removed', sha: blob('9') },
    { filename: 'edited.ts', status: 'modified', sha: sha('edited.ts') },
    { filename: 'notes.md', status: 'added', sha: sha('notes.md') },
    { filename: 'target.mjs', status: 'renamed', previous_filename: 'moved.mjs', sha: sha('target.mjs') },
  ]
  const stamp = branchStamp(root)
  assert.equal(stamp, pullRequestStamp(listed))

  git('checkout', '--quiet', 'master')
  write('other.ts', 'moved on\n')
  commit()
  markMaster()
  git('checkout', '--quiet', 'topic')
  git('merge', '--quiet', '--no-edit', 'master')
  assert.equal(branchStamp(root), stamp)

  write('edited.ts', 'changed again\n')
  commit()
  assert.notEqual(branchStamp(root), stamp)

  git('checkout', '--quiet', '--orphan', 'unrelated')
  commit()
  assert.throws(() => branchStamp(root), /shares no history with origin\/master in this clone/)
})
