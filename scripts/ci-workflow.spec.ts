import { readdirSync, readFileSync } from 'node:fs'
import { dirname, matchesGlob, posix, resolve } from 'node:path'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '..')
const runnerPrivatePnpmDestination = '${{ runner.temp }}/setup-pnpm'
const nativeWindowsPnpmDestination = '${{ runner.temp }}/setup-pnpm-js'
const aptUpdateScript = 'scripts/apt-update-ubuntu-archive.sh'
const aptUpdateCommand = `bash "$GITHUB_WORKSPACE/${aptUpdateScript}"`

describe('CI workflow', () => {
  it('isolates every pnpm action setup destination per runner', () => {
    const files = ['.github/workflows/ci.yml', '.github/workflows/ci-master.yml']
    const setups: Array<{ jobName: string; step: unknown }> = []
    for (const file of files) {
      const workflow: unknown = yaml.load(readFileSync(resolve(root, file), 'utf8'))
      if (!isRecord(workflow) || !isRecord(workflow.jobs)) throw new TypeError(`${file} must define jobs`)
      for (const [jobName, job] of Object.entries(workflow.jobs)) {
        if (!isRecord(job) || !Array.isArray(job.steps)) continue
        for (const step of job.steps) {
          if (!isRecord(step) || typeof step.uses !== 'string' || !step.uses.startsWith('pnpm/action-setup@')) continue
          setups.push({ jobName, step })
        }
      }
    }

    expect(setups.length).toBeGreaterThan(0)
    for (const { jobName, step } of setups) {
      expect(step, `${jobName} must not share pnpm/action-setup's default destination`).toMatchObject({
        with: {
          dest: jobName === 'windows-native'
            ? nativeWindowsPnpmDestination
            : runnerPrivatePnpmDestination,
        },
      })
      if (jobName === 'windows-native') expect(step).not.toMatchObject({ with: { standalone: true } })
    }
  })

  it('routes to the in-house pools only pull requests from a branch of this repository', () => {
    const expressions: string[] = []
    const collect = (value: unknown): void => {
      if (typeof value === 'string') {
        if (/vars\.ARX_CI_FAILOVER_/.test(value)) expressions.push(value.replaceAll(/\s+/g, ' ').trim())
      } else if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect)
    }
    collect(loadWorkflow('.github/workflows/ci.yml'))

    expect(expressions.filter(expression => expression.includes("fromJSON('[\"self-hosted\""))).toHaveLength(5)
    // A deleted head repository is null, which also differs from this repository.
    const sameRepository = "github.event.pull_request.user.login != 'dependabot[bot]' "
      + '&& github.event.pull_request.head.repo.full_name == github.repository'
    const inHouse = ['LINUX', 'WINDOWS'].map(os => `vars.ARX_CI_FAILOVER_${os} == 'selfhosted' && ${sameRepository}`)
    const hosted = "vars.ARX_CI_FAILOVER_LINUX != 'selfhosted' || github.event.pull_request.user.login == 'dependabot[bot]' "
      + '|| github.event.pull_request.head.repo.full_name != github.repository'
    // The whole expression is one selector, or one selector that picks between two literals. The other choice of a
    // pool is a standard GitHub-hosted label: a job whose label no runner has stays queued.
    const choice = /^ && (?:'[^']*' \|\| '[^']*'|fromJSON\('[^']*'\) \|\| '(?:ubuntu|windows)-(?:latest|[\d.]+)') \}\}$/
    for (const expression of expressions) {
      const valid = expression === hosted || inHouse.some(selector => (
        expression === selector || (expression.startsWith(`\${{ ${selector}`) && choice.test(expression.slice(4 + selector.length)))
      ))
      expect(valid, expression).toBe(true)
    }
  })

  it('names an in-house pool only in the failover selectors and the dispatch-only drills', () => {
    const named: string[] = []
    for (const file of readdirSync(resolve(root, '.github/workflows')).filter(name => /\.ya?ml$/.test(name)).sort()) {
      const { jobs } = loadWorkflow(`.github/workflows/${file}`)
      if (!isRecord(jobs)) throw new TypeError(`${file} must define jobs`)
      for (const [jobName, job] of Object.entries(jobs)) {
        if (isRecord(job) && /self-hosted|vm-backup|arx-win-ci/.test(JSON.stringify([job['runs-on'], job.strategy]))) {
          named.push(`${file} ${jobName}`)
          if (file === 'ci.yml') expect(job['runs-on'], jobName).toContain('vars.ARX_CI_FAILOVER_')
        }
      }
    }
    // Other tests in this file pin the dispatch-only condition of the two drills.
    expect(named).toEqual([
      'ci-master.yml serial-linux-selfhosted',
      'ci-master.yml serial-windows',
      'ci.yml node-24',
      'ci.yml node-24-coverage',
      'ci.yml node-24-consumers',
      'ci.yml windows-native',
      'ci.yml all-checks-passed',
    ])
  })

  it('keeps required Wine and native Windows jobs, native failover, and a dispatch-only standby', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const masterWorkflow = loadWorkflow('.github/workflows/ci-master.yml')
    if (!isRecord(workflow.jobs)
      || !isRecord(workflow.jobs.windows)
      || !isRecord(workflow.jobs['windows-native'])
      || !isRecord(workflow.jobs['node-24'])
      || !isRecord(workflow.jobs['node-24-coverage'])
      || !isRecord(workflow.jobs['node-24-consumers'])
      || !isRecord(workflow.jobs['all-checks-passed'])
      || !isRecord(masterWorkflow.jobs)
      || !isRecord(masterWorkflow.jobs['wine-apt-cache'])
      || !isRecord(masterWorkflow.jobs['serial-windows'])) {
      throw new TypeError('CI workflow must define windows, windows-native, node-24, node-24-coverage, node-24-consumers, and all-checks-passed; ci-master must define wine-apt-cache and serial-windows')
    }

    const windows = workflow.jobs.windows
    const windowsNative = workflow.jobs['windows-native']
    const wineAptCache = masterWorkflow.jobs['wine-apt-cache']
    const serialWindows = masterWorkflow.jobs['serial-windows']
    const node24 = workflow.jobs['node-24']
    const node24Coverage = workflow.jobs['node-24-coverage']
    const node24Consumers = workflow.jobs['node-24-consumers']
    const aggregate = workflow.jobs['all-checks-passed']
    if (!Array.isArray(windows.steps) || !Array.isArray(aggregate.needs)) {
      throw new TypeError('Windows job must define steps and the aggregate must define needs')
    }
    const commandSteps = windows.steps.filter((step): step is Record<string, unknown> & { run: string } => (
      isRecord(step) && typeof step.run === 'string'
    ))

    // Required PR job: Wine on ubuntu-latest, runs wine-windows-gates.sh.
    expect(windows['runs-on']).toBe('ubuntu-latest')
    expect(windows.name).toBe('windows node 24 / wine blocking')
    expect(windows.if).toBe("github.event_name == 'pull_request'")
    expect(commandSteps.some(step => step.run.includes('wine-windows-gates.sh'))).toBe(true)

    // windows-native: required native job with failover, runs windows-complete.
    // Its pool is resolved by the Windows-specific switch.
    expect(typeof windowsNative['runs-on']).toBe('string')
    expect(windowsNative['runs-on']).toContain('ARX_CI_FAILOVER_WINDOWS')
    expect(windowsNative['runs-on']).not.toContain('ARX_CI_FAILOVER_LINUX')
    expect(windowsNative['runs-on']).toContain('self-hosted')
    expect(windowsNative['runs-on']).toContain('arx-win-ci')
    // A hosted pool this organization does not define never fails: the job
    // queues until GitHub's 24-hour limit expires. Pin the standard label so a
    // reintroduced private pool name is a deliberate edit, not a silent stall.
    expect(windowsNative['runs-on']).toContain('windows-2025')
    expect(windowsNative.name).toBe('windows node 24 / native complete')
    expect(windowsNative.if).toBe("github.event_name == 'pull_request'")
    expect(windowsNative.env).toMatchObject({
      ARX_COVERAGE_TEST_TIMEOUT_MS: '30000',
    })
    const nativeSteps = windowsNative.steps as unknown[]
    const nativeCommandSteps = nativeSteps.filter((step): step is Record<string, unknown> & { run: string } => (
      isRecord(step) && typeof step.run === 'string'
    ))
    expect(nativeCommandSteps.map(step => step.run)).toContain('pnpm run check:ci:windows-complete')
    // The shard, worker, and gate counts are sized from the runner's cores
    // before the gates start, never pinned for a larger pool.
    const sizing = nativeCommandSteps.findIndex(step => step.name === 'Size the gate inventory to this runner')
    const gates = nativeCommandSteps.findIndex(step => step.run === 'pnpm run check:ci:windows-complete')
    expect(sizing).toBeGreaterThanOrEqual(0)
    expect(sizing).toBeLessThan(gates)
    for (const name of ['ARX_COVERAGE_PARTITIONS', 'ARX_COVERAGE_MAX_WORKERS', 'ARX_GATE_CONCURRENCY', 'ARX_PUBLINT_CONCURRENCY']) {
      expect(nativeCommandSteps[sizing]?.run).toContain(`"${name}=$`)
      expect(windowsNative.env).not.toHaveProperty(name)
    }

    // wine-apt-cache: master-only, seeds the Wine apt cache, lives in ci-master.
    expect(wineAptCache.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/master'")
    expect(wineAptCache['runs-on']).toBe('ubuntu-latest')

    // serial-windows: dispatch-only standby drill, self-hosted, non-blocking, lives in ci-master.
    expect(serialWindows.if)
      .toBe("github.event_name == 'workflow_dispatch' && inputs.suite == 'self-hosted-windows-drill' && github.ref == 'refs/heads/master'")
    expect(serialWindows['runs-on']).toEqual(['self-hosted', 'arx-win-ci', 'windows'])
    expect(serialWindows.name).toBe('serial / windows (self-hosted standby)')

    // Aggregate: Wine `windows` and native `windows-native` both required.
    expect(aggregate.needs).toContain('windows')
    expect(aggregate.needs).toContain('windows-native')
    // The verdict always runs and fails on a skipped dependency, so each one runs
    // on exactly the events the verdict runs on.
    expect(aggregate.if).toBe("always() && github.event_name == 'pull_request'")
    expect(JSON.stringify(aggregate.steps)).toContain("contains(needs.*.result, 'skipped')")
    for (const need of aggregate.needs.map(String)) {
      expect(workflowJob(workflow, need).if, need).toBe("github.event_name == 'pull_request'")
    }
    expect(aggregate.needs).not.toContain('serial-windows')

    // Linux failover is a separate switch: the three required Linux workers
    // and the verdict job resolve their pool through ARX_CI_FAILOVER_LINUX,
    // never the Windows switch.
    for (const [jobName, job] of [['node-24', node24], ['node-24-coverage', node24Coverage], ['node-24-consumers', node24Consumers]] as const) {
      expect(typeof job['runs-on']).toBe('string')
      expect(job['runs-on'], `${jobName} runs-on must use the Linux failover switch`).toContain('ARX_CI_FAILOVER_LINUX')
      expect(job['runs-on'], `${jobName} runs-on must not use the Windows failover switch`).not.toContain('ARX_CI_FAILOVER_WINDOWS')
      expect(job['runs-on']).toContain('vm-backup')
    }
    expect(aggregate['runs-on']).toContain('ARX_CI_FAILOVER_LINUX')
    expect(aggregate['runs-on']).not.toContain('ARX_CI_FAILOVER_WINDOWS')
    expect(aggregate['runs-on']).toContain('vm-backup')
  })

  it('exempts push from cancellation in ci-master and gives each dispatched suite its own group', () => {
    const workflow = loadWorkflow('.github/workflows/ci-master.yml')
    const prWorkflow = loadWorkflow('.github/workflows/ci.yml')
    if (!isRecord(workflow.jobs) || !isRecord(workflow.concurrency)) {
      throw new TypeError('ci-master workflow must define jobs and a workflow-level concurrency block')
    }
    if (!isRecord(prWorkflow.jobs)) {
      throw new TypeError('ci workflow must define jobs')
    }

    // Cancellation applies to the whole superseded RUN, so this has to be
    // decided at workflow level and gated on the event: a job-level group
    // cannot exempt its job from its run being cancelled. Only push is exempt,
    // so a burst of merges does not cancel the cache seeder. The negated form
    // is load-bearing: `== 'pull_request'` would also stop cancelling
    // workflow_dispatch, and a re-dispatched runner benchmark holds up to 12
    // larger runners for 15 minutes in its group on master.
    expect(workflow.concurrency['cancel-in-progress']).toBe("${{ github.event_name != 'push' }}")
    // Each dispatched suite has its own group, so a benchmark neither cancels a
    // drill nor queues behind one, and a master push never waits behind a drill.
    expect(workflow.concurrency.group).toBe(
      "${{ github.workflow }}-${{ github.ref }}-${{ github.event_name == 'workflow_dispatch' && inputs.suite || 'push' }}",
    )

    // The PR-only ci.yml still cancels a superseded run on a new push, so a
    // fresh head does not stack a second full 9-job run behind a stale one.
    // Unlike ci-master it has no push carve-out: every PR event supersedes.
    expect(prWorkflow.concurrency).toMatchObject({
      'cancel-in-progress': true,
    })

    // The exact event sets are what keep master-only jobs out of the PR check
    // panel: ci-master triggers only on push(master) + workflow_dispatch and
    // never on pull_request; ci.yml is exactly pull_request-only. Assert the
    // full sets so losing the wrong event, or gaining an extra one, fails.
    if (!isRecord(workflow.on) || !isRecord(prWorkflow.on)) {
      throw new TypeError('both CI workflows must define on')
    }
    expect(Object.keys(workflow.on).sort()).toEqual(['push', 'workflow_dispatch'])
    // Each dispatch-only job is reachable only while its suite is a choice option.
    const dispatch = workflow.on.workflow_dispatch
    if (!isRecord(dispatch) || !isRecord(dispatch.inputs) || !isRecord(dispatch.inputs.suite)) {
      throw new TypeError('ci-master workflow_dispatch must define a suite input')
    }
    expect(dispatch.inputs.suite.options).toEqual([
      'larger-runner-benchmark',
      'consolidated-runner-benchmark',
      'self-hosted-linux-drill',
      'self-hosted-windows-drill',
      'hosted-macos-reference',
    ])
    expect(Object.keys(prWorkflow.on)).toEqual(['pull_request'])

    // Neither drill may carry a job-level group: it would not exempt the job
    // from run-scoped cancellation.
    for (const name of ['serial-linux-selfhosted', 'serial-windows']) {
      const job = workflow.jobs[name]
      if (!isRecord(job)) throw new TypeError(`${name} must be defined`)
      expect(job.concurrency).toBeUndefined()
    }
    // Both drills run only when dispatched from master: on push they waited for
    // runners that were not online. The ref condition prevents an accidental
    // dispatch from another branch; it is not a security barrier, because a
    // dispatch runs the chosen branch's workflow file.
    expect(workflowJob(workflow, 'serial-linux-selfhosted').if)
      .toBe("github.event_name == 'workflow_dispatch' && inputs.suite == 'self-hosted-linux-drill' && github.ref == 'refs/heads/master'")
    expect(workflowJob(workflow, 'serial-windows').if)
      .toBe("github.event_name == 'workflow_dispatch' && inputs.suite == 'self-hosted-windows-drill' && github.ref == 'refs/heads/master'")

    // What bounds the cost of exempting push: a master push may only carry the
    // cache seeder. Any job reachable on push would start accumulating
    // uncancelled runs, so the set is pinned here.
    const NOT_PUSH_REACHABLE = new Set([
      "github.event_name == 'workflow_dispatch' && inputs.suite == 'larger-runner-benchmark'",
      "github.event_name == 'workflow_dispatch' && inputs.suite == 'consolidated-runner-benchmark'",
      "github.event_name == 'workflow_dispatch' && inputs.suite == 'self-hosted-linux-drill' && github.ref == 'refs/heads/master'",
      "github.event_name == 'workflow_dispatch' && inputs.suite == 'self-hosted-windows-drill' && github.ref == 'refs/heads/master'",
      "github.event_name == 'workflow_dispatch' && inputs.suite == 'hosted-macos-reference'",
    ])
    const pushReachable = Object.entries(workflow.jobs)
      .filter(([, job]) => {
        if (!isRecord(job)) return false
        if (job.if === undefined) return true // unconditional: runs on every event
        if (job.if === false) return false // `if: false` parses as a boolean
        if (typeof job.if !== 'string') return true // unrecognized shape: surface it
        return !NOT_PUSH_REACHABLE.has(job.if.trim())
      })
      .map(([name]) => name)
      .sort()
    expect(pushReachable).toEqual(['wine-apt-cache'])

    // Why workflow_dispatch must keep cancelling: each benchmark fans out to a
    // dozen larger runners at once, in its suite's group on master. If it
    // stopped cancelling, a re-dispatch would queue behind the stale run
    // instead of replacing the stale measurement.
    for (const name of ['larger-runner-benchmark', 'consolidated-runner-benchmark']) {
      const job = workflow.jobs[name]
      if (!isRecord(job) || !isRecord(job.strategy)) {
        throw new TypeError(`${name} must define a matrix strategy`)
      }
      expect(job.strategy['max-parallel']).toBe(12)
      expect(job['timeout-minutes']).toBe(15)
    }
  })

  it('keeps supported LSP source under native Windows coverage', () => {
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8')

    expect(config).not.toContain('packages/lsp/lsp-stdio/src/connection.ts')
    expect(config).not.toContain('packages/lsp/lsp-stdio/src/index.ts')
    expect(config).not.toContain('packages/lsp/lsp-stdio/src/instance.ts')
  })

  it('requires one release-shaped Python runtime target on every pull request', () => {
    const workflow = loadWorkflow('.github/workflows/ci.yml')
    const pythonRuntime = workflowJob(workflow, 'python-runtime')
    const aggregate = workflowJob(workflow, 'all-checks-passed')
    if (!Array.isArray(aggregate.needs)) {
      throw new TypeError('CI aggregate must define required job dependencies')
    }

    expect(pythonRuntime).toMatchObject({
      if: "github.event_name == 'pull_request'",
      name: 'python runtime / release-shaped Linux x64',
      uses: './.github/workflows/build-exe-for-python-sdk.yml',
      with: {
        targets: 'node24-linux-x64',
        ci: true,
      },
    })
    expect(aggregate.needs).toContain('python-runtime')
  })

  it('keeps every Vitest project process-isolated on native Windows', () => {
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8')

    expect(config).not.toContain("pool: process.platform === 'win32' ? 'threads' : 'forks'")
    expect(config.match(/pool: 'forks'/g)).toHaveLength(2)
  })
})

