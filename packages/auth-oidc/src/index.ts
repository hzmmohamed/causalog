/**
 * `@causalog/auth-oidc`: bearer tokens (JWTs) verified against an
 * issuer's key set, behind causalog's `Authentication` port.
 * `Oidc.provider({ issuer, audience, jwks, claims? })` is the provider, a
 * value, to compose with `Authentication.oneOf` or give to
 * `Api.withAuthentication`; `Oidc.layer(options)` the service;
 * `Oidc.betterAuth({ baseURL })` the options for
 * better-auth's JWT plugin.
 *
 * @module
 */
export * as Oidc from "./Oidc.js"
