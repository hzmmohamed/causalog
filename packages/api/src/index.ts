/**
 * @causalog/api: the exposed surface of a model, in one namespace. `Api.make`
 * names the commands and queries a client may reach. `Api.layerHttp` serves
 * them as plain HTTP endpoints with an OpenAPI document, `Api.layerRpc` as an
 * Effect RPC group, `Api.layerMcp` as tools for agents over MCP; `Api.layer`
 * mounts all three on a host's router, and `Api.toWebHandler` is one `fetch`
 * for all three. `Api.withRequestContext` builds the services the commands'
 * handlers read (the `Actor`) per request; `Api.clientHttp` and
 * `Api.clientInProcess` are its typed clients; `Api.confirm` appends what an
 * agent's tool proposed. Each exposed query is also watched: a `<name>.watch`
 * RPC stream and Server-Sent Events at `GET /queries/<name>/watch`.
 *
 * @module
 */
export * as Api from "./Api.js"
export {
	httpStatusOf,
	type CommandFailure,
	type CommandResult,
	type CommandRpc,
	type QueryRpc,
	type Refusal,
	type WireError,
} from "./Rpc.js"