describe('Real-API e2e workflow', () => {
  it('prepares bubblewrap from the pinned payload without a package transaction', () => {
    const workflow = loadWorkflow('.github/workflows/e2e.yml')
    const e2e = workflowJob(workflow, 'e2e')
    if (!Array.isArray(e2e.steps)) throw new TypeError('real-API e2e workflow must define steps')

    const steps = e2e.steps.filter(isRecord)
    expect(steps.find(step => step.name === 'Prepare bubblewrap (unrestrict userns)')).toMatchObject({
      run: 'bash scripts/prepare-ci-bubblewrap.sh',
    })
    expect(JSON.stringify(steps)).not.toContain('apt-get')
  })
})

describe('E2B e2e workflow', () => {
  it('is manual-only and fails loud before running the focused live suite', () => {
    const workflow = loadWorkflow('.github/workflows/e2b-e2e.yml')
    expect(workflow.on).toEqual({ workflow_dispatch: null })
    if (!isRecord(workflow.jobs) || !isRecord(workflow.jobs.e2b) || !Array.isArray(workflow.jobs.e2b.steps)) {
      throw new TypeError('E2B e2e workflow must define the e2b job steps')
    }

    const steps = workflow.jobs.e2b.steps.filter(isRecord)
    const preflight = steps.find(step => step.name === 'Preflight (require E2B API key)')
    const e2b = steps.find(step => step.name === 'E2B tests (live sandbox)')

    expect(preflight).toMatchObject({
      env: { E2B_API_KEY: '${{ secrets.E2B_API_KEY_EXTERNAL }}' },
    })
    expect(preflight?.run).toContain('E2B_API_KEY_EXTERNAL repository secret')
    expect(e2b).toMatchObject({
      env: {
        E2B_API_KEY: '${{ secrets.E2B_API_KEY_EXTERNAL }}',
        ARX_E2E_MAX_WORKERS: '1',
        ARX_EXAMPLE_MODE: 'lib',
      },
    })
    expect(e2b?.run).toContain('packages/e2b/e2b/tests/composition.e2e.ts')
  })
})

