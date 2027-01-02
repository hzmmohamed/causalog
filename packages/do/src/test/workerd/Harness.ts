/**
 * #223 (C12): `workerd` on the Worker of `Worker.ts`, for `Workerd.test.ts`. {@link start} bundles the Worker with
 * esbuild (once a process: workspace packages from their source, `Vitest.ts` in place of `@effect/vitest`), writes
 * a config with one Durable Object class whose storage is SQLite on disk in `dir`, and starts the `workerd` this
 * package pins (DR-34: `workerd` alone). It resolves once the Worker answers.
 *
 * To move the pin: change `workerd` in `packages/do/package.json` to the release wanted, set {@link compatibilityDate}
 * to its date, `pnpm install`, and run `Workerd.test.ts`.
 */
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { build } from "esbuild"

import type { ChildProcess } from "node:child_process"
import type { Readable } from "node:stream"

/** The compatibility date the Worker runs under: the pinned workerd's own (`workerd --version`). */
export const compatibilityDate = "2026-11-17"

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

/** The `workerd` binary of the pinned package. */
const workerdBinary = (): string => (require("workerd") as { default?: string }).default ?? (require("workerd") as string)

let bundled: Promise<string> | undefined

/** The Worker, bundled once a process into a directory of its own; the directory. */
const bundle = (): Promise<string> =>
	(bundled ??= (async () => {
		const out = mkdtempSync(join(tmpdir(), "causalog-worker-"))
		await build({
			entryPoints: [join(here, "Worker.ts")],
			outfile: join(out, "worker.js"),
			bundle: true,
			format: "esm",
			platform: "neutral",
			target: "es2022",
			mainFields: ["module", "main"],
			conditions: ["@causalog/source", "workerd", "worker", "import"],
			alias: { "@effect/vitest": join(here, "Vitest.ts") },
			plugins: [
				{
					// This package says it has no side effects; Planted.ts's are its cases, registered on import.
					name: "planted-registers",
					setup: (plugin) => {
						plugin.onResolve({ filter: /\/Planted\.js$/ }, (args) => ({ path: join(args.resolveDir, "Planted.ts"), sideEffects: true }))
					},
				},
			],
			logLevel: "silent",
		})
		return out
	})())

const config = (storage: string) => `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "storage", disk = (path = ${JSON.stringify(storage)}, writable = true)),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", service = "main")],
);

const worker :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "${compatibilityDate}",
  durableObjectNamespaces = [(className = "Objects", uniqueKey = "causalog-workerd-test", enableSql = true)],
  durableObjectStorage = (localDisk = "storage"),
  bindings = [(name = "OBJECTS", durableObjectNamespace = "Objects")],
);
`

/** `workerd` on the Worker: its address, and `stop()`. */
export interface Workerd {
	/** The Worker's address, as `http://127.0.0.1:<port>`. */
	readonly url: string
	/** Ends the process; the objects' storage stays in the `dir` it was started with. */
	readonly stop: () => Promise<void>
}

/** The last 20,000 characters of what `stream` wrote, for a failure's message. */
const tail = (stream: Readable | null) => {
	let text = ""
	stream?.on("data", (chunk: Buffer) => {
		text = (text + chunk.toString("utf8")).slice(-20_000)
	})
	return () => text
}

/** The port `workerd` reports on its control descriptor once its socket listens. */
const listening = (child: ChildProcess, stderr: () => string): Promise<number> =>
	new Promise((resolve, reject) => {
		let lines = ""
		const control = child.stdio[3] as Readable
		control.on("data", (chunk: Buffer) => {
			lines += chunk.toString("utf8")
			for (const line of lines.split("\n").slice(0, -1)) {
				const message = JSON.parse(line) as { event?: string; socket?: string; port?: number }
				if (message.event === "listen" && message.socket === "http" && message.port !== undefined) resolve(message.port)
			}
		})
		child.once("error", reject)
		child.once("exit", (code) => reject(new Error(`workerd exited ${String(code)} before it listened:\n${stderr()}`)))
	})

const ended = (child: ChildProcess): Promise<void> =>
	child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => child.once("exit", () => resolve()))

/**
 * Starts `workerd` on the Worker, with the objects' storage in `dir` (kept when it stops, so a start on the same
 * `dir` opens the same objects), and resolves once the Worker answers.
 */
export const start = async (options: { readonly dir: string }): Promise<Workerd> => {
	const out = await bundle()
	// One config a start, beside the bundle its `embed` names.
	const configFile = join(out, `config-${randomUUID()}.capnp`)
	writeFileSync(configFile, config(options.dir))
	const child = spawn(workerdBinary(), ["serve", configFile, "--control-fd=3"], {
		cwd: out,
		stdio: ["ignore", "ignore", "pipe", "pipe"],
	})
	const stderr = tail(child.stderr)
	const stop = async () => {
		if (child.exitCode !== null || child.signalCode !== null) return
		child.kill("SIGTERM")
		// SIGTERM ends workerd at once; SIGKILL only if it is still there 5 s later.
		const killed = setTimeout(() => child.kill("SIGKILL"), 5_000)
		await ended(child)
		clearTimeout(killed)
	}
	try {
		const port = await listening(child, stderr)
		const url = `http://127.0.0.1:${port}`
		const response = await fetch(`${url}/ready`)
		if (!response.ok) throw new Error(`the Worker answered ${response.status} at /ready:\n${stderr()}`)
		return { url, stop }
	} catch (error) {
		await stop()
		throw error
	}
}
