/**
 * `@causalog/auth-oidc` (I06): bearer tokens (JWTs) verified against an
 * issuer's key set, behind causalog's `Authentication` port.
 * `Oidc.layer({ issuer, audience, jwks, claims? })` is the service;
 * `Oidc.bearer(options)` the provider, to compose with
 * `Authentication.oneOf`; `Oidc.betterAuth({ baseURL })` the options for
 * better-auth's JWT plugin.
 *
 * @module
 */
export * as Oidc from "./Oidc.js"