describe('Python release workflows', () => {
  it('keeps complete wheel validation separate from protected public publication', () => {
    const workflow = loadWorkflow('.github/workflows/python-release.yml')
    const dispatch = workflowEvent(workflow, 'workflow_dispatch')
    const pullRequest = workflowEvent(workflow, 'pull_request')
    const build = workflowJob(workflow, 'build')
    const pythonCompat = workflowJob(workflow, 'python-compat')
    const validate = workflowJob(workflow, 'validate')
    const publishRuntime = workflowJob(workflow, 'publish-runtime')
    const publishSdk = workflowJob(workflow, 'publish-sdk')
    if (!isRecord(dispatch.inputs)
      || !isRecord(dispatch.inputs.publish)
      || !Array.isArray(pythonCompat.steps)
      || !Array.isArray(validate.steps)
      || !Array.isArray(publishRuntime.steps)
      || !Array.isArray(publishSdk.steps)) {
      throw new TypeError('Python release workflow must define publish input and release steps')
    }

    expect(dispatch.inputs.publish).toMatchObject({ type: 'boolean', default: false })
    expect(pullRequest).toEqual({ types: ['labeled'] })
    expect(build).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' || github.event.label.name == 'python-release-dry-run'",
      uses: './.github/workflows/build-exe-for-python-sdk.yml',
      with: {
        targets: 'node24-linux-x64,node24-linux-arm64,node24-macos-arm64',
        release: true,
      },
    })
    expect(pythonCompat.strategy).toMatchObject({ matrix: { python: ['3.10', '3.14'] } })
    const pythonCompatSteps = JSON.stringify(pythonCompat.steps)
    expect(pythonCompatSteps).toContain('dist/arx_harness_sdk-$VERSION-py3-none-any.whl')
    expect(pythonCompatSteps).toContain('dist/arx_harness_runtime_bin-$VERSION-py3-none-manylinux_2_28_x86_64.whl')
    expect(pythonCompatSteps).not.toContain('--find-links')
    const validateSteps = JSON.stringify(validate.steps)
    const authorize = validate.steps.filter(isRecord).find(step => step.name === 'Authorize publication request')
    if (!isRecord(authorize) || typeof authorize.run !== 'string') {
      throw new TypeError('Python release validation must authorize publication requests')
    }
    expect(validateSteps).toContain('PUBLIC_PYPI_RELEASE_ENABLED')
    expect(authorize).toMatchObject({
      env: {
        PYPI_PUBLISHER_REPOSITORY: '${{ vars.PYPI_PUBLISHER_REPOSITORY }}',
        REPOSITORY: '${{ github.repository }}',
      },
    })
    expect(authorize.run).toContain('[ "$REPOSITORY" = "$PYPI_PUBLISHER_REPOSITORY" ]')
    expect(validateSteps).toContain('100000000')
    expect(publishRuntime).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' && inputs.publish",
      needs: 'validate',
      environment: 'pypi-runtime',
      permissions: { contents: 'read', 'id-token': 'write' },
    })
    expect(publishSdk).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' && inputs.publish",
      needs: ['validate', 'publish-runtime'],
      environment: 'pypi',
      permissions: { contents: 'read', 'id-token': 'write' },
    })
    const runtimeSteps = publishRuntime.steps.filter(isRecord)
    const sdkSteps = publishSdk.steps.filter(isRecord)
    const runtimePublish = runtimeSteps.find(step => step.name === 'Publish runtime wheels')
    const sdkPublish = sdkSteps.find(step => step.name === 'Publish SDK wheel')
    const runtimeHashes = runtimeSteps.find(step => step.name === 'Verify release artifact hashes')
    const sdkHashes = sdkSteps.find(step => step.name === 'Verify release artifact hashes')
    expect([...runtimeSteps, ...sdkSteps].some(
      step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'),
    )).toBe(false)
    expect([...runtimeSteps, ...sdkSteps].filter(
      step => step.uses === 'pypa/gh-action-pypi-publish@release/v1',
    )).toHaveLength(2)
    expect(runtimePublish).toMatchObject({
      with: { 'packages-dir': 'dist/runtime/', attestations: false },
    })
    expect(sdkPublish).toMatchObject({
      with: { 'packages-dir': 'dist/sdk/', attestations: false },
    })
    expect(runtimeHashes).toMatchObject({ run: 'cd dist && sha256sum -c SHA256SUMS' })
    expect(sdkHashes).toMatchObject({ run: 'cd dist && sha256sum -c SHA256SUMS' })
  })

  it('exposes the native wheel builder to the release caller with normalized versions', () => {
    const workflow = loadWorkflow('.github/workflows/build-exe-for-python-sdk.yml')
    const call = workflowEvent(workflow, 'workflow_call')
    const plan = workflowJob(workflow, 'plan')
    const build = workflowJob(workflow, 'build')
    if (!isRecord(call.inputs) || !Array.isArray(plan.steps) || !Array.isArray(build.steps)) {
      throw new TypeError('Python wheel builder must define workflow_call inputs and plan steps')
    }

    const buildSteps: unknown[] = build.steps
    const manylinuxAddon = buildSteps.find(step => isRecord(step) && step.name === 'Rebuild Linux node-pty against manylinux 2.28')
    const macosCheck = buildSteps.find(step => isRecord(step) && step.name === 'Check macOS deployment target')
    const manylinuxSmoke = buildSteps.find(step => isRecord(step) && step.name === 'Run wheel in a manylinux 2.28 container')
    expect(call.inputs).toHaveProperty('targets')
    expect(call.inputs).toMatchObject({
      ci: { type: 'boolean', default: false },
      release: { type: 'boolean', default: false },
    })
    expect(workflow.concurrency).toMatchObject({
      group: 'build-single-exe-${{ github.workflow }}-${{ github.ref }}',
    })
    expect(plan.if).toContain('inputs.ci')
    expect(plan.if).toContain('inputs.release')
    expect(JSON.stringify(plan.steps)).toContain('pep440_version')
    const workflowJson = JSON.stringify(workflow)
    expect(workflowJson).toContain('macosx_14_0_arm64')
    expect(workflowJson).toContain('dist-python/$SDK_WHEEL')
    expect(workflowJson).toContain('dist-python/$RUNTIME_WHEEL')
    expect(workflowJson).toContain('/work/dist-python/$SDK_WHEEL')
    expect(workflowJson).toContain('/work/dist-python/$RUNTIME_WHEEL')
    expect(workflowJson).not.toContain('--find-links dist-python')
    expect(workflowJson).not.toContain('--find-links /work/dist-python')
    expect(manylinuxAddon).toMatchObject({ if: "runner.os == 'Linux'" })
    expect(JSON.stringify(manylinuxAddon)).toContain('manylinux_2_28_x86_64')
    expect(JSON.stringify(manylinuxAddon)).toContain('manylinux_2_28_aarch64')
    expect(JSON.stringify(manylinuxAddon)).toContain('npm_config_build_from_source=true pnpm run install')
    expect(JSON.stringify(manylinuxAddon)).toContain('$HOME/setup-pnpm:$HOME/setup-pnpm:ro')
    expect(JSON.stringify(manylinuxAddon)).toContain('node-pty-glibc-versions.txt')
    expect(JSON.stringify(manylinuxAddon)).toContain('le 2.28')
    expect(macosCheck).toMatchObject({ if: "runner.os == 'macOS'" })
    expect(JSON.stringify(macosCheck)).toContain('scripts/check-macos-deployment-target.py')
    expect(JSON.stringify(macosCheck)).toContain('$EXE-spawn-helper')
    expect(manylinuxSmoke).toMatchObject({ if: "runner.os == 'Linux'" })
    expect(JSON.stringify(manylinuxSmoke)).toContain('-e ARX_TELEMETRY_DISABLED')
  })

  it('uses the shared macOS deployment-target check in GitLab', () => {
    const workflow = loadWorkflow('.gitlab-ci.yml')
    const runtimeWheel = workflow['.runtime-wheel']
    if (!isRecord(runtimeWheel) || !Array.isArray(runtimeWheel.script)) {
      throw new TypeError('GitLab CI must define the runtime wheel script')
    }
    const runtimeScript: unknown[] = runtimeWheel.script
    const macosCheck = runtimeScript.find(
      step => typeof step === 'string' && step.includes('PLATFORM" = macos-arm64'),
    )
    if (typeof macosCheck !== 'string') {
      throw new TypeError('GitLab CI must check the macOS deployment target')
    }

    expect(macosCheck).toContain('scripts/check-macos-deployment-target.py')
    expect(macosCheck).toContain('"$EXE" "$EXE-spawn-helper"')
  })
})

