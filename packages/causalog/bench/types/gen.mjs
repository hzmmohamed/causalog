// Generates one fixture of the type-cost benchmark: the synthetic shipping company of
// docs/architecture/target-api.md, scaled to N tags in D domains with RouteLab's shape (DR-17: RouteLab's
// registry stays out; only its counts are used), written in one definition style and one composition form.
//
//   node gen.mjs <style> <form> <N> <D> <outDir> [cmd=<commands>] [feature ...]
//
//   style:    chained (today's `.add` chain) | literal (`Registry.define({...})`; a module per domain in the modules
//             form, prototyped in styles.ts) | classes (a class per event)
//   form:     one (one registry; commands typed by all of it) | modules (a module per domain, per-tag imports)
//   commands: builder (today's API, the default) | fluent | list | object | record (the shapes of
//             docs/architecture/api-ergonomics.md, the library's since PR108; see `commandsFile`) | reducers |
//             foldq | qb | qbwrite (QL04: today's program plus one reducer-record query per plain-fact command, the
//             same queries as today's `f.reduce`, or each command's event as an effect-qb projector table; see
//             `groupQuery` and `tablesFile`)
//   feature:  leaf5 | relation | pathref | ghosts | foldkit | curried | kit | free | store | rev | seam | param
//
// Files written: events.ts (the registry), commands<d>.ts (one per domain: its queries, requirements, commands
// and model, in today's public API or a command style), all.ts and consumer.ts (the whole-program scope),
// feature.ts (the feature's uses, typed like the last domain's commands) and, for modules, events<d>.ts per module
// and modulesonly.ts (every module without the merge).
import { mkdirSync, rmSync, writeFileSync } from "node:fs"

