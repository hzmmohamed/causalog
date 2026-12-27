/**
 * The error catalogue (ER01): surfaces read an error's wire mapping from data,
 * keyed by the error's tag. `scripts/error-catalogue.ts --check` covers the
 * other direction (every exported error class has an entry).
 */
import { describe, expect, it } from "@effect/vitest"
import { Schema } from "effect"

import { AppendConflicted } from "../CommandBuilder.js"
import { ErrorCatalogue, type ErrorCatalogueEntry } from "../ErrorCatalogue.js"
import { ContextChanged, EventNotFound } from "../StoreErrors.js"

describe("ErrorCatalogue", () => {
	it("maps a conflict to 409, retryable: a command's AppendConflicted and the store's ContextChanged", () => {
		const conflict = new AppendConflicted({ command: "LoanBook", attempts: 1, reads: ["OpenLoans"] })
		expect(ErrorCatalogue[conflict._tag]).toMatchObject({ layer: "command", http: 409, retryable: true })
		const changed = new ContextChanged({ reads: ["OpenLoans"], expectedSequence: 1, actualSequence: 2 })
		expect(ErrorCatalogue[changed._tag]).toMatchObject({ layer: "append", http: 409, retryable: true })
		expect(changed.message).toContain("OpenLoans")
	})

	it("maps a requirement's refusal to 409, not retryable", () => {
		// Every refusal's row: its tag is the name its requirement gave `refuse`.
		const entry = ErrorCatalogue.CommandRefused
		expect(entry).toMatchObject({ layer: "command", kind: "expected", http: 409, retryable: false, mcp: "tool-error" })
	})

	it("maps a missing event to 404", () => {
		const error = new EventNotFound({ id: "e1" })
		expect(ErrorCatalogue[error._tag]).toMatchObject({ layer: "read", http: 404 })
	})

	it("maps every defect to 500 and an MCP internal error", () => {
		for (const entry of Object.values(ErrorCatalogue))
			if (entry.kind === "defect") expect([entry.http, entry.mcp]).toEqual([500, "internal-error"])
	})
})

describe("ErrorCatalogue: storage failures (#366)", () => {
	it("#366: storage failures are three tags and a row that does not decode", async () => {
		const root = Object.keys(await import("../index.js"))
		expect(root).toEqual(
			expect.arrayContaining(["StorageUnreachable", "StorageBusy", "StorageRejected", "StoredRowUndecodable"])
		)
		expect(root).not.toContain("PersistedStorageError")

		const byTag = ErrorCatalogue as Readonly<Record<string, ErrorCatalogueEntry | undefined>>
		for (const tag of ["StorageUnreachable", "StorageBusy"])
			expect(byTag[tag], tag).toMatchObject({ kind: "expected", retryable: true, http: 503 })
		expect(byTag["StorageRejected"]).toMatchObject({
			kind: "defect",
			http: 500,
			mcp: "internal-error",
			retryable: false,
		})
		expect(byTag["StoredRowUndecodable"]).toMatchObject({ kind: "defect", http: 500 })
		expect(byTag["PersistedStorageError"]).toBeUndefined()
	})
})

describe("ErrorCatalogue: the core's tags (#495)", () => {
	/** The core's tags named by the rule (X-4, `docs/architecture/error-names.md`), each with the names it replaces. */
	const renamed = {
		EventNotFound: ["EventNotFoundError"],
		EventTagMismatched: ["EventTagMismatchError"],
		StoreLayoutNotMigrated: ["EventStoreSchemaPendingError"],
		PredicateThrew: ["PredicateEvaluationError"],
		BacklinkMigrationThrew: ["BacklinkMigrationError"],
		BacklinkMigrationAnswerRejected: ["BacklinkMigrationError"],
		StoredTagUndeclared: [],
		DraftPayloadInvalid: ["ChainExecutionError"],
		ChainRefUnresolved: ["ChainExecutionError"],
		CausalParentMissing: ["MissingCausalParent"],
		BacklinkTagInvalid: ["InvalidBacklinkTag"],
		ContentAddressMismatched: ["ContentAddressMismatch"],
		StoreRegistryMismatched: ["StoreRegistryMismatch"],
		ActorBacklinkMismatched: ["ActorBacklinkMismatch"],
		RewriteEventsMismatched: ["RewriteEventMismatch"],
		RewriteAnswerChanged: ["RewriteQueryDiffers"],
	} as const satisfies Record<string, ReadonlyArray<string>>
	/** sync's tags merged into the core's (B-1), and the author check named by the rule. */
	const syncOld = ["AuthorMismatch", "EventNotFoundInRemoteError", "BacklinkTagMismatchError"] as const

	it("#495: the core's tags are named by the rule, each a schema class", async () => {
		const exports: Readonly<Record<string, unknown>> = { ...(await import("../index.js")), ...(await import("../store.js")) }
		const syncPorts: Readonly<Record<string, unknown>> = await import("../sync-ports.js")
		const newTags = Object.keys(renamed)
		const oldTags = [...new Set(Object.values(renamed).flat())]

		expect(Object.keys(exports)).toEqual(expect.arrayContaining(newTags))
		for (const tag of newTags) expect(Schema.isSchema(exports[tag]), tag).toBe(true)
		for (const tag of oldTags) expect(Object.keys(exports), tag).not.toContain(tag)

		expect(Object.keys(syncPorts)).toContain("AuthorMismatched")
		expect(Schema.isSchema(syncPorts["AuthorMismatched"])).toBe(true)
		for (const tag of syncOld) expect(Object.keys(syncPorts), tag).not.toContain(tag)

		const byTag = ErrorCatalogue as Readonly<Record<string, ErrorCatalogueEntry | undefined>>
		for (const tag of [...newTags, "AuthorMismatched"]) expect(byTag[tag], tag).toBeDefined()
		for (const tag of [...oldTags, ...syncOld]) expect(byTag[tag], tag).toBeUndefined()
		expect(byTag["PredicateThrew"]?.kind).toBe("defect")
		expect(byTag["BacklinkMigrationThrew"]?.kind).toBe("defect")
	})
})
