import { Elysia } from 'elysia'
import type { RequestContext } from '../types'

/**
 * A controller's Elysia instance, typed with what `authService` (app.ts) gives every route:
 * `user`, `person`, `presented` and `security`.
 *
 * A controller is a standalone instance that `createApp` mounts inside `.group('/api', ...)`, under
 * the app's scoped `derive`: the values are there at runtime, but the controller's own type cannot
 * see them. A real `.use(authService(...))` here is not the way: the plugin needs the app's own
 * `security`, and live state reaches the routes through that `derive` on purpose (`authService`).
 *
 * ⚠ Types only. The instance is exactly `new Elysia({ prefix })`: no hook, derive, decorate or state
 * of its own.
 */
export function controller<const Prefix extends string = ''>(prefix?: Prefix) {
  return new Elysia<Prefix, { decorator: {}; store: {}; derive: RequestContext; resolve: {} }>(
    prefix === undefined ? {} : { prefix },
  )
}