describe('Issue lifecycle workflow', () => {
  it('runs the lifecycle job on every PR/review event but gates token and board steps', () => {
    const lifecycle = loadWorkflow('.github/workflows/issue-lifecycle.yml')
    const policy = loadWorkflow('.github/workflows/issue-policy.yml')
    const lifecycleJob = workflowJob(lifecycle, 'lifecycle')
    if (!Array.isArray(lifecycleJob.steps)) throw new TypeError('Issue lifecycle job must define steps')

    // The job has no job-level `if`, so it is listed on every pull_request /
    // pull_request_review event and reports success instead of a gray skip. The
    // write-capable steps are gated at step level so approved/commented reviews
    // never mint a Project/Issue App token nor touch the board.
    expect(lifecycle.on).toHaveProperty('pull_request')
    expect(lifecycle.on).toHaveProperty('pull_request_review')
    expect(lifecycleJob.if).toBeUndefined()
    // Keep the subscription-type gates: issue-lifecycle does not re-subscribe
    // ready_for_review (issue-policy owns that) and only reacts to submitted
    // review events.
    const lifecyclePullRequest = workflowEvent(lifecycle, 'pull_request')
    const lifecycleReview = workflowEvent(lifecycle, 'pull_request_review')
    expect(lifecyclePullRequest.types).not.toContain('ready_for_review')
    expect(lifecyclePullRequest.types).toContain('review_requested')
    expect(lifecycleReview.types).toEqual(['submitted'])
    // A deployment without the issue app leaves ARX_ISSUE_APP_CLIENT_ID unset,
    // and the job then reports success with nothing to do instead of failing
    // on a token it cannot mint.
    const gated = "${{ vars.ARX_ISSUE_APP_CLIENT_ID != '' && (github.event_name != 'pull_request_review' || github.event.review.state == 'changes_requested') }}"
    const steps = lifecycleJob.steps.filter(isRecord)
    const tokenStep = steps.find(s => s.name === 'Create project token')
    const handleStep = steps.find(s => s.name === 'Handle repository event')
    expect(tokenStep).toMatchObject({ if: gated })
    expect(handleStep).toMatchObject({ if: gated })

    // issue-policy owns PR validation; it is read-only and a real gate.
    const policyPullRequest = workflowEvent(policy, 'pull_request')
    expect(policyPullRequest.types).toContain('ready_for_review')
  })
})

