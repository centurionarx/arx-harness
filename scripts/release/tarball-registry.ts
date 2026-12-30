/**
 * A read-only npm registry on the loopback interface that serves packed
 * tarballs, so an install resolves them by name and version the way a user's
 * install resolves the published packages.
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { packedManifest } from './tarball.ts'

/** A running {@link serveTarballs} registry. */
export interface TarballRegistry {
  /** Registry URL, for an `@arx-ai:registry` npm setting. */
  readonly url: string
  /** Version served for each package name. */
  readonly versions: ReadonlyMap<string, string>
  /** Stop serving and drop open connections. */
  close(): void
}

/**
 * Serve one version of each packed package. A name outside the tarballs answers 404.
 * @param tarballs - absolute tarball paths, one per package name.
 * @returns The running registry; the caller closes it.
 */
export async function serveTarballs(tarballs: readonly string[]): Promise<TarballRegistry> {
  const packages = new Map(tarballs.map((tarball) => {
    const manifest = packedManifest(tarball)
    return [manifest.name, { tarball, manifest }]
  }))
  const server = createServer((request, response) => {
    const path = decodeURIComponent((request.url ?? '').slice(1))
    const download = path.endsWith('.tgz')
    const entry = packages.get(download ? path.slice(0, -'.tgz'.length) : path)
    if (entry === undefined) {
      response.writeHead(404, { 'content-type': 'application/json' }).end('{}')
      return
    }
    const bytes = readFileSync(entry.tarball)
    if (download) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes)
      return
    }
    const { name, version } = entry.manifest
    // `time` precedes every `--before` cutoff: npm filters versions by it.
    const published = new Date(0).toISOString()
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      name,
      'dist-tags': { latest: version },
      time: { created: published, modified: published, [version]: published },
      versions: {
        [version]: {
          ...entry.manifest,
          dist: {
            tarball: `http://${request.headers.host ?? ''}/${name}.tgz`,
            integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
          },
        },
      },
    }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${String(port)}/`,
    versions: new Map([...packages].map(([name, { manifest }]) => [name, manifest.version])),
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}
