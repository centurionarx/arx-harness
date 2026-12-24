/** Generate model-visible Host/Client Service and Event inspect catalogs. */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { projectCordisCatalog } from '@arx-ai/arx-typert-generator'
import type { CordisCatalogModel, ServiceMethodEntry } from '@arx-ai/arx-typert-generator'
import { CORDIS_CATALOG_POLICY } from './gen-cordis-catalog.ts'

const root = resolve(import.meta.dirname, '..')
const CLIENT_OUT = 'packages/extensions/cordis-client-runner/src/client/api-catalog.ts'

const CLIENT_SERVICES: Readonly<Record<string, readonly string[]>> = {
  layout: ['toggleSidebar', 'openDetails', 'closeDetails'],
  locale: ['getLocale', 'getSnapshot', 'subscribe', 'setLocale', 'register', 'bind'],
  sessions: ['open', 'openSubagent', 'setSubagentCatalogOpen', 'refreshSubagents', 'search', 'fork', 'scope', 'binding'],
  slots: ['register', 'inject'],
  theme: ['getTheme', 'setTheme', 'register', 'overrideTokens'],
  workspaces: [
    'connectWorkspace', 'startSession', 'create', 'pickDirectory', 'listDirectory', 'createDirectory',
    'openPath', 'rename', 'delete', 'insertSessionBefore', 'archiveSession',
  ],
}

const CLIENT_EVENTS = new Set([
  'connection/reset',
  'locale/change',
  'slots/changed',
  'theme/change',
])

function methodName(method: ServiceMethodEntry): string | undefined {
  return /^(?:declare\s+)?(?:readonly\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)/.exec(method.signature)?.[1]
}

/** Reject a listed name that no declaration has, which the catalog would otherwise omit without a report. */
function requireListed(kind: string, listed: Iterable<string>, declared: ReadonlySet<string | undefined>): void {
  const missing = [...listed].filter(name => !declared.has(name))
  if (missing.length > 0) throw new Error(`gen-cordis-inspect-catalog: no client ${kind} named ${missing.join(', ')}`)
}

function clientModel(model: CordisCatalogModel): CordisCatalogModel {
  requireListed('service', Object.keys(CLIENT_SERVICES), new Set(model.services.map(service => service.key)))
  requireListed('event', CLIENT_EVENTS, new Set(model.events.map(event => event.name)))
  return {
    services: model.services.flatMap((service) => {
      const allowed = CLIENT_SERVICES[service.key]
      if (allowed === undefined) return []
      requireListed(`${service.key} method`, allowed, new Set(service.methods.map(methodName)))
      const names = new Set(allowed)
      return [{ ...service, methods: service.methods.filter(method => names.has(methodName(method) ?? '')) }]
    }),
    events: model.events.filter(event => CLIENT_EVENTS.has(event.name)),
  }
}

function main(): void {
  const { projector, model } = projectCordisCatalog(root, CORDIS_CATALOG_POLICY, 'client')
  const destination = resolve(root, CLIENT_OUT)
  const source = projector.renderRuntimeApi(clientModel(model))
    .replaceAll('@arx-ai/arx-tool-cordis/api-catalog', '@arx-ai/arx-cordis-client-runner/client/api-catalog')
    .replaceAll('gen-cordis-api', 'gen-cordis-inspect-catalog')
    .replaceAll('verify-cordis-api', 'verify-cordis-inspect-catalog')
  if (process.argv.includes('--check')) {
    if (readFileSync(destination, 'utf8') === source) {
      console.log(`gen-cordis-inspect-catalog: ${CLIENT_OUT} is up to date.`)
      return
    }
    console.error(`gen-cordis-inspect-catalog: stale — ${CLIENT_OUT}. Run \`pnpm run gen-cordis-inspect-catalog\` and commit the result.`)
    process.exitCode = 1
    return
  }
  mkdirSync(dirname(destination), { recursive: true })
  writeFileSync(destination, source)
  console.log(`gen-cordis-inspect-catalog: wrote ${CLIENT_OUT}`)
}

main()
