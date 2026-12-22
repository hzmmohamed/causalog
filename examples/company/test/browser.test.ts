// Does the demo's runtime work in a browser? The day (`src/Day.ts`) on the memory store and `Verify.model`
// (`src/Checks.ts`), bundled by Vite for the browser, run in a sandbox holding only what a browser tab has: no
// `process`, `require`, `Buffer` or Node built-in. A Node built-in in the bundle fails the build or the run.
import { isBuiltin } from "node:module"
import { createContext, runInContext } from "node:vm"
import { webcrypto } from "node:crypto"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { build } from "vite"
import { expect, it } from "vitest"

import { sourceCondition } from "../../../vitest.shared.js"

import type { Plugin } from "vite"

const dir = join(dirname(fileURLToPath(import.meta.url)), "browser")

/** Bundles `entry` for the browser, checks what Node built-ins reached it, and runs it in a sandbox of a tab's globals. */
const runInBrowser = async (entry: string, expectedModules: ReadonlyArray<string>) => {
	const warnings: Array<string> = []
	const imported = new Set<string>()
	const seeBuiltins: Plugin = {
		name: "see-node-builtins",
		enforce: "pre",
		resolveId(id) {
			if (isBuiltin(id)) imported.add(id.replace(/^node:/, ""))
			return null
		},
	}
	const output = await build({
		configFile: false,
		logLevel: "silent",
		plugins: [seeBuiltins],
		build: {
			write: false,
			minify: false,
			lib: { entry, formats: ["iife"], name: "demo", fileName: "demo" },
			rollupOptions: { onwarn: (warning) => void warnings.push(warning.message) },
		},
		// The workspace packages from source, as the rest of the suite reads them (`vitest.shared.ts`).
		resolve: { conditions: [sourceCondition, "browser", "module", "import", "default"] },
	})
	const chunks = (Array.isArray(output) ? output : [output]).flatMap((o) => ("output" in o ? o.output : []))
	const code = chunks.flatMap((chunk) => (chunk.type === "chunk" ? [chunk.code] : [])).join("\n")
	// Vite stubs a Node built-in with an empty module. One lazy `import("node:fs/promises")` reaches the bundle, and
	// it does not run here: Verify's rule lock file (`lock:`, not used). The domain lint's baseline import left the
	// core when `expectDomainMap` moved to @causalog/testing (C15). The bundle imports exactly these built-ins; a call to one that runs is caught by the call-site check, but an uncalled static import of an allowed module is not.
	const lines = code.split("\n")
	const stubs = lines.flatMap((line, i) =>
		line.includes("// __vite-browser-external") ? [/var (\w+) =/.exec(lines[i + 1] ?? "")?.[1] ?? "?"] : []
	)
	const stubbed = lines.filter((line) => stubs.some((stub) => line.includes(`${stub}()`)))
	// Which built-ins the bundle imports at all, called or not (the plugin saw every import specifier).
	const modules = [...imported].sort()
	expect(modules).toEqual(expectedModules)
	expect(stubs).toHaveLength(expectedModules.length === 0 ? 0 : 1)
	expect(stubbed).toHaveLength(expectedModules.length)
	for (const line of stubbed) expect(line).toMatch(/const fs = (await|yield\* promise\(\(\) =>) Promise\.resolve\(\)\.then/)
	expect(warnings.filter((w) => !/externalized for browser compatibility/.test(w) && /node:/.test(w))).toEqual([])

	return await new Promise<Record<string, unknown>>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("no report after 60 s")), 60_000)
		// What a browser tab offers the bundle; nothing Node-only.
		const browser = {
			console,
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
			queueMicrotask,
			structuredClone,
			TextEncoder,
			TextDecoder,
			URL,
			URLSearchParams,
			AbortController,
			AbortSignal,
			Event,
			EventTarget,
			performance,
			crypto: webcrypto,
			report: (value: Record<string, unknown>) => {
				clearTimeout(timer)
				resolve(value)
			},
		}
		// A tab's global object is also `window` and `self`.
		const context = createContext(browser)
		Object.assign(context, { window: context, self: context })
		runInContext(code, context, { filename: "demo.iife.js" })
	})
}

it("the day and Verify run from a browser bundle, without Node", async () => {
	const result = await runInBrowser(join(dir, "entry.ts"), ["fs/promises"])
	expect(result).toEqual({ appended: 12, holds: true, brokenUnderMerge: ["OneOpenCasePerScan"] })
}, 120_000)

it("runs the live network without Node", async () => {
	const result = await runInBrowser(join(dir, "live-entry.ts"), [])
	expect(result).toEqual({
		start: { dispatcher: 2, amiraWaiting: 0, hub: 2 },
		scanned: "Done",
		// Offline: the scan waits on the phone; the hub and the dispatcher do not hold it.
		offline: { dispatcher: 2, amiraWaiting: 1, hub: 2 },
		// Reconnected: it reached the hub, and the dispatcher pulled it.
		reconnected: { dispatcher: 3, amiraWaiting: 0, hub: 3 },
	})
}, 120_000)
