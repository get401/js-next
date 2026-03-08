/**
 * @get401/next — get401 authentication for Next.js.
 *
 * @example
 * ```ts
 * // lib/auth.ts
 * import { Get401Auth } from '@get401/next'
 * export const auth = new Get401Auth({ appId: 'my-app', origin: 'https://myapp.com' })
 * ```
 */

export { Get401Auth } from './auth.js'
export type { MiddlewareConfig, TokenClaims } from './auth.js'

// Re-export core helpers so consumers don't need a separate import
export {
  Get401Error,
  InsufficientPermissionsError,
  InvalidAlgorithmError,
  InvalidTokenError,
  PublicKeyFetchError,
  TokenExpiredError,
  getScopes,
  hasAllRoles,
  hasAnyRole,
  hasRole,
  hasScope,
  isAuthenticatedUser,
} from '@get401/node'