describe('npm release workflows', () => {
  it('keeps publication dispatch-only and pack in the PR workflow', () => {
    // pack stays in the PR/master release workflows so a PR proves the set packs.
    for (const [file, jobs] of Object.entries({ 'release.yml': ['pack', 'windows-install'], 'release-vendor.yml': ['pack'] })) {
      const workflow = loadWorkflow(`.github/workflows/${file}`)
      if (!isRecord(workflow.jobs)) throw new TypeError(`${file} must define jobs`)
      expect(Object.keys(workflow.jobs).sort()).toEqual(jobs)
    }

    // publication is workflow_dispatch-only (never a PR check) and keeps the
    // npm-publish environment plus the shared dist-tag group.
    for (const file of ['release-publish.yml', 'release-vendor-publish.yml']) {
      const workflow = loadWorkflow(`.github/workflows/${file}`)
      if (!isRecord(workflow.on) || !isRecord(workflow.jobs)) throw new TypeError(`${file} must define on and jobs`)
      expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
      const publish = workflow.jobs.publish
      if (!isRecord(publish)) throw new TypeError(`${file} must define a publish job`)
      expect(publish.environment).toBe('npm-publish')
      expect(publish.concurrency).toMatchObject({ group: 'Release-publish' })
    }
  })
})

