/**
 * The sync tests' authentication (I03): the hub's middleware driven by the
 * `Authentication` port with the test provider, and a device sending a token.
 */
import { Layer } from "effect"

import * as Authentication from "../../../causalog/src/Authentication.js"
import { syncAuthentication, syncBearerClient } from "../protocol/SyncRpcMiddleware.js"

/** The test provider's table: a device's token, and a token whose provider cannot be reached. */
export const testProvider = Authentication.test({
	"token-device": { subject: "test-user-id" },
	"token-unreachable": "unavailable",
})

/** The hub's authentication middleware, over {@link testProvider}. */
export const TestAuth = syncAuthentication().pipe(Layer.provide(Authentication.layer(testProvider)))

/** A device sending `token` (the table's device token by default). */
export const testAuthClient = (token = "token-device") => syncBearerClient(token)

/** A device sending the table's device token. */
export const TestAuthClient = testAuthClient()