export function generate({ style, form, N, D, out, features = [], cmd = "builder" }) {
	const has = (f) => features.includes(f)
	const LIB = "../../../../src"
	const BENCH = "../.."
	let seed = 42
	const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
	const pick = (a) => a[Math.floor(rnd() * a.length)]

	// ---- the model -------------------------------------------------------------------------------------
	const DOMAINS = ["Identity", "HR", "Assets", "Shipping", "Cases", "Fleet", "Depots", "Billing", "Customs", "Routing",
		"Claims", "Partners", "Returns", "Payroll", "Training", "Compliance", "Inventory", "Procurement", "Facilities", "Pricing"]
	const NAMED = {
		Identity: ["AccountOpened"],
		HR: ["PersonHired", "CourierOnboarded"],
		Assets: ["DeviceRegistered", "DeviceIssued", "DeviceReturned"],
		Shipping: ["PackageRegistered", "PackageAssigned", "ShiftStarted", "PackageScanned", "CourierLocationCaptured"],
		Cases: ["CaseOpened", "CaseResolved"],
	}
	const NOUNS = ["Record", "Item", "Member", "Slot", "Batch", "Request", "Route", "Unit", "Plan", "Note"]
	const VERBS = ["Registered", "Assigned", "Updated", "Approved", "Scheduled", "Scanned", "Confirmed", "Cancelled", "Closed", "Archived"]
	if (D > DOMAINS.length) throw new Error(`at most ${DOMAINS.length} domains`)
	const n0 = Math.max(3, Math.round(N * 0.06))
	const per = Math.floor((N - n0) / (D - 1))
	const sizes = [n0, ...Array.from({ length: D - 1 }, (_, i) => (i === D - 2 ? N - n0 - per * (D - 2) : per))]
	const tagName = (d, i) => {
		const name = DOMAINS[d]
		const named = NAMED[name] ?? []
		if (i < named.length) return named[i]
		const j = i - named.length
		return `${name}${NOUNS[j % NOUNS.length]}${VERBS[Math.floor(j / NOUNS.length) % VERBS.length]}${j >= 100 ? Math.floor(j / 100) : ""}`
	}
	// Realistic payloads: 3 to 8 fields from a palette of the kinds RouteLab uses.
	const PALETTE = [
		["name", "S.String", '"x"'],
		["code", "S.String", '"c"'],
		["count", "S.Int", "1"],
		["amount", "S.Number", "1"],
		["active", "S.Boolean", "true"],
		["status", 'S.Literals(["OPEN", "PENDING", "CLOSED"])', '"OPEN"'],
		["note", "S.optional(S.String)", null],
		["labels", "S.Array(S.String)", "[]"],
		["location", "S.Struct({ lat: S.Number, lon: S.Number })", "{ lat: 0, lon: 0 }"],
		["ref", "S.NullOr(S.String)", "null"],
	]
	const doms = sizes.map((size, d) => ({ d, name: DOMAINS[d], size, events: [], imports: new Map() }))
	const byTag = new Map()
	const EXPORTS = 6
	let serial = 0
	for (const dom of doms)
		for (let i = 0; i < dom.size; i++) {
			const tag = tagName(dom.d, i)
			const links = {}
			const imp = (fd, t) => {
				if (fd === dom.d) return
				if (!dom.imports.has(fd)) dom.imports.set(fd, new Set())
				dom.imports.get(fd).add(t)
			}
			if (dom.d > 0 && rnd() < 0.8) {
				links.actor = tagName(0, 0)
				imp(0, links.actor)
			}
			const k = i === 0 ? (dom.d > 1 ? 1 : 0) : rnd() < 0.35 ? 2 : 1
			for (let j = 0; j < k; j++) {
				const cross = dom.d > 1 && (i === 0 || rnd() < 0.25)
				if (cross) {
					const fd = 1 + Math.floor(rnd() * (dom.d - 1))
					const t = tagName(fd, Math.floor(rnd() * Math.min(EXPORTS, sizes[fd])))
					links[`x${j}`] = t
					imp(fd, t)
				} else if (i > 0) {
					const a = tagName(dom.d, Math.max(0, i - 1 - Math.floor(rnd() * 4)))
					if (rnd() < 0.1 && i > 3) {
						const b = tagName(dom.d, Math.floor(rnd() * i))
						links[`p${j}`] = a === b ? a : [a, b]
					} else links[`p${j}`] = a
				}
			}
			const nFields = 3 + Math.floor(rnd() * 6)
			const fields = [...PALETTE].sort(() => rnd() - 0.5).slice(0, nFields)
			// RouteLab: 5 of 324 tags have a payload revision; here one in 50, with the `rev` feature only: a
			// registry with a revised payload makes no requirement over a query compile today (RESULTS.md).
			const revised = has("rev") && serial++ % 50 === 25
			const e = { tag, d: dom.d, i, links, fields, revised, group: dom.name, horizon: i === 0 || i % 10 === 5 }
			dom.events.push(e)
			byTag.set(tag, e)
		}
	const all = doms.flatMap((x) => x.events)
	const single = (v) => (Array.isArray(v) ? null : v)
	// Non-union backlink walks from a tag, up to `depth` hops: [{ keys, tag }]. A walk continues only through
	// tags of the start's own domain, so every step is visible to that domain's module (own or directly imported).
	const walks = (tag, depth) => {
		const outw = []
		const home = byTag.get(tag).d
		const go = (t, keys) => {
			if (keys.length > 0) outw.push({ keys, tag: t })
			if (keys.length === depth || (keys.length > 0 && byTag.get(t).d !== home)) return
			for (const [k, v] of Object.entries(byTag.get(t).links)) if (single(v) !== null) go(v, [...keys, k])
		}
		go(tag, [])
		return outw
	}
	// Path agreements: RouteLab has rules on 51 of 324 tags. Two paths from different first keys to one tag,
	// preferring a target other than the root actor.
	for (const e of all) {
		const ws = walks(e.tag, 3)
		let best = null
		for (const a of ws)
			for (const b of ws)
				if (a.keys[0] !== b.keys[0] && a.tag === b.tag && (best === null || (best.a.tag === tagName(0, 0) && a.tag !== tagName(0, 0))))
					best = { a, b }
		if (best !== null && rnd() < 0.3) e.agree = best
	}
	// Lineage as a domain's module types it: through own tags, ending at directly imported ones.
	const lineage = new Map()
	for (const e of all) {
		const seen = new Set()
		const go = (t) => {
			for (const v of Object.values(byTag.get(t).links))
				for (const x of [v].flat())
					if (!seen.has(x)) {
						seen.add(x)
						if (byTag.get(x).d === e.d) go(x)
					}
		}
		go(e.tag)
		lineage.set(e.tag, seen)
	}
	// ---- emitters -----------------------------------------------------------------------------------------
	const lit = (v) => (Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(", ")}]` : JSON.stringify(v))
	const fieldsLit = (fields) => `{ ${fields.map(([n, s]) => `${n}: ${s}`).join(", ")} }`
	const struct = (fields) => `S.Struct(${fieldsLit(fields)})`
	const revisedFields = (e) => [...e.fields, ["revision", "S.String", '"r1"']]
	const currentFields = (e) => (e.revised ? revisedFields(e) : e.fields)
	const payloadValue = (e) => `{ ${currentFields(e).filter(([, , v]) => v !== null).map(([n, , v]) => `${n}: ${v}`).join(", ")} }`
	const pathExpr = (keys) => `path.${keys.join(".")}`
	const agreeSrc = (e) => `(path, same) => [same(${pathExpr(e.agree.a.keys)}, ${pathExpr(e.agree.b.keys)})]`
	const groupsLit = (ds) => `{ ${ds.map((x) => `${x.name}: { label: "${x.name}", description: "domain ${x.d}" }`).join(", ")} }`
	const first = (v) => (Array.isArray(v) ? v[0] : v)
	const upcast = `(old) => ({ ...old, revision: "r0" })`

	const addCall = (e) =>
		`\t.add("${e.tag}", {\n\t\tdomain: "${e.group}",\n\t\tpayload: ${struct(e.fields)},\n\t\tbacklinks: { ${Object.entries(e.links).map(([k, v]) => `${k}: ${lit(v)}`).join(", ")} },${e.agree ? `\n\t\tagree: ${agreeSrc(e)},` : ""}\n\t})` +
		(e.revised ? `\n\t.revisePayload("${e.tag}", { payload: ${struct(revisedFields(e))}, upcast: ${upcast} })` : "")
	const literalPayload = (e) => (e.revised ? `revise(${struct(e.fields)}, ${struct(revisedFields(e))}, ${upcast})` : struct(e.fields))
	const literalEntry = (e) =>
		`\t${e.tag}: {\n\t\tdomain: "${e.group}",\n\t\tpayload: ${literalPayload(e)},\n\t\tbacklinks: { ${Object.entries(e.links).map(([k, v]) => `${k}: ${lit(v)}`).join(", ")} },\n\t},`
	// `Registry.define` (AE02): the literal grouped by domain, `oneFactPer` on every tag (the actor's content when the
	// tag has an actor backlink, else each recording its own event); revisions and rules follow it as methods.
	const defineEntry = (e) =>
		`\t\t${e.tag}: {\n\t\t\tpayload: { ${e.fields.map(([n, sch]) => `${n}: ${sch}`).join(", ")} },\n\t\t\tbacklinks: { ${Object.entries(e.links).map(([k, v]) => `${k}: ${lit(v)}`).join(", ")} },\n\t\t\t${e.links.actor ? `actor: ["actor"],\n\t\t\toneFactPer: "content"` : `oneFactPer: "occurrence"`},\n\t\t},`
	const defineDomains = (es) =>
		[...new Set(es.map((e) => e.group))].map((g) => `\t${g}: {\n${es.filter((e) => e.group === g).map(defineEntry).join("\n")}\n\t},`).join("\n")
	const defineRevisions = (es) =>
		es.filter((e) => e.revised).map((e) => `\t.revisePayload("${e.tag}", { payload: ${fieldsLit(revisedFields(e))}, upcast: ${upcast} })`).join("\n")
	const literalRules = (es) => es.filter((e) => e.agree).map((e) => `\t.agree("${e.tag}", ${agreeSrc(e)})`).join("\n")
	const classRef = (v) => (Array.isArray(v) ? `[${v.join(", ")}]` : v)
	const classDecl = (e) =>
		`export class ${e.tag} extends Event("${e.tag}", {\n\tdomain: "${e.group}",\n\tpayload: ${literalPayload(e)},\n\tbacklinks: { ${Object.entries(e.links).map(([k, v]) => `${k}: ${classRef(v)}`).join(", ")} },${e.agree ? `\n\tagree: ${agreeSrc(e)},` : ""}\n}) {}`

	// A command decides (a requirement over a query: no other event of its tag under the same parent) on every
	// fifth tag with a backlink (RouteLab: 114 of 243 commands); the others record a plain fact, their input the
	// event's payload fields and backlinks.
	const decides = (e) => e.i % 5 === 1 && Object.keys(e.links).length > 0
	const factInput = (e, id) => [...currentFields(e).map(([n, sch]) => `${n}: ${sch}`), ...Object.entries(e.links).map(([k, v]) => `${k}: ${id(first(v))}`)].join(", ")
	const factPayload = (e, v) => `{ ${currentFields(e).map(([n]) => `${n}: ${v}.${n}`).join(", ")} }`
	// The literal style in one file (`Registry.define`) declares `actor` as an actor backlink (`actor: ["actor"]`): the command pipeline fills it
	// from the running actor and a handler's chain cannot set it (I05, PR138).
	const linksFrom = (e, v) =>
		`{ ${Object.keys(e.links).filter((k) => !(style === "literal" && form === "one" && k === "actor")).map((k) => `${k}: ${v}.${k}`).join(", ")} }`
	// The command and model styles (AE01): `builder` is today's API; the others use the shapes of
	// docs/architecture/api-ergonomics.md, all of them the library's since PR108. Every style writes the
	// queries' filters as the library's `Filter.tag(…).tracesTo(id, { via })` (AE03, PR103) and its commands as the
	// library's `Command.make(name, { … })` with `Id.existing` (AE05; since PR106 the only way to write a command).
	//   builder today's commands, filters and model: `Model.make(name, { events, commands: [...] })` (since PR108)
	//   fluent  the same program as builder (since PR103)
	//   list    the same program as builder (since PR108: the model from lists is the library's)
	//   object  the same program as builder (since PR106 and PR108)
	//   record  as object, each plain fact as the library's `Command.record(tag, { offline })` (since PR107)
	//   template as object, each query's sources written over `p`, `(p) => …p.parent…`, the template detected (QL05, #503)
	// QL04: one more query per plain-fact command, over its tag (and a revoker: a tag of the domain backlinking to
	// it), in the shape of docs/architecture/query-language.md §3.2. `reducers` writes the fold as a record of
	// the library's reducers (QL03a: `f.groupBy(target, via, { … })` or `f.all({ … })`, selectors as strings);
	// `foldq`, the control, writes the same question as today's `f.reduce`.
	const revokerOf = (dom, e) => {
		for (const x of dom.events)
			if (x !== e) for (const [k, v] of Object.entries(x.links)) if (v === e.tag) return { tag: x.tag, via: k }
		return null
	}
	// The path a group query keys by: a single-tag backlink, the root actor's only when there is no other.
	const groupKey = (e) => {
		const ks = Object.entries(e.links).filter(([, v]) => single(v) !== null).map(([k]) => k)
		return ks.find((k) => k !== "actor") ?? ks[0]
	}
	const setField = (e) => e.fields.find(([, sch, v]) => v !== null && (sch === "S.String" || sch === "S.Int"))
	const groupQuery = (dom, e, id) => {
		const rev = revokerOf(dom, e)
		const key = groupKey(e)
		const field = setField(e)?.[0]
		const tags = rev ? `"${e.tag}", "${rev.tag}"` : `"${e.tag}"`
		const head = `export const g${id} = Query.make("G${e.tag}", {\n\tdescription: "The ${e.tag} events, grouped.",\n\tparams: {},\n\tsources: () => Filter.tag(${tags}),\n`
		const tail = `\tbound: { events: 1000 },\n})`
		if (cmd === "foldq") {
			const step = key
				? `f.reduce(new Map<string, number>(), (m, e) => (e.tag === "${e.tag}" ? new Map(m).set(e.backlinks.${key}, (m.get(e.backlinks.${key}) ?? 0) + 1) : m))`
				: `f.reduce(0, (n, e) => (e.tag === "${e.tag}" ? n + 1 : n))`
			return `${head}\tfold: (f) => ${step},\n${tail}`
		}
		const latest = `f.latest("${e.tag}", "id")${rev ? `.exclude("${rev.tag}", "${rev.via}")` : ""}`
		const set = `f.set("${e.tag}", "${field ? `payload.${field}` : "id"}")`
		const record = `{ latest: ${latest}, n: f.count("${e.tag}"), seen: ${set} }`
		const fold = key
			? `f.groupBy("${single(e.links[key])}", { ${e.tag}: "${key}" }, ${record})`
			: `f.all({ any: f.exists(), latest: ${latest}, n: f.count("${e.tag}"), seen: ${set} })`
		return `${head}\tfold: (f) => ${fold},\n${tail}`
	}
	// QL04: each command's event as a projector table, an effect-qb `Table.make` (its id, stamp, one column per
	// backlink and per payload field); `qbwrite` adds the projector's write, one `Query.upsert` per table.
	const COLUMN = {
		"S.String": "Column.text()",
		"S.Int": "Column.int()",
		"S.Number": "Column.real()",
		"S.Boolean": "Column.boolean()",
		'S.Literals(["OPEN", "PENDING", "CLOSED"])': "Column.text()",
		"S.optional(S.String)": "Column.text().pipe(Column.nullable)",
		"S.Array(S.String)": "Column.json(S.Array(S.String))",
		"S.Struct({ lat: S.Number, lon: S.Number })": "Column.json(S.Struct({ lat: S.Number, lon: S.Number }))",
		"S.NullOr(S.String)": "Column.text().pipe(Column.nullable)",
	}
	const snake = (t) => t.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
	const tablesFile = (dom) => {
		const L = [`import { Schema as S } from "effect"`, `import { Column, Query, Table } from "effect-qb"`, ``]
		dom.events.forEach((e, i) => {
			if (i % 4 === 3) return
			const cols = [`id: Column.text().pipe(Column.primaryKey)`, `stamp: Column.timestamp()`, ...Object.keys(e.links).map((k) => `${k}_id: Column.text()`), ...currentFields(e).map(([n, sch]) => {
				if (!(sch in COLUMN)) throw new Error(`no column for ${sch}`)
				return `${n}: ${COLUMN[sch]}`
			})]
			L.push(`export const t${dom.d}_${i} = Table.make("${snake(e.tag)}", {\n\t${cols.join(",\n\t")},\n})`)
			if (cmd === "qbwrite") L.push(`export const w${dom.d}_${i} = (row: Table.InsertOf<typeof t${dom.d}_${i}>) => Query.upsert(t${dom.d}_${i}, row, ["id"], { stamp: row.stamp })`)
		})
		return L.join("\n") + "\n"
	}
	const commandsFile = (dom, regImport, regName) => {
		const kitOf = (k) => `const { Command, Requirement, Query, Filter, Id, refuse } = ${k}.kit(${regName})`
		const lines = [
			`import { Schema as S } from "effect"`,
			`import { Model } from "${LIB}/index.js"`,
			regImport,
			``,
			kitOf("Model"),
			``,
		]
		if (cmd === "qb" || cmd === "qbwrite") lines.push(`export * as tables from "./tables${dom.d}.js"`, ``)
		const names = []
		const queries = []
		dom.events.forEach((e, i) => {
			if (i % 4 === 3) return // RouteLab: 243 commands for 324 tags
			const id = `${dom.d}_${i}`
			const keys = Object.keys(e.links)
			if (!decides(e)) {
				if (cmd === "record") lines.push(`export const c${id} = Command.record("${e.tag}", { offline: true })`)
				else
					lines.push(`export const c${id} = Command.make("Record${e.tag}", {\n\tdescription: "Records ${e.tag}.",\n\toffline: true,\n\tinput: { ${factInput(e, (t) => `Id.existing("${t}")`)} },\n\temits: ["${e.tag}"],\n\thandle: (input, chain) => chain.add("made", { tag: "${e.tag}", payload: ${factPayload(e, "input")}, backlinks: ${linksFrom(e, "input")} }),\n})`)
				names.push(`c${id}`)
				if (cmd === "reducers" || cmd === "foldq") {
					lines.push(groupQuery(dom, e, id))
					queries.push(`g${id}`)
				}
				return
			}
			// The parent is the first backlink's tag (its first member, for a union), reached by that key.
			const k = keys[0]
			const parent = first(e.links[k])
			const sources = `Filter.tag("${e.tag}").tracesTo(parent, { via: "${k}" })`
			const input = `name: S.String${keys.map((x) => `, ${x}: Id.existing("${first(e.links[x])}")`).join("")}`
			const made = (v) => `chain.add("made", { tag: "${e.tag}", payload: ${payloadValue(e)}, backlinks: ${linksFrom(e, v)} })`
			// Queries and requirements are the library's in every style (AE04, PR104).
			lines.push(
				`export const q${id} = Query.make("Q${e.tag}", {\n\tdescription: "The ${e.tag} events under a parent.",\n\tparams: { parent: Id("${parent}") },\n\tsources: ${cmd === "template" ? `(p) => ${sources.replace("tracesTo(parent", "tracesTo(p.parent")}` : `({ parent }) => ${sources}`},\n\tfold: (f) => f.list((event) => ({ id: event.id })),\n\tbound: { events: 100 },\n})`,
				`export const r${id} = Requirement.make("Unique${e.tag}", { over: q${id}, holds: (list) => list.length === 0, otherwise: refuse("Duplicate${e.tag}", "exists") })`
			)
			lines.push(
				`export const c${id} = Command.make("Do${e.tag}", {\n\tdescription: "Does ${e.tag}.",\n\toffline: true,\n\tinput: { ${input} },\n\trequires: (input) => [r${id}.for({ parent: input.${k} })],\n\temits: ["${e.tag}"],\n\thandle: (input, chain) => ${made("input")},\n})`
			)
			names.push(`c${id}`)
			queries.push(`q${id}`)
		})
		lines.push(`export const model${dom.d} = Model.make("${dom.name}", { events: ${regName}, commands: [${names.join(", ")}], queries: [${queries.join(", ")}] })`)
		return lines.join("\n") + "\n"
	}

	// ---- features: uses typed like the last domain's commands, one per command of that domain -------------
	const last = doms[D - 1]
	const featureFile = (regImport, regName) => {
		const cmdEvents = last.events.filter((_, i) => i % 4 !== 3)
		const L = [`import { Schema as S } from "effect"`, `import { kit, Free } from "${BENCH}/shapes.js"`, `import type { HorizonGhost, Id } from "${BENCH}/shapes.js"`, `import type { EventsOf } from "${BENCH}/compose.js"`, regImport, ``,
			...(has("store") ? [`import { Effect } from "effect"`, `import { EventStore } from "${LIB}/EventStore.js"`] : []),
			`const K = kit(${regName})`, `type E = EventsOf<typeof ${regName}>`, ``]
		const visible = new Set([...last.events.map((e) => e.tag), ...[...last.imports.values()].flatMap((s) => [...s])])
		// Tags of the last domain sharing an ancestor other than the root actor (else the actor).
		const leafOf = (e) => {
			const anc = [...lineage.get(e.tag)].filter((t) => visible.has(t))
			for (const a of [...anc.filter((t) => t !== tagName(0, 0)), tagName(0, 0)]) {
				const peers = last.events.filter((x) => x !== e && lineage.get(x.tag).has(a)).slice(0, 4)
				if (peers.length === 4) return { tags: [e.tag, ...peers.map((x) => x.tag)], anc: a }
			}
			return null
		}
		const horizonTags = all.filter((e) => e.horizon).map((e) => `"${e.tag}"`)
		cmdEvents.forEach((e, n) => {
			const deep = walks(e.tag, 4).filter((w) => visible.has(w.tag)).sort((a, b) => b.keys.length - a.keys.length)
			if (has("leaf5")) {
				const l = leafOf(e)
				if (l) L.push(`export const leaf${n} = (id: Id<"${l.anc}">) => K.Filter.tag(${l.tags.map((t) => `"${t}"`).join(", ")}).tracesTo(id).where((p) => p !== undefined)`)
			}
			if (has("relation")) {
				const two = deep.find((w) => w.keys.length === 2)
				if (two) L.push(`export const rel${n} = K.Relation.make("${e.tag}", ["${two.keys.join('", "')}"])`)
			}
			const four = deep.find((x) => x.keys.length === 4)
			if (has("pathref") && four) {
				const w = four
				L.push(`export const ref${n} = (id: Id<"${e.tag}">) => K.path(id).${w.keys.join(".")}`)
			}
			if (has("ghosts")) {
				const w = deep.find((x) => x.keys.length > 1 ? !walks(e.tag, x.keys.length - 1).some((y) => x.keys.join(".").startsWith(y.keys.join(".") + ".") && byTag.get(y.tag).horizon) : true)
				L.push(`export const ghost${n} = (g: HorizonGhost<E, H, "${e.tag}">) => g${w ? w.keys.map((k) => `.backlinks.${k}`).join("") : ""}`)
			}
			const src = e.tag
			const anc = [...lineage.get(e.tag)].find((t) => visible.has(t))
			const narrow = anc ? `.tracesTo(${"p.anc"})` : ""
			const params = anc ? `S.Struct({ anc: K.Id("${anc}") })` : `S.Struct({})`
			const fparams = anc ? `S.Struct({ anc: Free.id(${regName}, "${anc}") })` : `S.Struct({})`
			const peers = last.events.filter((x) => x !== e && anc && lineage.get(x.tag).has(anc)).slice(0, 2).map((x) => x.tag)
			const tags = [src, ...peers].map((t) => `"${t}"`).join(", ")
			if (has("foldkit"))
				L.push(`export const q${n} = K.Query.make("Q${n}", { params: ${params}, sources: (p) => K.Filter.tag(${tags})${narrow}, fold: (f) => f.reduce(0, (s, e) => (e._tag === "${src}" ? s + 1 : s)) })`)
			if (has("curried"))
				L.push(`export const q${n} = K.Query.curried("Q${n}", { params: ${params}, sources: (p) => K.Filter.tag(${tags})${narrow} }).fold(0, (s, e) => (e._tag === "${src}" ? s + 1 : s))`)
			if (has("kit"))
				L.push(`export const q${n} = K.Query.make("Q${n}", { params: ${params}, sources: (p) => K.Filter.tag(${tags})${narrow}, fold: (f) => f.exists() })`)
			if (has("free"))
				L.push(`export const q${n} = Free.query(${regName}, "Q${n}", { params: ${fparams}, sources: (p) => Free.tag(${regName}, ${tags})${narrow}, fold: (f) => f.exists() })`)
			// The store typed by its registry (T30, DR-03): `EventStore.for` and a tagged read per command.
			if (has("store"))
				L.push(`export const s${n} = (id: Id<"${src}">) => Effect.flatMap(EventStore.for(${regName}), (store) => Effect.map(store.getById(id, "${src}"), (event) => event.payload))`)
		})
		if (has("ghosts")) L.push(`type H = ${horizonTags.join(" | ")}`)
		return L.join("\n") + "\n"
	}

	// ---- write --------------------------------------------------------------------------------------------
	rmSync(out, { recursive: true, force: true })
	mkdirSync(out, { recursive: true })
	const w = (f, s) => writeFileSync(`${out}/${f}`, s)
	const HEAD = `import { Schema as S } from "effect"\n`
	const lastFilter = (regImport, regName) => {
		// One lineage filter keyed by an imported tag (an import, in the module form), on the last domain.
		const e = last.events.findLast((x) => [...lineage.get(x.tag)].some((t) => byTag.get(t).d !== last.d)) ?? last.events.at(-1)
		const key = [...lineage.get(e.tag)].find((t) => byTag.get(t).d !== last.d && [...last.imports.values()].some((s) => s.has(t)))
		return `import { makeLineageEventFilter } from "${LIB}/LineageEventFilter.js"\n${regImport}\nexport const f = makeLineageEventFilter(${regName}, "${e.tag}", { lineage: { ${key ?? tagName(0, 0)}: [] } })\n`
	}
	const seamEvents = has("seam")
		? // A domain graph with cycles: event j of domain d also links a tag of domain d+1 (a later domain).
			// One registry orders them after both; modules move them into a seam module importing both sides.
			doms.slice(1, D - 1).map((dom) => ({ tag: `${dom.name}Seam`, d: dom.d, links: { here: tagName(dom.d, 1), there: tagName(dom.d + 1, 1) }, fields: [PALETTE[0]], revised: false, group: dom.name }))
		: []

	if (form === "one") {
		const groups = groupsLit(doms)
		if (style === "chained")
			w("events.ts", HEAD + `import { EventRegistry } from "${LIB}/EventRegistry.js"\n\nexport const registry = new EventRegistry()\n${all.map(addCall).join("\n")}\n${seamEvents.map(addCall).join("\n")}\n`)
		else if (style === "literal")
			w("events.ts", HEAD + `import * as Registry from "${LIB}/Registry.js"\n\nexport const registry = Registry.define({\n${defineDomains([...all, ...seamEvents])}\n})\n${defineRevisions(all)}\n${literalRules(all)}\n`)
		else {
			w("classes.ts", HEAD + `import { Event, revise } from "${BENCH}/styles.js"\n\n${[...all, ...seamEvents].map(classDecl).join("\n")}\n`)
			w("events.ts", `import { registryOf } from "${BENCH}/styles.js"\nimport * as C from "./classes.js"\n\nexport const registry = registryOf(${groups}, C)\n`)
		}
		for (const dom of doms) w(`commands${dom.d}.ts`, commandsFile(dom, `import { registry } from "./events.js"`, "registry"))
		w("consumer.ts", lastFilter(`import { registry } from "./events.js"`, "registry"))
		w("feature.ts", featureFile(`import { registry } from "./events.js"`, "registry"))
	} else {
		const mods = [...doms]
		const useArgs = (dom) =>
			[...dom.imports.keys()].sort((a, b) => a - b).map((fd) => `use(m${fd}, [${[...dom.imports.get(fd)].map((t) => `"${t}"`).join(", ")}])`)
		const depImports = (dom, what) => [...dom.imports.keys()].sort((a, b) => a - b).map((fd) => `import { ${what(fd)} } from "./events${fd}.js"`).join("\n")
		for (const dom of mods) {
			const own = dom.events
			if (style === "chained")
				w(`events${dom.d}.ts`, HEAD + `import { defineModule, use } from "${BENCH}/compose.js"\n${depImports(dom, (fd) => `m${fd}`)}\n\nexport const m${dom.d} = defineModule(${[groupsLit([dom]), ...useArgs(dom)].join(", ")})\n${own.map(addCall).join("\n")}\nexport const reg${dom.d} = m${dom.d}.registry\n`)
			else if (style === "literal")
				w(`events${dom.d}.ts`, HEAD + `import { use } from "${BENCH}/compose.js"\nimport { literalModule, revise } from "${BENCH}/styles.js"\n${depImports(dom, (fd) => `m${fd}`)}\n\nexport const m${dom.d} = literalModule(${[groupsLit([dom]), ...useArgs(dom)].join(", ")}).events({\n${own.map(literalEntry).join("\n")}\n})\n${literalRules(own)}\nexport const reg${dom.d} = m${dom.d}.registry\n`)
			else {
				const foreign = new Set(own.flatMap((e) => Object.values(e.links).flat()).filter((t) => byTag.get(t).d !== dom.d))
				const byDom = new Map()
				for (const t of foreign) {
					const fd = byTag.get(t).d
					if (!byDom.has(fd)) byDom.set(fd, [])
					byDom.get(fd).push(t)
				}
				w(`classes${dom.d}.ts`, HEAD + `import { Event, revise } from "${BENCH}/styles.js"\n${[...byDom].map(([fd, ts]) => `import { ${ts.join(", ")} } from "./classes${fd}.js"`).join("\n")}\n\n${own.map(classDecl).join("\n")}\n`)
				w(`events${dom.d}.ts`, `import { use } from "${BENCH}/compose.js"\nimport { classModule } from "${BENCH}/styles.js"\nimport * as C from "./classes${dom.d}.js"\n${depImports(dom, (fd) => `m${fd}`)}\n\nexport const m${dom.d} = classModule(${[groupsLit([dom]), "C", ...useArgs(dom)].join(", ")})\nexport const reg${dom.d} = m${dom.d}.registry\n`)
			}
			w(`commands${dom.d}.ts`, commandsFile(dom, `import { reg${dom.d} } from "./events${dom.d}.js"`, `reg${dom.d}`))
		}
		const seamMods = seamEvents.map((s, j) => {
			// A seam module imports both sides of a cycle; nothing imports it, so the module graph stays acyclic.
			const here = s.d
			const there = s.d + 1
			const body =
				style === "classes"
					? `import { Event } from "${BENCH}/styles.js"\nimport { ${s.links.here} } from "./classes${here}.js"\nimport { ${s.links.there} } from "./classes${there}.js"\nexport class ${s.tag} extends Event("${s.tag}", { domain: "Seam${j}", payload: ${struct(s.fields)}, backlinks: { here: ${s.links.here}, there: ${s.links.there} } }) {}\n`
					: ""
			if (style === "classes") w(`seamclasses${j}.ts`, HEAD + body)
			const mk =
				style === "chained"
					? `defineModule({ Seam${j}: { label: "Seam${j}", description: "seam" } }, use(m${here}, ["${s.links.here}"]), use(m${there}, ["${s.links.there}"]))\n${addCall({ ...s, group: `Seam${j}` })}`
					: style === "literal"
						? `literalModule({ Seam${j}: { label: "Seam${j}", description: "seam" } }, use(m${here}, ["${s.links.here}"]), use(m${there}, ["${s.links.there}"])).events({\n${literalEntry({ ...s, group: `Seam${j}` })}\n})`
						: `classModule({ Seam${j}: { label: "Seam${j}", description: "seam" } }, SC${j}, use(m${here}, ["${s.links.here}"]), use(m${there}, ["${s.links.there}"]))`
			w(`seam${j}.ts`, HEAD + `import { defineModule, use } from "${BENCH}/compose.js"\nimport { classModule, literalModule } from "${BENCH}/styles.js"\n${style === "classes" ? `import * as SC${j} from "./seamclasses${j}.js"\n` : ""}import { m${here} } from "./events${here}.js"\nimport { m${there} } from "./events${there}.js"\nexport const seam${j} = ${mk}\n`)
			return `seam${j}`
		})
		const param = has("param")
			? // §3.3: a parametrised module, `commentsOver(module, subjects)`, over the last domain's first tags.
				[`commentsOver`]
			: []
		if (param.length > 0) {
			const subjects = last.events.slice(0, 3).map((e) => `"${e.tag}"`).join(", ")
			// As sketched in §3.3 (expected to fail with TS2322; measured for the record, not merged).
			w("sketch.ts", HEAD + `import { defineModule, use } from "${BENCH}/compose.js"\nimport type { AnyModule, OwnOf } from "${BENCH}/compose.js"\nimport { m${last.d} } from "./events${last.d}.js"\n\nexport const commentsOver = <M extends AnyModule, const K extends keyof OwnOf<M> & string>(m: M, subjects: readonly [K, ...K[]]) =>\n\tdefineModule({ Comments: { label: "Comments", description: "comments on anything" } }, use(m, subjects))\n\t\t.add("CommentPosted", { domain: "Comments", payload: S.Struct({ text: S.String }), backlinks: { subject: subjects } })\n\nexport const comments = commentsOver(m${last.d}, [${subjects}])\n`)
			// The form that compiles: `moduleOver` types the imports as a plain Pick.
			w("comments.ts", HEAD + `import { moduleOver } from "${BENCH}/compose.js"\nimport type { AnyModule, OwnOf } from "${BENCH}/compose.js"\nimport { makeLineageEventFilter } from "${LIB}/LineageEventFilter.js"\nimport { m${last.d} } from "./events${last.d}.js"\n\nexport const commentsOver = <M extends AnyModule, const K extends keyof OwnOf<M> & string>(m: M, subjects: readonly [K, ...K[]]) =>\n\tmoduleOver({ Comments: { label: "Comments", description: "comments on anything" } }, m, subjects)\n\t\t.add("CommentPosted", { domain: "Comments", payload: S.Struct({ text: S.String }), backlinks: { subject: subjects } })\n\nexport const comments = commentsOver(m${last.d}, [${subjects}])\nexport const onSubject = makeLineageEventFilter(comments.registry, "CommentPosted", { lineage: { ${last.events[1].tag}: [] } })\n// @ts-expect-error not one of the subjects\nexport const notSubject = makeLineageEventFilter(comments.registry, "CommentPosted", { lineage: { ${last.events[3].tag}: [] } })\n`)
		}
		const everything = [...mods.map((x) => `m${x.d}`), ...seamMods, ...(param.length ? ["comments"] : [])]
		const importsAll = [...mods.map((x) => `import { m${x.d} } from "./events${x.d}.js"`), ...seamMods.map((s) => `import { ${s} } from "./${s}.js"`), ...(param.length ? [`import { comments } from "./comments.js"`] : [])].join("\n")
		w("events.ts", `import { mergeModules } from "${BENCH}/compose.js"\n${importsAll}\nexport const registry = mergeModules(${everything.join(", ")})\n`)
		w("modulesonly.ts", `${importsAll}\nexport const modules = [${everything.join(", ")}]\n`)
		w("consumer.ts", lastFilter(`import { registry } from "./events.js"`, "registry"))
		w("feature.ts", featureFile(`import { reg${last.d} } from "./events${last.d}.js"`, `reg${last.d}`))
	}
	if (has("probe")) {
		// Type-safety probes: each `@ts-expect-error` line must raise an error, and the other lines must not.
		const reg = form === "one" ? "registry" : `reg${last.d}`
		const regFile = form === "one" ? "./events.js" : `./events${last.d}.js`
		const two = last.events.filter((e) => e.links.actor).slice(0, 2)
		const notImported = doms[2].events.map((e) => e.tag).find((t) => ![...(last.imports.get(2) ?? [])].includes(t))
		const P = [`import { Schema as S } from "effect"`, `import { makeLineageEventFilter } from "${LIB}/LineageEventFilter.js"`, `import { Model } from "${LIB}/index.js"`, `import { kit } from "${BENCH}/shapes.js"`, `import type { Id } from "${BENCH}/shapes.js"`, ...(form === "one" ? [`import { registry } from "./events.js"`] : [`import { ${reg} } from "${regFile}"`, `import { registry } from "./events.js"`]), `import { Event } from "${BENCH}/styles.js"`, `import * as Registry from "${LIB}/Registry.js"`, `import { defineModule } from "${BENCH}/compose.js"`, `import { c${last.d}_0 } from "./commands${last.d}.js"`, ``, `const K = kit(${reg})`, ``]
		// A backlink to a tag that does not exist.
		if (style === "chained") P.push(`// @ts-expect-error unknown backlink target`, `export const b1 = ${form === "one" ? "registry" : "defineModule({ X: { label: \"X\", description: \"x\" } })"}.add("Bad", { payload: S.Struct({}), backlinks: { x: "Nope" } })`)
		if (style === "literal") P.push(`// @ts-expect-error unknown backlink target`, `export const b1 = Registry.define({ X: { A: { payload: {}, backlinks: { x: "Nope" }, oneFactPer: "occurrence" } } })`)
		if (style === "classes") P.push(`// @ts-expect-error a backlink names a class, not a string`, `export class B1 extends Event("B1", { payload: S.Struct({}), backlinks: { x: "Nope" } }) {}`)
		// A path agreement whose paths end on different tags, then a correct one.
		if (two.length === 2 && form === "one") {
			const [a, b] = two
			if (style === "chained") P.push(`export const r0 = registry.add("Good", { payload: S.Struct({}), backlinks: { a: "${a.tag}", b: "${b.tag}" }, agree: (path, same) => [same(path.a.actor, path.b.actor)] })`, `// @ts-expect-error the paths end on different tags`, `export const r1 = registry.add("Bad2", { payload: S.Struct({}), backlinks: { a: "${a.tag}", b: "${b.tag}" }, agree: (path, same) => [same(path.a, path.b)] })`)
			if (style === "literal") P.push(`export const r0 = registry.agree("${a.tag}", (path, same) => [same(path.actor, path.actor)])`, `// @ts-expect-error the paths end on different tags`, `export const r1 = registry.agree("${a.tag}", (path, same) => [same(path.actor, path)])`)
			if (style === "classes") P.push(`import { ${a.tag}, ${b.tag} } from "./classes.js"`, `export class R0 extends Event("R0", { payload: S.Struct({}), backlinks: { a: ${a.tag}, b: ${b.tag} }, agree: (path, same) => [same(path.a.actor, path.b.actor)] }) {}`, `// @ts-expect-error the paths end on different tags`, `export class R1 extends Event("R1", { payload: S.Struct({}), backlinks: { a: ${a.tag}, b: ${b.tag} }, agree: (path, same) => [same(path.a, path.b)] }) {}`)
		}
		const e0 = last.events[0]
		const anc = [...lineage.get(e0.tag)][0]
		const outside = last.events.find((x) => x !== e0 && !lineage.get(e0.tag).has(x.tag)).tag
		P.push(
			`// @ts-expect-error a lineage key outside the lineage`,
			`export const l1 = makeLineageEventFilter(${reg}, "${e0.tag}", { lineage: { ${outside}: [] } })`,
			`// Today's gap, not an expected error: a tag with no backlinks accepts any lineage key (its record type is {}).`,
			`export const gap = makeLineageEventFilter(${reg}, "${tagName(0, 0)}", { lineage: { ${e0.tag}: [] } })`,
			`export const l2 = makeLineageEventFilter(${reg}, "${e0.tag}", { lineage: { ${anc}: [] } })`,
			`// @ts-expect-error a multi-tag leaf narrowed by a tag one of them does not trace to`,
			`export const f1 = (id: Id<"${e0.tag}">) => K.Filter.tag("${e0.tag}", "${anc}").tracesTo(id)`,
			`// @ts-expect-error a relation leg through a key that is not a backlink`,
			`export const rel = K.Relation.make("${e0.tag}", ["nope"])`,
			`// @ts-expect-error a path step that is not a backlink`,
			`export const p1 = (id: Id<"${e0.tag}">) => K.path(id).nope`,
			`// @ts-expect-error a PathRef is not an id`,
			`export const p2 = (id: Id<"${e0.tag}">): string => K.path(id).${Object.keys(e0.links)[0]}`,
			`// @ts-expect-error the fold's events are the sources' tags only`,
			`export const q1 = K.Query.make("Q", { params: S.Struct({}), sources: () => K.Filter.tag("${e0.tag}"), fold: (f) => f.reduce(0, (s, e) => (e._tag === "${anc}" ? 1 : s)) })`,
			`// @ts-expect-error the same, curried`,
			`export const q2 = K.Query.curried("Q", { params: S.Struct({}), sources: () => K.Filter.tag("${e0.tag}") }).fold(0, (s, e) => (e._tag === "${anc}" ? 1 : s))`,
			// A command typed by a module's registry is accepted by a model of the merged one (since PR108 the
			// model takes a list of commands, each typed by its own registry, as `Model.make` took a domain's
			// command registry before; the gap of `.add` on the merged registry went with it).
			`export const merged = Model.make("Merged", { events: registry, commands: [c${last.d}_0], queries: [] })`
		)
		if (form === "modules" && notImported)
			P.push(`// @ts-expect-error a tag of another module that this module does not import`, `export const hidden = makeLineageEventFilter(${reg}, "${notImported}", {})`, `export const visibleOnMerged = makeLineageEventFilter(registry, "${notImported}", {})`)
		w("probe.ts", P.join("\n") + "\n")
	}
	if (cmd === "reducers") {
		// Probes of the reducer kit: a group query's answer is typed exactly, and misuse is rejected.
		const i = last.events.findIndex((e, i) => i % 4 !== 3 && !decides(e) && groupKey(e) !== undefined && setField(e) !== undefined && revokerOf(last, e) !== null)
		if (i < 0) throw new Error("no group query with a revoker in the last domain")
		const e = last.events[i]
		const rev = revokerOf(last, e)
		const key = groupKey(e)
		const reg = form === "one" ? "registry" : `reg${last.d}`
		w("rprobe.ts", [
			`import type { Option } from "effect"`,
			`import { Model } from "${LIB}/index.js"`,
			`import type { AnswerOf } from "${LIB}/index.js"`,
			`import type { EventId } from "${LIB}/GraphNode.js"`,
			form === "one" ? `import { registry } from "./events.js"` : `import { ${reg} } from "./events${last.d}.js"`,
			`import { g${last.d}_${i} } from "./commands${last.d}.js"`,
			`const { Filter, Query: R } = Model.kit(${reg})`,
			`type A = AnswerOf<typeof g${last.d}_${i}>`,
			`type Expected = Readonly<Record<EventId<"${single(e.links[key])}">, { readonly latest: Option.Option<EventId<"${e.tag}">>; readonly n: number; readonly seen: ReadonlyArray<${setField(e)[1] === "S.Int" ? "number" : "string"}> }>>`,
			`export const exact: [A] extends [Expected] ? ([Expected] extends [A] ? true : false) : false = true`,
			`// @ts-expect-error a reducer over a tag outside the sources`,
			`export const q1 = R.make("Q1", { description: "", params: {}, sources: () => Filter.tag("${e.tag}"), fold: (f) => f.count("${rev.tag}") })`,
			`// @ts-expect-error exclude through a backlink that does not point at the reduced tag`,
			`export const q2 = R.make("Q2", { description: "", params: {}, sources: () => Filter.tag("${e.tag}", "${rev.tag}"), fold: (f) => f.latest("${e.tag}", "id").exclude("${rev.tag}", "nope") })`,
			`// @ts-expect-error a path through a key that is not a backlink`,
			`export const q3 = R.make("Q3", { description: "", params: {}, sources: () => Filter.tag("${e.tag}"), fold: (f) => f.groupBy("${single(e.links[key])}", { ${e.tag}: "nope" }, { n: f.count() }) })`,
			`// @ts-expect-error a payload field that does not exist`,
			`export const q4 = R.make("Q4", { description: "", params: {}, sources: () => Filter.tag("${e.tag}"), fold: (f) => f.set("${e.tag}", "payload.nope") })`,
		].join("\n") + "\n")
	}
	if (cmd === "qb" || cmd === "qbwrite") {
		for (const dom of doms) w(`tables${dom.d}.ts`, tablesFile(dom))
		w("tablesonly.ts", doms.map((x) => `export * as t${x.d} from "./tables${x.d}.js"`).join("\n") + "\n")
		w("qbfloor.ts", `import { Column, Query, Table } from "effect-qb"\nexport const floor = [Column.text, Query.upsert, Table.make]\n`)
	}
	w("all.ts", doms.map((x) => `import { model${x.d} } from "./commands${x.d}.js"`).join("\n") + `\nexport const all = [${doms.map((x) => `model${x.d}`).join(", ")}].map((m) => m.name)\n`)
	return {
		sizes,
		backlinks: all.reduce((a, e) => a + Object.keys(e.links).length, 0),
		agree: all.filter((e) => e.agree).length,
		revisions: all.filter((e) => e.revised).length,
		commands: all.filter((e) => e.i % 4 !== 3).length,
		// QL04: the queries the `reducers`/`foldq` styles add (one per plain-fact command) and the projector tables
		// of `qb`/`qbwrite` (one per command).
		groupQueries: cmd === "reducers" || cmd === "foldq" ? all.filter((e) => e.i % 4 !== 3 && !decides(e)).length : 0,
		tables: cmd === "qb" || cmd === "qbwrite" ? all.filter((e) => e.i % 4 !== 3).length : 0,
		lastDomain: last.d,
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const [style, form, Ns, Ds, out, ...rest] = process.argv.slice(2)
	const cmd = rest.find((x) => x.startsWith("cmd="))?.slice(4) ?? "builder"
	console.log(JSON.stringify(generate({ style, form, N: +Ns, D: +Ds, out, cmd, features: rest.filter((x) => !x.startsWith("cmd=")) })))
}
