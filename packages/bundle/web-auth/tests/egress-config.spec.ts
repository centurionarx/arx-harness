/** The checks of the site list that need no Squid: rule order, the name comparison, the lists of internal ranges and the drop-in. */
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

const read = (name: string) => readFile(new URL('../systemd/' + name, import.meta.url), 'utf8')

describe('egress proxy configuration', () => {
  it('splices only a listed name that equals the CONNECT host, and checks the list first', async () => {
    const lines = (await read('squid.conf')).split('\n')
    expect(lines.filter(line => line.startsWith('ssl_bump '))).toEqual(
      ['ssl_bump peek step1', 'ssl_bump splice hello_listed hello_matches', 'ssl_bump terminate all'])
    expect(lines.filter(line => line.startsWith('http_access '))).toEqual(['http_access deny !CONNECT', 'http_access deny !https_port',
      'http_access deny !listed', 'http_access deny internal', 'http_access allow all'])
    expect(lines.filter(line => line.startsWith('http_port '))).toEqual([expect.stringMatching(/^http_port 127\.0\.0\.1:3128 /)])
  })

  it.skipIf(process.platform === 'win32')('accepts a name only when it is present and equals the host', async () => {
    const [, command] = /external_acl_type hello_name .* \/bin\/sh -c "(.*)"$/m.exec(await read('squid.conf'))!
    const input = ['a.example a.example', '- a.example', 'b.example a.example', 'a.example', '', '- -', 'a.example a.example extra']
    const { stdout } = spawnSync('/bin/sh', ['-c', command!.replaceAll('\\"', '"')], { input: input.join('\n') + '\n', encoding: 'utf8' })
    expect(stdout.trim().split('\n')).toEqual(['OK', 'ERR', 'ERR', 'ERR', 'ERR', 'ERR', 'OK'])
  })

  it('blocks the same internal ranges in the proxy and in the kernel, except loopback', async () => {
    const ranges = (text: string, prefix: string) => text.split('\n').filter(line => line.startsWith(prefix))
      .flatMap(line => line.slice(prefix.length).trim().split(' ')).sort()
    const loopback = ['127.0.0.0/8', '::/128', '::1/128']
    expect(ranges(await read('arx-squid.service'), 'IPAddressDeny='))
      .toEqual(ranges(await read('squid.conf'), 'acl internal dst').filter(range => !loopback.includes(range)))
  })

  it('mounts the internet socket only through the drop-in', async () => {
    expect(await read('arx-worker@.service')).not.toContain('egress')
    expect(await read('arx-worker@.service.d/internet.conf')).toContain('BindPaths=/run/arx-egress/%i.sock:/run/arx-egress.sock')
  })
})
