/**
 * Operating-system fixture for the writer-lock tests: takes the lock for the
 * file named by argv[2], prints `held`, and keeps it until the process is
 * killed, which leaves the lock behind exactly as a crashed writer does.
 */
import { withFileLock } from '../../src/index.ts'

const target = process.argv[2]
if (target === undefined) throw new Error('lock-holder: missing target path')
await withFileLock(target, async () => {
  process.stdout.write('held\n')
  // The interval keeps the event loop alive until the test kills the process.
  await new Promise(() => { setInterval(() => {}, 1 << 30) })
})
