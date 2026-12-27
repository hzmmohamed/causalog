/**
 * #501 (ST-4): every service key is "causalog/<Name>". The keys are read two ways: from the source of every
 * package, so a service no entry exports is held to the rule too, and from the core's entries at run time, as an
 * application sees them.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { Context } from "effect"
import { describe, expect, it } from "vitest"

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/** The git-tracked TypeScript files under packages/<name>/src and packages/<name>/bench, outside the tests. */
const sources = (): Array<string> =>
	execFileSync("git", ["ls-files", "-z", "--", "packages"], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	})
		.split("\0")
		.filter(
			(path) =>
				/^packages\/[^/]+\/(src|bench)\//.test(path) &&
				path.endsWith(".ts") &&
				!/(^|\/)test\//.test(path) &&
				!path.endsWith(".test.ts") &&
				!path.endsWith(".test.types.ts")
		)

/** `text` with its comments replaced by spaces (newlines kept), its strings and templates left as they are. */
const blankComments = (text: string): string => {
	let out = ""
	let i = 0
	while (i < text.length) {
		const c = text[i]!
		const next = text[i + 1]
		if (c === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") {
				out += " "
				i++
			}
		} else if (c === "/" && next === "*") {
			out += "  "
			i += 2
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
				out += text[i] === "\n" ? "\n" : " "
				i++
			}
			out += "  "
			i += 2
		} else if (c === '"' || c === "'" || c === "`") {
			out += c
			i++
			while (i < text.length && text[i] !== c) {
				if (text[i] === "\\") {
					out += text[i]
					i++
				}
				out += text[i]
				i++
			}
			out += text[i] ?? ""
			i++
		} else {
			out += c
			i++
		}
	}
	return out
}

interface Declaration {
	readonly path: string
	readonly call: string
	readonly key: string
}

const DECLARING = /\b(Context\.Service|Context\.Reference|RpcMiddleware\.Service)\b/g
const STRING = /^(["'])((?:\\.|(?!\1).)*)\1/
const IDENTIFIER = /^[A-Za-z_$][\w$]*/

/**
 * The keys `text` declares: each call of Context.Service, Context.Reference or RpcMiddleware.Service, past its type
 * arguments and an optional "()", gives the key it is called with, a string literal or a `const` of the same file
 * whose value is one. A type position (`Context.Service.Shape`, a type argument, an annotation) gives none.
 */
const declaredKeys = (path: string, source: string): Array<Declaration> => {
	const text = blankComments(source)
	const found: Array<Declaration> = []
	for (const match of text.matchAll(DECLARING)) {
		let i = match.index + match[0].length
		const skipSpace = () => {
			while (/\s/.test(text[i] ?? "")) i++
		}
		skipSpace()
		if (text[i] === "<") {
			let depth = 0
			for (; i < text.length; i++) {
				if (text[i] === "<") depth++
				else if (text[i] === ">" && text[i - 1] !== "=") {
					depth--
					if (depth === 0) {
						i++
						break
					}
				}
			}
			skipSpace()
		}
		if (text[i] !== "(") continue
		i++
		skipSpace()
		if (text[i] === ")") {
			i++
			skipSpace()
			if (text[i] !== "(") continue
			i++
			skipSpace()
		}
		const rest = text.slice(i)
		const literal = STRING.exec(rest)
		if (literal !== null) {
			found.push({ path, call: match[1]!, key: literal[2]! })
			continue
		}
		const identifier = IDENTIFIER.exec(rest)
		if (identifier === null) continue
		const constant = new RegExp(
			`\\bconst\\s+${identifier[0]}\\s*(?::[^=]+)?=\\s*(["'])((?:\\\\.|(?!\\1).)*)\\1`
		).exec(text)
		found.push({ path, call: match[1]!, key: constant === null ? `<unresolved ${identifier[0]}>` : constant[2]! })
	}
	return found
}

/** The declarations whose key breaks the rule. */
const offRule = (declarations: ReadonlyArray<Declaration>): Array<string> =>
	declarations
		.filter((declaration) => !declaration.key.startsWith("causalog/") || declaration.key.startsWith("@"))
		.map((declaration) => `${declaration.path}: ${declaration.call}("${declaration.key}")`)

/** Every service key among the exports of `modules` and the members of each namespace among them, each once. */
const exportedKeys = (modules: ReadonlyArray<object>): Array<string> => {
	const seen = new Set<unknown>()
	const keys: Array<string> = []
	const visit = (value: unknown, depth: number) => {
		if (value === null || (typeof value !== "object" && typeof value !== "function") || seen.has(value)) return
		seen.add(value)
		if (Context.isKey(value)) {
			keys.push(value.key)
			return
		}
		if (depth === 0 && Object.prototype.toString.call(value) === "[object Module]") {
			for (const member of Object.values(value)) visit(member, depth + 1)
		}
	}
	for (const module of modules) for (const value of Object.values(module)) visit(value, 0)
	return keys
}

describe("#501: service keys", () => {
	it.fails("#501: every service key a package declares starts with causalog/", () => {
		const planted = declaredKeys(
			"planted.ts",
			'class A extends Context.Service<A, B>()("Planted") {}\nconst r = Context.Reference<number>("@x/Planted", { defaultValue: () => 0 })\n'
		)
		expect(offRule(planted)).toEqual([
			'planted.ts: Context.Service("Planted")',
			'planted.ts: Context.Reference("@x/Planted")',
		])

		const declarations = sources().flatMap((path) => declaredKeys(path, readFileSync(join(root, path), "utf8")))
		const reached = new Set(declarations.map((declaration) => declaration.path.split("/").slice(0, 3).join("/")))
		for (const directory of [
			"packages/causalog/src",
			"packages/sync/src",
			"packages/atom/src",
			"packages/alchemy/src",
			"packages/causalog/bench",
		]) {
			expect(reached).toContain(directory)
		}
		expect(declarations.length).toBeGreaterThanOrEqual(40)
		expect(offRule(declarations)).toEqual([])
	})

	it.fails("#501: the core's services are keyed causalog/<Name>", async () => {
		const index = await import("../index.js")
		const store = await import("../store.js")
		const storeAuthoring = await import("../store-authoring.js")
		const memory = await import("../memory.js")
		const syncPorts = await import("../sync-ports.js")
		const internal = await import("../internal/index.js")

		const keys = exportedKeys([index, store, storeAuthoring, memory, syncPorts, internal])
		expect(keys.length).toBeGreaterThanOrEqual(15)
		expect(keys.filter((key) => !key.startsWith("causalog/"))).toEqual([])

		expect(index.EventStore.key).toBe("causalog/EventStore")
		expect(store.EventStoreReader.key).toBe("causalog/EventStoreReader")
		expect(store.EventStoreWriter.key).toBe("causalog/EventStoreWriter")
		expect(store.Sequenced.key).toBe("causalog/Sequenced")
		expect(store.Prunable.key).toBe("causalog/Prunable")

		expect(syncPorts.SyncQueue.key).toBe("causalog/SyncQueue")
		expect(syncPorts.SyncInbox.key).toBe("causalog/SyncInbox")
		expect(syncPorts.SyncStatus.key).toBe("causalog/SyncStatus")
		expect(syncPorts.Hub.key).toBe("causalog/Hub")
	})
})
