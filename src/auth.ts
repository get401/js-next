import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'

import {
  Get401Client,
  TokenVerifier,
  hasAllRoles,
  hasAnyRole,
  hasScope,
} from '@get401/node'
import type { Get401ClientOptions, TokenClaims } from '@get401/node'
import {
  InvalidAlgorithmError,
  InvalidTokenError,
  PublicKeyFetchError,
  TokenExpiredError,
} from '@get401/node'

export type { TokenClaims }

export interface MiddlewareConfig {
  /**
   * Path prefixes that require authentication.
   * Both page and API paths are supported.
   * @example ['/dashboard', '/api/private']
   */
  protectedPaths?: string[]
  /**
   * Where to redirect unauthenticated users on protected *page* paths.
   * Defaults to `'/login'`. A `returnTo` query param is automatically appended.
   */
  loginUrl?: string
  /**
   * How to respond to unauthenticated requests on `/api/` paths.
   * Always returns `401 JSON` regardless of this setting.
   * Defaults to `'redirect'` for page paths.
   */
  onUnauthorized?: 'redirect' | 'json'
}

type AuthenticatedHandler = (
  request: NextRequest,
  claims: TokenClaims,
) => Promise<Response>

/**
 * Reads the `aact` cookie from a standard `Headers` / `Request` object.
 */
function extractToken(headers: Headers): string | null {
  const cookieHeader = headers.get('cookie') ?? ''
  for (const part of cookieHeader.split(';')) {
    const [rawKey, ...rest] = part.split('=')
    if (rawKey?.trim() === 'aact') {
      return rest.join('=').trim() || null
    }
  }
  return null
}

/**
 * get401 authentication helper for Next.js.
 *
 * Create a single instance (e.g. in `lib/auth.ts`) and share it across
 * route handlers, middleware, and server components.
 *
 * @example
 * ```ts
 * // lib/auth.ts
 * import { Get401Auth } from '@get401/nextjs'
 * export const auth = new Get401Auth({ appId: 'my-app', origin: 'https://myapp.com' })
 * ```
 */
export class Get401Auth {
  private readonly verifier: TokenVerifier

  constructor(options: Get401ClientOptions) {
    const client = new Get401Client(options)
    this.verifier = new TokenVerifier(client)
  }

  // ---------------------------------------------------------------------------
  // Core token operations
  // ---------------------------------------------------------------------------

  /**
   * Verify a raw JWT string. Returns `null` on any error.
   *
   * Useful in Server Components alongside `cookies()` from `next/headers`:
   * ```ts
   * import { cookies } from 'next/headers'
   * const token = (await cookies()).get('aact')?.value
   * const claims = token ? await auth.verifyToken(token) : null
   * ```
   */
  async verifyToken(token: string): Promise<TokenClaims | null> {
    try {
      return await this.verifier.verify(token)
    } catch {
      return null
    }
  }

  /**
   * Extract and verify the `aact` cookie from a `Request` or `NextRequest`.
   * Returns `null` when the cookie is absent or the token is invalid.
   */
  async getSession(request: Request | NextRequest): Promise<TokenClaims | null> {
    const token = extractToken(request.headers)
    if (!token) return null
    return this.verifyToken(token)
  }

  /**
   * Like `getSession`, but throws a `Response` with status 401 when
   * unauthenticated. Designed for route handlers that want to fail fast.
   *
   * ```ts
   * export async function GET(req: NextRequest) {
   *   const claims = await auth.requireSession(req)
   *   return Response.json({ userId: claims.sub })
   * }
   * ```
   */
  async requireSession(request: Request | NextRequest): Promise<TokenClaims> {
    const token = extractToken(request.headers)
    if (!token) {
      throw Response.json({ error: 'Authentication required.' }, { status: 401 })
    }

    try {
      return await this.verifier.verify(token)
    } catch (error) {
      if (error instanceof TokenExpiredError) {
        throw Response.json({ error: 'Token has expired.' }, { status: 401 })
      }
      if (error instanceof (InvalidTokenError || InvalidAlgorithmError)) {
        throw Response.json({ error: 'Invalid token.' }, { status: 401 })
      }
      if (error instanceof PublicKeyFetchError) {
        throw Response.json(
          { error: 'Authentication service temporarily unavailable.' },
          { status: 503 },
        )
      }
      throw Response.json({ error: 'Authentication failed.' }, { status: 401 })
    }
  }

