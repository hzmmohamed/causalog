/**
 * The pruning law's fixture (T50): an access domain. A grant of a subject, a
 * revocation that backlinks the grant (the negating tag), and a note on a
 * grant (a child that negates nothing). The check is "granted and not
 * revoked": the subjects some grant without a revocation names.
 */
import { Effect, Schema as S, Stream } from "effect"

import { EventStore, Model, Registry } from "../index.js"

export const accessRegistry = Registry.define({
	Access: {
		Granted: { payload: { subject: S.Literals(["ana", "ben", "cy"]), n: S.Number }, oneFactPer: ["subject", "n"] },
		Revoked: { payload: { why: S.String }, backlinks: { grant: "Granted" }, oneFactPer: ["grant", "why"] },
		Noted: { payload: { text: S.String }, backlinks: { grant: "Granted" }, oneFactPer: ["grant", "text"] },
	},
})

const { Filter } = Model.kit(accessRegistry)

export const NEGATING = ["Revoked"]

const idsOfTag = (tag: "Granted" | "Revoked") =>
	Effect.flatMap(EventStore, (store) =>
		store.query(Filter.tag([tag]), { decode: false }).pipe(
			Effect.flatMap(Stream.runCollect),
			Effect.map((nodes) => Array.from(nodes))
		)
	)

/** "Granted and not revoked": the subjects of grants no held revocation backlinks. */
export const allowedSubjects = Effect.gen(function* () {
	const grants = yield* idsOfTag("Granted")
	const revoked = new Set((yield* idsOfTag("Revoked")).map((node) => String(node.parents["grant"])))
	return [
		...new Set(
			grants
				.filter((grant) => !revoked.has(String(grant.id)))
				.map((grant) => String((grant.encodedPayload as { subject: string }).subject))
		),
	].sort()
})