describe('Documentation site publication', () => {
  it('keeps Pages deployment dispatch-only from a arx-v* tag', () => {
    const workflow = loadWorkflow('.github/workflows/docs-pages.yml')
    const build = workflowJob(workflow, 'build')
    const deploy = workflowJob(workflow, 'deploy')
    if (!isRecord(workflow.on) || !isRecord(workflow.env) || !Array.isArray(build.steps)) {
      throw new TypeError('Documentation deployment must define on, env, and build steps')
    }

    // The site presents a released snapshot: a merge must never publish it, and
    // publication must never appear as a PR check.
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])

    // RELEASE_PUBLISH makes release:verify reject every ref that is not a arx-v*
    // tag naming this tree's version, so the site and the npm sequence share one
    // definition of a released version.
    const steps = build.steps.filter(isRecord)
    const verify = steps.find(step => step.name === 'Verify release version')
    const checkout = steps.find(
      step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'),
    )
    expect(verify).toMatchObject({
      env: { RELEASE_PUBLISH: 'true' },
      run: 'pnpm run release:verify --family arx',
    })
    // Complete history: the release scripts read tags.
    expect(checkout).toMatchObject({ with: { 'fetch-depth': 0 } })

    // Projected source links stay on the public repository's master. That
    // repository advances only to each release commit, so its master never
    // carries unreleased work, while it retains only the most recent tags:
    // following the dispatched tag would leave every source link on a deploy
    // from an older tag unresolvable.
    expect(workflow.env.DOCS_REPOSITORY_REF).toBe('master')

    // The environment owns the deployment tag policy and the required reviewers.
    expect(deploy.environment).toMatchObject({ name: 'github-pages' })
  })
})

describe('Git hooks', () => {
  it('leaves frozen Agent Note sidecars to the archive verifier', () => {
    const lefthook = loadWorkflow('lefthook.yml')

    for (const hookName of ['pre-commit', 'pre-merge-commit']) {
      const hook = lefthook[hookName]
      if (!isRecord(hook) || !Array.isArray(hook.jobs)) {
        throw new TypeError(`lefthook must define ${hookName} jobs`)
      }
      const pairing: unknown = hook.jobs.find(
        (job: unknown) => isRecord(job) && job.name === 'translation pairing (staged records)',
      )

      expect(pairing).toMatchObject({ exclude: ['.agents/notes/archived/**'] })
    }
  })
})

