/**
 * #499: the words of the read side. A read event's `backlinks` holds its ids, and `follow` walks to the events
 * they name (P-5); `parents` is the stored form's field (`EncodedEventNode.parents`) and nothing else. The
 * registry's comments and the walk's say so.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

const source = (file: string) => readFileSync(join(import.meta.dirname, "..", file), "utf8").split("\n")

/** Each line of `files` that matches `pattern`, as `file:line`. */
const matching = (files: ReadonlyArray<string>, pattern: RegExp): ReadonlyArray<string> =>
	files.flatMap((file) =>
		source(file).flatMap((line, i) => (pattern.test(line) ? [`${file}:${i + 1}`] : []))
	)

describe("#499: backlinks and follow in the comments", () => {
	it.fails("#499: the registry's comments name the read event's ids backlinks, and the walk follow", () => {
		expect({
			parents: matching(["EventRegistry.ts", "CommandRegistry.ts", "AppendChecks.ts"], /`parents`|\w\.parents[.[]/),
			walks: matching(["EventRegistry.ts", "Ancestors.ts"], /\bbacklinks\.\w+\.(fetch|backlinks|id|narrow|match|pipe)\b/),
		}).toEqual({ parents: [], walks: [] })
		// The stored form's field is named for it, and stays.
		expect(source("EventRegistry.ts").some((line) => /\bEncodedEventNode\.parents\b/.test(line))).toBe(true)
	})
})
