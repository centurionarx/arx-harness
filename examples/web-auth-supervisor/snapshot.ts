/** Print the scenario receipt of `pnpm run test:auth:supervisor:snapshot`. */
import { supervisorScenario } from './scenario.ts'
process.stdout.write(await supervisorScenario())