describe('Workflow apt index refresh', () => {
  it('refreshes apt indexes only through the Ubuntu archive script', () => {
    const refreshes: string[] = []
    const violations: string[] = []
    for (const file of readdirSync(resolve(root, '.github/workflows')).filter(name => name.endsWith('.yml')).sort()) {
      const workflow = loadWorkflow(`.github/workflows/${file}`)
      if (!isRecord(workflow.jobs)) continue
      const filters = pathFilters(workflow)
      for (const [jobName, job] of Object.entries(workflow.jobs)) {
        if (!isRecord(job)) continue
        const jobViolations = aptRefreshViolations(job, filters)
        violations.push(...jobViolations.map(violation => `${file} ${jobName}: ${violation}`))
        if (JSON.stringify(job).includes(aptUpdateScript)) refreshes.push(`${file} ${jobName}`)
      }
    }

    expect(violations).toEqual([])
    expect(refreshes).toEqual([
      'ci-master.yml wine-apt-cache',
      'ci.yml windows',
      'landlock-run-release.yml build-prebuilds',
      'landlock-run.yml native',
      'sandbox.yml sandbox-e2e',
    ])
  })

  it('rejects a direct refresh in any apt spelling and ignores the command inside a string', () => {
    for (const run of [
      'sudo apt-get update -q', 'sudo apt-get -qq update', 'apt -y update', 'apt-get -o Acquire::Retries=3 update',
      'true && apt update', 'sudo -E apt-get update', 'DEBIAN_FRONTEND=noninteractive apt-get update',
      'if apt-get update; then :; fi', 'timeout 60 apt-get update', '/usr/bin/apt-get update',
      "# Don't touch the cache\napt-get update\n# it's ok", 'x="$(apt-get update)"', "sudo sh -c 'apt-get update && apt-get install -y wine'",
      'echo "$(apt-get update)"', 'echo "done: $(true; apt update)"', 'printf "%s" `apt-get update`', 'x=`apt update`', 'log-echo apt-get update',
    ]) {
      expect(aptRefreshViolations({ steps: [{ run }] }, []), run)
        .toEqual(['runs apt-get update outside scripts/apt-update-ubuntu-archive.sh'])
    }
    expect(aptRefreshViolations({ steps: [{ run: 'echo "apt-get update"' }] }, [])).toEqual([])
    expect(aptRefreshViolations({ steps: [{ run: "echo 'run apt update first'" }] }, [])).toEqual([])
  })

  it('accepts only a default checkout that contains the script', () => {
    const notCheckedOut = ['runs scripts/apt-update-ubuntu-archive.sh before a checkout that contains it']
    const afterCheckout = (checkoutWith?: Record<string, unknown>) => aptRefreshViolations({
      steps: [{ uses: 'actions/checkout@v6', ...(checkoutWith === undefined ? {} : { with: checkoutWith }) }, { run: aptUpdateCommand }],
    }, [])

    expect(aptRefreshViolations({ steps: [{ run: aptUpdateCommand }] }, [])).toEqual(notCheckedOut)
    expect(afterCheckout()).toEqual([])
    expect(afterCheckout({ 'sparse-checkout': 'scripts/other.sh', 'sparse-checkout-cone-mode': false })).toEqual(notCheckedOut)
    expect(afterCheckout({ 'sparse-checkout': aptUpdateScript })).toEqual(notCheckedOut)
    expect(afterCheckout({ 'sparse-checkout': aptUpdateScript, 'sparse-checkout-cone-mode': false })).toEqual([])
    expect(afterCheckout({ 'sparse-checkout': 'scripts/' })).toEqual([])
    expect(afterCheckout({ 'sparse-checkout': 'native\nscripts' })).toEqual([])
    expect(afterCheckout({ 'sparse-checkout': 'scripts/release' })).toEqual([])
    expect(afterCheckout({ 'sparse-checkout': `scripts/\n!${aptUpdateScript}`, 'sparse-checkout-cone-mode': false })).toEqual(notCheckedOut)
    expect(afterCheckout({ path: 'arx' })).toEqual(notCheckedOut)
    expect(afterCheckout({ repository: 'centurionarx/other' })).toEqual(notCheckedOut)
    expect(afterCheckout({ repository: '${{ github.repository }}', path: '.' })).toEqual([])
    expect(aptRefreshViolations({
      steps: [{ uses: 'actions/checkout@v6' }, { uses: 'actions/checkout@v6', with: { repository: 'centurionarx/other', path: '${{ github.workspace }}' } }, { run: aptUpdateCommand }],
    }, [])).toEqual(notCheckedOut)
    // Every spelling of the workspace root is the workspace root.
    for (const path of ['${{github.workspace}}', '${{ github.workspace }}/', './/', '${{github.workspace}}/.']) {
      expect(afterCheckout({ path }), path).toEqual([])
      expect(afterCheckout({ path, repository: 'centurionarx/other' }), path).toEqual(notCheckedOut)
    }
    expect(afterCheckout({ path: '${{ github.workspace }}/arx' })).toEqual(notCheckedOut)
    expect(afterCheckout({ repository: '${{github.repository}}' })).toEqual([])
    // A later checkout into the workspace root replaces the one that held the script.
    expect(aptRefreshViolations({
      steps: [
        { uses: 'actions/checkout@v6' },
        { uses: 'actions/checkout@v6', with: { repository: 'centurionarx/other' } },
        { run: aptUpdateCommand },
      ],
    }, [])).toEqual(notCheckedOut)
    expect(aptRefreshViolations({
      steps: [{ uses: 'actions/checkout@v6' }, { uses: 'actions/checkout@v6', with: { repository: 'centurionarx/other', path: 'other' } }, { run: aptUpdateCommand }],
    }, [])).toEqual([])
  })

  it('requires every path filter to select the script', () => {
    const job = { steps: [{ uses: 'actions/checkout@v6' }, { run: aptUpdateCommand }] }

    expect(aptRefreshViolations(job, [{ event: 'pull_request', paths: ['native/**'] }]))
      .toEqual(['pull_request paths omit scripts/apt-update-ubuntu-archive.sh'])
    expect(aptRefreshViolations(job, [{ event: 'push', paths: ['native/**'] }]))
      .toEqual(['push paths omit scripts/apt-update-ubuntu-archive.sh'])
    expect(aptRefreshViolations(job, [{ event: 'push', paths: ['scripts/**', '!scripts/apt-*.sh'] }]))
      .toEqual(['push paths omit scripts/apt-update-ubuntu-archive.sh'])
    expect(aptRefreshViolations(job, [{ event: 'pull_request', pathsIgnore: ['scripts/*.sh'] }]))
      .toEqual(['pull_request paths-ignore excludes scripts/apt-update-ubuntu-archive.sh'])
    expect(pathFilters({ on: {
      push: { paths: ['a/**'] }, pull_request: { 'paths-ignore': ['b/**'] }, pull_request_target: { paths: ['c/**'] },
      schedule: [{ cron: '0 0 * * *' }],
    } })).toEqual([
      { event: 'push', paths: ['a/**'] },
      { event: 'pull_request', pathsIgnore: ['b/**'] },
      { event: 'pull_request_target', paths: ['c/**'] },
    ])
    expect(aptRefreshViolations(job, [
      { event: 'pull_request', paths: [aptUpdateScript] },
      { event: 'push', paths: ['scripts/**'] },
      { event: 'push', pathsIgnore: ['docs/**'] },
    ])).toEqual([])
  })
})

/** The events GitHub accepts a path filter on. */
const PATH_FILTER_EVENTS = ['push', 'pull_request', 'pull_request_target'] as const

/** One event's path filter of a workflow. */
interface PathFilter {
  event: (typeof PATH_FILTER_EVENTS)[number]
  paths?: string[]
  pathsIgnore?: string[]
}

/**
 * Reads the `paths` and `paths-ignore` filters of a workflow's events.
 * @param workflow The parsed workflow.
 * @returns One entry per event that declares a path filter.
 */