  // ---------------------------------------------------------------------------
  // Route handler wrappers
  // ---------------------------------------------------------------------------

  /**
   * Wrap a route handler to require a valid session.
   * Returns `401` automatically when unauthenticated.
   *
   * ```ts
   * export const GET = auth.withAuth(async (req, claims) => {
   *   return Response.json({ userId: claims.sub })
   * })
   * ```
   */
  withAuth(handler: AuthenticatedHandler) {
    return async (request: NextRequest): Promise<Response> => {
      const claims = await this.getSession(request)
      if (!claims) {
        return NextResponse.json({ error: 'Authentication required.' }, { status: 401 })
      }
      return handler(request, claims)
    }
  }

  /**
   * Wrap a route handler to require specific roles.
   *
   * ```ts
   * export const DELETE = auth.withRoles(['ADMIN'], async (req, claims) => {
   *   return Response.json({ ok: true })
   * })
   * ```
   */
  withRoles(
    roles: string[],
    handler: AuthenticatedHandler,
    options?: { requireAll?: boolean },
  ) {
    return async (request: NextRequest): Promise<Response> => {
      const claims = await this.getSession(request)
      if (!claims) {
        return NextResponse.json({ error: 'Authentication required.' }, { status: 401 })
      }
      const passes = options?.requireAll
        ? hasAllRoles(claims, ...roles)
        : hasAnyRole(claims, ...roles)
      if (!passes) {
        return NextResponse.json({ error: 'Forbidden.', required: roles }, { status: 403 })
      }
      return handler(request, claims)
    }
  }

  /**
   * Wrap a route handler to require a specific scope.
   */
  withScope(scope: string, handler: AuthenticatedHandler) {
    return async (request: NextRequest): Promise<Response> => {
      const claims = await this.getSession(request)
      if (!claims) {
        return NextResponse.json({ error: 'Authentication required.' }, { status: 401 })
      }
      if (!hasScope(claims, scope)) {
        return NextResponse.json(
          { error: `Required scope: '${scope}'` },
          { status: 403 },
        )
      }
      return handler(request, claims)
    }
  }

  // ---------------------------------------------------------------------------
  // Next.js Middleware
  // ---------------------------------------------------------------------------

  /**
   * Returns a Next.js-compatible middleware function.
   *
   * - Protected API paths (`/api/...`) always receive a `401 JSON` response.
   * - Protected page paths redirect to `loginUrl` (with `?returnTo=<path>`).
   *
   * ```ts
   * // middleware.ts
   * import { auth } from './lib/auth'
   * export default auth.middleware({ protectedPaths: ['/dashboard', '/api/me'] })
   * export const config = { matcher: ['/((?!_next|favicon.ico).*)'] }
   * ```
   */
  middleware(config: MiddlewareConfig = {}) {
    const {
      protectedPaths = [],
      loginUrl = '/login',
      onUnauthorized = 'redirect',
    } = config

    return async (request: NextRequest): Promise<NextResponse> => {
      const { pathname } = request.nextUrl

      const isProtected = protectedPaths.some((p) => pathname.startsWith(p))
      if (!isProtected) return NextResponse.next()

      const claims = await this.getSession(request)
      if (claims) return NextResponse.next()

      // API routes always get a JSON 401
      if (pathname.startsWith('/api/') || onUnauthorized === 'json') {
        return NextResponse.json({ error: 'Authentication required.' }, { status: 401 })
      }

      // Page routes redirect to the login page
      const destination = new URL(loginUrl, request.url)
      destination.searchParams.set('returnTo', pathname)
      return NextResponse.redirect(destination)
    }
  }
}
