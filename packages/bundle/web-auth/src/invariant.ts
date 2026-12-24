/**
 * Package-owned invariant companion for `@arx-ai/arx-web-auth`.
 * @module @arx-ai/arx-web-auth/invariant
 */

import type { Context } from '@arx-ai/cordis'
import type { InvariantInstaller } from '@arx-ai/arx-invariants'

const PACKAGE_NAME = '@arx-ai/arx-web-auth'

/** Cordis companion plugin name. */
export const name = 'web-auth-invariant'
/** Service required before the companion can register. */
export const inject = ['invariants']

/**
 * No runtime invariant: the package mounts no plugin of its own. Its worker program is the host of the tree, and
 * its one mutable relation, that a process accepts a single assignment, is held outside the tree and is tested
 * through the serving socket.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