function pathFilters(workflow: Record<string, unknown>): PathFilter[] {
  const filters: PathFilter[] = []
  for (const event of PATH_FILTER_EVENTS) {
    const trigger = isRecord(workflow.on) ? workflow.on[event] : undefined
    if (!isRecord(trigger)) continue
    const paths = Array.isArray(trigger.paths) ? trigger.paths.map(String) : undefined
    const pathsIgnore = Array.isArray(trigger['paths-ignore']) ? trigger['paths-ignore'].map(String) : undefined
    if (paths !== undefined || pathsIgnore !== undefined) {
      filters.push({ event, ...(paths === undefined ? {} : { paths }), ...(pathsIgnore === undefined ? {} : { pathsIgnore }) })
    }
  }
  return filters
}

/**
 * Applies a GitHub path filter's patterns to one file: patterns apply in order, a later
 * pattern overrides an earlier one, and a leading `!` turns a match into an exclusion.
 * @param patterns The filter's glob patterns.
 * @param file The repository-relative file path.
 * @returns Whether the last pattern that matches the file includes it.
 */
function pathFilterMatches(patterns: string[], file: string): boolean {
  let matched = false
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!')
    if (matchesGlob(file, negated ? pattern.slice(1) : pattern)) matched = !negated
  }
  return matched
}

/**
 * Tells what one `actions/checkout` step leaves at the script's workspace path. A step with a
 * `path` other than the workspace root leaves the root as it was. A step into the root replaces
 * it, and holds the script only when it checks out the workflow's own repository and its sparse
 * checkout, when present, selects the script. In cone mode every entry is a directory; a listed
 * directory that contains the script, or one of its subdirectories, brings the script. With cone
 * mode off, the last entry that names the script or a directory above it decides, and a leading
 * `!` excludes.
 * @param checkoutWith The step's `with` inputs.
 * @returns Whether the script exists after the step, or undefined when the step does not write the workspace root.
 */
function checkoutContainsScript(checkoutWith: Record<string, unknown>): boolean | undefined {
  const path = checkoutWith.path ?? '.'
  if (typeof path !== 'string') return undefined
  if (!['.', './'].includes(posix.normalize(path.replace(/\$\{\{\s*github\.workspace\s*\}\}/, '.')))) return undefined
  const repository = checkoutWith.repository
  if (repository !== undefined && !(typeof repository === 'string' && /^\$\{\{\s*github\.repository\s*\}\}$/.test(repository))) return false
  const sparse = checkoutWith['sparse-checkout']
  if (sparse === undefined) return true
  if (typeof sparse !== 'string') return false
  const entries = sparse.split('\n').map(entry => entry.trim().replace(/\/+$/, '')).filter(entry => entry !== '')
  if (checkoutWith['sparse-checkout-cone-mode'] !== false) {
    // Cone mode takes directories only; `git sparse-checkout set` refuses a file entry.
    return entries.some(entry => entry !== aptUpdateScript
      && (aptUpdateScript.startsWith(`${entry}/`) || entry.startsWith(`${dirname(aptUpdateScript)}/`)))
  }
  let included = false
  for (const entry of entries) {
    const negated = entry.startsWith('!')
    const pattern = negated ? entry.slice(1) : entry
    if (pattern === aptUpdateScript || aptUpdateScript.startsWith(`${pattern}/`)) included = !negated
  }
  return included
}

/**
 * Lists the ways one workflow job breaks the apt index refresh rule: every refresh runs
 * scripts/apt-update-ubuntu-archive.sh after a checkout that contains it, and every path
 * filter selects the script so a change to it runs the job.
 * @param job The parsed job.
 * @param filters The workflow's path filters.
 * @returns One message per broken requirement; empty when the job complies.
 */
function aptRefreshViolations(job: Record<string, unknown>, filters: PathFilter[]): string[] {
  const violations: string[] = []
  let checkedOut = false
  let runsScript = false
  for (const step of Array.isArray(job.steps) ? job.steps.filter(isRecord) : []) {
    if (typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')) {
      checkedOut = checkoutContainsScript(isRecord(step.with) ? step.with : {}) ?? checkedOut
    }
    if (typeof step.run !== 'string') continue
    // The text an echo or printf prints is not a command; a command substitution in that text
    // is one, and so is a command inside other quotes, such as `sh -c '...'`.
    const commands = step.run.replace(/(?<![\w./-])(?:echo|printf)\b[^\n;&|]*/g,
      text => `echo ${(text.match(/\$\([^)]*|`[^`]*/g) ?? []).join(' ')}`)
    if (/(?:^|[\s;&|(/'"`])apt(?:-get)?(?:\s+(?:-o\s+\S+|-\S+))*\s+update\b/m.test(commands)) {
      violations.push(`runs apt-get update outside ${aptUpdateScript}`)
    }
    if (step.run.includes(aptUpdateCommand)) {
      runsScript = true
      if (!checkedOut) violations.push(`runs ${aptUpdateScript} before a checkout that contains it`)
    }
  }
  if (!runsScript) return violations
  for (const filter of filters) {
    if (filter.paths !== undefined && !pathFilterMatches(filter.paths, aptUpdateScript)) {
      violations.push(`${filter.event} paths omit ${aptUpdateScript}`)
    }
    if (filter.pathsIgnore !== undefined && pathFilterMatches(filter.pathsIgnore, aptUpdateScript)) {
      violations.push(`${filter.event} paths-ignore excludes ${aptUpdateScript}`)
    }
  }
  return violations
}

function loadWorkflow(path: string): Record<string, unknown> {
  const workflow: unknown = yaml.load(readFileSync(resolve(root, path), 'utf8'))
  if (!isRecord(workflow)) throw new TypeError(`${path} must define a workflow`)
  return workflow
}

function workflowEvent(workflow: Record<string, unknown>, event: string): Record<string, unknown> {
  if (!isRecord(workflow.on) || !isRecord(workflow.on[event])) {
    throw new TypeError(`workflow must define the ${event} event`)
  }
  return workflow.on[event]
}

function workflowJob(workflow: Record<string, unknown>, job: string): Record<string, unknown> {
  if (!isRecord(workflow.jobs) || !isRecord(workflow.jobs[job])) {
    throw new TypeError(`workflow must define the ${job} job`)
  }
  return workflow.jobs[job]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
