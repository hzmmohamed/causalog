/**
 * The domain lint: a domain map checked against a baseline file, so every new
 * coupling between domains is a reviewed diff
 * (`docs/architecture/composable-registries.md` §6).
 *
 * Imported as a namespace: `DomainLint.checkDomainMap(map, baseline, rules)`.
 * `checkDomainMap` is a plain function, so a deploy gate can call it as well as
 * a test; the test helper that reads and writes the baseline file is
 * `expectDomainMap`, from `@causalog/testing`.
 *
 * The baseline is text, one cross-domain link per line, as `baselineOf`
 * writes it:
 *
 *     Lending -> Catalog: BookLoaned.book -> BookAdded
 *
 * Blank lines and lines starting with `#` are ignored.
 *
 * Beside the map, {@link clockAuthority} flags folds that let the claimed time
 * (`occurredAt`) decide between the devices writing a tag
 * (`docs/architecture/threat-model.md` §5), and {@link secretFields} payload
 * fields that look like secrets but are not digests
 * (`docs/architecture/authentication.md` §3.2).
 *
 * @since 0.1.0
 * @public
 */
import { cyclesOf, type DomainLink, type DomainMap } from "./DomainMap.js"
import { authoringOf } from "./EventRegistry.js"
import { holdsDigest, membersOf } from "./access/Secret.js"
import type { AnyRegistry } from "./EventRegistry.js"
import type { FoldSpec, ReducerSpec } from "./Reducer.js"

/**
 * The baseline line of a link.
 *
 * **Example** (Listing the library's cross-domain links)
 *
 * ```ts
 * import { DomainLint, DomainMap } from "causalog"
 * import { library } from "./library.js"
 *
 * console.log(DomainMap.domainMap(library).links.map(DomainLint.baselineLine))
 * // [
 * //   'Lending -> Catalog: BookLoaned.book -> BookAdded',
 * //   'Lending -> Catalog: BookLoaned.member -> MemberRegistered'
 * // ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const baselineLine = (link: DomainLink): string =>
	`${link.fromDomain} -> ${link.toDomain}: ${link.tag}.${link.key} -> ${link.target}`

const HEADER = [
	"# Cross-domain backlinks accepted by review, one per line (causalog DomainLint).",
	"# Regenerate with DomainLint.baselineOf(map); a new line here is a new coupling.",
]

/**
 * The baseline file for a map: a header and every cross-domain link, sorted.
 *
 * **Example** (Writing the baseline file a review accepts)
 *
 * ```ts
 * import { DomainLint, DomainMap } from "causalog"
 * import { library } from "./library.js"
 *
 * console.log(DomainLint.baselineOf(DomainMap.domainMap(library)))
 * // # Cross-domain backlinks accepted by review, one per line (causalog DomainLint).
 * // # Regenerate with DomainLint.baselineOf(map); a new line here is a new coupling.
 * // Lending -> Catalog: BookLoaned.book -> BookAdded
 * // Lending -> Catalog: BookLoaned.member -> MemberRegistered
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const baselineOf = (map: DomainMap): string =>
	[...HEADER, ...[...new Set(map.links.map(baselineLine))].sort()].join("\n") + "\n"

/**
 * The entries of a baseline file (its non-blank, non-comment lines, trimmed).
 *
 * **Example** (Reading a baseline's entries)
 *
 * ```ts
 * import { DomainLint } from "causalog"
 *
 * const baseline = ["# reviewed links", "", "  Lending -> Catalog: BookLoaned.book -> BookAdded  "].join("\n")
 * console.log(DomainLint.parseBaseline(baseline)) // [ 'Lending -> Catalog: BookLoaned.book -> BookAdded' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const parseBaseline = (baseline: string): ReadonlyArray<string> =>
	baseline
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"))

/**
 * An optional rule, as data:
 *
 * - `{ deny: [from, to] }`: no tag of domain `from` may link a tag of domain
 *   `to`; either side may be `"*"` (any domain), so `{ deny: ["*", "Cases"] }`
 *   is "nothing links into `Cases`";
 * - `{ surface: { HR: ["Employee"] } }`: other domains may link only these tags
 *   of `HR`;
 * - `{ everyEventLinks: { domains: ["Fleet"], tag: "UserCreated" } }`: every
 *   tag of these domains (other than `tag` itself) has a backlink that may
 *   point at `tag`.
 *
 * Rules hold whatever the baseline says.
 *
 * @since 0.1.0
 * @public
 */
export type DomainRule =
	| { readonly deny: readonly [from: string, to: string] }
	| { readonly surface: Readonly<Record<string, ReadonlyArray<string>>> }
	| { readonly everyEventLinks: { readonly domains: ReadonlyArray<string>; readonly tag: string } }

/**
 * A cross-domain link the baseline does not list.
 *
 * @since 0.1.0
 * @public
 */
export interface NewLink {
	readonly _tag: "NewLink"
	readonly link: DomainLink
	/** The line to add to the baseline once the coupling is reviewed. */
	readonly line: string
	readonly message: string
}

/**
 * A baseline line no link of the map matches any more: delete it.
 *
 * @since 0.1.0
 * @public
 */
export interface StaleBaselineEntry {
	readonly _tag: "StaleBaselineEntry"
	readonly line: string
	readonly message: string
}

/**
 * Domains in a cycle that the baselined links alone do not form.
 *
 * @since 0.1.0
 * @public
 */
export interface NewCycle {
	readonly _tag: "NewCycle"
	readonly domains: ReadonlyArray<string>
	/** The links in the cycle that the baseline does not list, with their lines. */
	readonly links: ReadonlyArray<DomainLink>
	readonly message: string
}

/**
 * A link a `deny` or `surface` rule forbids.
 *
 * @since 0.1.0
 * @public
 */
export interface RuleBroken {
	readonly _tag: "RuleBroken"
	readonly rule: DomainRule
	readonly link: DomainLink
	readonly line: string
	readonly message: string
}

/**
 * A tag an `everyEventLinks` rule covers that has no backlink to the rule's tag.
 *
 * @since 0.1.0
 * @public
 */
export interface MissingLink {
	readonly _tag: "MissingLink"
	readonly rule: DomainRule
	readonly tag: string
	readonly domainName: string
	readonly message: string
}

/**
 * @since 0.1.0
 * @public
 */
export type DomainFinding = NewLink | StaleBaselineEntry | NewCycle | RuleBroken | MissingLink

const describe = (link: DomainLink) =>
	`${link.tag} (${link.fromDomain}) links ${link.target} (${link.toDomain}) through backlink "${link.key}"`

const ruleText = (rule: DomainRule) => JSON.stringify(rule)

const matches = (pattern: string, domain: string) => pattern === "*" || pattern === domain

/**
 * The findings of a map against a baseline (its text, or its lines) and
 * optional rules, in a stable order: new links, stale entries, new cycles,
 * then rule findings. Empty when the map is as reviewed.
 *
 * **Example** (Checking the domain map against its baseline)
 *
 * ```ts
 * import { DomainLint, DomainMap } from "causalog"
 * import { library } from "./library.js"
 *
 * const map = DomainMap.domainMap(library)
 * // One link reviewed: the other is new, and a rule forbids every link into `Catalog`.
 * const baseline = "Lending -> Catalog: BookLoaned.book -> BookAdded\n"
 * const findings = DomainLint.checkDomainMap(map, baseline, [{ deny: ["*", "Catalog"] }])
 * console.log(findings.map((finding) => finding._tag)) // [ 'NewLink', 'RuleBroken', 'RuleBroken' ]
 * console.log(DomainLint.checkDomainMap(map, DomainLint.baselineOf(map))) // []
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const checkDomainMap = (
	map: DomainMap,
	baseline: string | ReadonlyArray<string>,
	rules: ReadonlyArray<DomainRule> = []
): ReadonlyArray<DomainFinding> => {
	const entries = new Set(typeof baseline === "string" ? parseBaseline(baseline) : baseline)
	const present = new Set(map.links.map(baselineLine))
	const findings: Array<DomainFinding> = []

	const unlisted = map.links.filter((link) => !entries.has(baselineLine(link)))
	for (const link of unlisted) {
		const line = baselineLine(link)
		findings.push({
			_tag: "NewLink",
			link,
			line,
			message: `New cross-domain link: ${describe(link)}. If reviewed, add to the baseline:\n  ${line}`,
		})
	}

	for (const line of [...entries].sort()) {
		if (present.has(line)) continue
		findings.push({
			_tag: "StaleBaselineEntry",
			line,
			message: `Baseline entry no longer present; remove it from the baseline:\n  ${line}`,
		})
	}

	const accepted = map.links.filter((link) => entries.has(baselineLine(link)))
	const acceptedCycles = cyclesOf(accepted.map((l) => ({ from: l.fromDomain, to: l.toDomain })))
	for (const cycle of map.cycles) {
		const covered = acceptedCycles.some((c) => cycle.domains.every((d) => c.includes(d)))
		if (covered) continue
		const inCycle = unlisted.filter(
			(l) => cycle.domains.includes(l.fromDomain) && cycle.domains.includes(l.toDomain)
		)
		findings.push({
			_tag: "NewCycle",
			domains: cycle.domains,
			links: inCycle,
			message: [
				`New cycle between domains ${cycle.domains.join(", ")}, through:`,
				...inCycle.map((l) => `  ${describe(l)}; baseline line:\n    ${baselineLine(l)}`),
			].join("\n"),
		})
	}

	for (const rule of rules) {
		if ("deny" in rule) {
			const [from, to] = rule.deny
			for (const link of map.links) {
				if (!matches(from, link.fromDomain) || !matches(to, link.toDomain)) continue
				findings.push({
					_tag: "RuleBroken",
					rule,
					link,
					line: baselineLine(link),
					message: `Rule ${ruleText(rule)} forbids: ${describe(link)} (${baselineLine(link)}).`,
				})
			}
		} else if ("surface" in rule) {
			for (const link of map.links) {
				const allowed = rule.surface[link.toDomain]
				if (allowed === undefined || allowed.includes(link.target)) continue
				findings.push({
					_tag: "RuleBroken",
					rule,
					link,
					line: baselineLine(link),
					message: `Rule ${ruleText(rule)}: ${link.target} is not on ${link.toDomain}'s surface, but ${describe(link)} (${baselineLine(link)}).`,
				})
			}
		} else {
			const { domains, tag } = rule.everyEventLinks
			for (const entry of map.tags) {
				if (entry.tag === tag || !domains.includes(entry.domainName)) continue
				if (entry.backlinks.some((b) => b.targets.includes(tag))) continue
				findings.push({
					_tag: "MissingLink",
					rule,
					tag: entry.tag,
					domainName: entry.domainName,
					message: `Rule ${ruleText(rule)}: ${entry.tag} (${entry.domainName}) has no backlink to ${tag}.`,
				})
			}
		}
	}

	return findings
}

/**
 * The findings as one message, one paragraph each.
 *
 * **Example** (Printing the findings of a new link)
 *
 * ```ts
 * import { DomainLint, DomainMap } from "causalog"
 * import { library } from "./library.js"
 *
 * const findings = DomainLint.checkDomainMap(DomainMap.domainMap(library), "Lending -> Catalog: BookLoaned.book -> BookAdded")
 * console.log(DomainLint.formatFindings(findings))
 * // New cross-domain link: BookLoaned (Lending) links MemberRegistered (Catalog) through backlink "member". If reviewed, add to the baseline:
 * //   Lending -> Catalog: BookLoaned.member -> MemberRegistered
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const formatFindings = (findings: ReadonlyArray<DomainFinding>): string =>
	findings.map((f) => f.message).join("\n\n")

// ============================================================================
// Claimed time as authority (TM02)
// ============================================================================

/**
 * A fold whose answer the claimed time decides between writers: a `latest` or
 * `first` reducer over a tag devices author (authoring class `"device"`). The
 * event with the greatest (or least) `(occurredAt, id)` wins, so a device whose
 * clock runs fast wins every `latest` it touches, and one that runs slow every
 * `first` (`docs/architecture/threat-model.md` §5, "Skew and
 * last-writer-wins").
 *
 * @since 0.1.0
 * @public
 */
export interface ClockAuthority {
	readonly _tag: "ClockAuthority"
	/** The fold's name, as given to {@link clockAuthority}. */
	readonly fold: string
	/** Where in the fold the reducer sits: its fields' names, joined by `.`; `""` for the whole fold. */
	readonly path: string
	readonly reducer: "Latest" | "First"
	readonly tag: string
	readonly message: string
}

/**
 * A fold as {@link clockAuthority} takes it: its spec, or anything carrying one (a reducer).
 *
 * @since 0.1.0
 * @public
 */
export type FoldLike = FoldSpec | { readonly spec: FoldSpec }

/**
 * The folds of `folds` (by name: a query's, a rule's or a model's) that let
 * the claimed time decide between the devices writing a tag (a
 * {@link ClockAuthority} each), in name then path order. `allow` lists the
 * ones accepted by review, as `fold` or `fold.path`. State that devices
 * contend for is better decided by a hub command, which the hub's recorded
 * time orders.
 *
 * **Example** (Flagging a shelf a device's clock decides)
 *
 * ```ts
 * import { Schema as S } from "effect"
 * import { DomainLint, Registry } from "causalog"
 *
 * const shelves = Registry.define({
 *   Catalog: { ShelfReported: { payload: { isbn: S.String, shelf: S.String }, oneFactPer: "occurrence", authoring: "device" } },
 * })
 * // A fold as data: `f.latest("ShelfReported", "payload.shelf")`'s spec.
 * const shelfOf = { _tag: "Latest", tag: "ShelfReported", select: "payload.shelf" } as const
 *
 * console.log(DomainLint.clockAuthority(shelves, { shelfOf }).map((finding) => finding.fold)) // [ 'shelfOf' ]
 * console.log(DomainLint.clockAuthority(shelves, { shelfOf }, { allow: ["shelfOf"] })) // []
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const clockAuthority = (
	registry: AnyRegistry,
	folds: Readonly<Record<string, FoldLike>>,
	options: { readonly allow?: ReadonlyArray<string> } = {}
): ReadonlyArray<ClockAuthority> => {
	const allowed = new Set(options.allow ?? [])
	const findings: Array<ClockAuthority> = []
	const visit = (fold: string, path: ReadonlyArray<string>, spec: ReducerSpec): void => {
		switch (spec._tag) {
			case "All":
				for (const [name, field] of Object.entries(spec.fields)) visit(fold, [...path, name], field)
				return
			case "GroupBy":
				visit(fold, path, spec.inner)
				return
			case "Latest":
			case "First": {
				if (registry.events[spec.tag] === undefined || authoringOf(registry, spec.tag) !== "device") return
				const at = path.join(".")
				const name = at === "" ? fold : `${fold}.${at}`
				if (allowed.has(fold) || allowed.has(name)) return
				const wins = spec._tag === "Latest" ? "fast" : "slow"
				findings.push({
					_tag: "ClockAuthority",
					fold,
					path: at,
					reducer: spec._tag,
					tag: spec.tag,
					message:
						`${name}: ${spec._tag === "Latest" ? "latest" : "first"}("${spec.tag}", "${spec.select}") lets the claimed time ` +
						`(occurredAt) decide between the devices that write ${spec.tag}: a device whose clock runs ${wins} wins it ` +
						`(threat-model §5). Decide it by a hub command, or allow "${name}" once reviewed.`,
				})
				return
			}
			default:
				return
		}
	}
	for (const fold of Object.keys(folds).sort()) {
		const given = folds[fold]!
		// A reducer (a fold) carries its spec; a spec is its own.
		const spec: FoldSpec = "spec" in given ? given.spec : given
		if (spec._tag !== "List") visit(fold, [], spec)
	}
	return findings
}

// ============================================================================
// Secret-looking fields (I10)
// ============================================================================

/** The payload field names {@link secretFields} reads as secrets (authentication.md §3.2). */
const SECRET_NAMES: ReadonlySet<string> = new Set(["token", "password", "secret", "code", "otp"])

/**
 * A payload field named like a secret (`token`, `password`, `secret`, `code`
 * or `otp`) whose schema is not an `Actor.Digest`. An event is copied to
 * every replica whose selection covers it and kept, so a live secret in it
 * can be redeemed by any of them, for ever (`docs/architecture/authentication.md`
 * §3.2). `Registry.define` refuses a field typed `Redacted`; this finds the
 * one typed as a plain value.
 *
 * @since 0.1.0
 * @public
 */
export interface SecretField {
	readonly _tag: "SecretField"
	readonly tag: string
	/** The field's path in the payload: its members' names, joined by `.`. */
	readonly field: string
	readonly message: string
}

/**
 * The payload fields of `registry` named like secrets that are not digests
 * (a {@link SecretField} each), by tag, then in the order the fields are
 * declared. A field is read at
 * any depth of a tag's current payload, by its own name, in any case. `allow`
 * lists the ones accepted by review, as `Tag.field` (a country's `code` is
 * not a secret).
 *
 *     DomainLint.secretFields(registry, { allow: ["CountryAdded.code"] })
 *
 * **Example** (Finding a password stored in an event)
 *
 * ```ts
 * import { Schema as S } from "effect"
 * import { DomainLint, Registry } from "causalog"
 *
 * const members = Registry.define({
 *   Members: { MemberRegistered: { payload: { name: S.String, password: S.String }, oneFactPer: ["name"] } },
 * })
 *
 * console.log(DomainLint.secretFields(members).map((finding) => `${finding.tag}.${finding.field}`))
 * // [ 'MemberRegistered.password' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const secretFields = (
	registry: AnyRegistry,
	options: { readonly allow?: ReadonlyArray<string> } = {}
): ReadonlyArray<SecretField> => {
	const allowed = new Set(options.allow ?? [])
	const findings: Array<SecretField> = []
	for (const tag of Object.keys(registry.events).sort()) {
		const event = registry.events[tag]!
		for (const { path, ast } of membersOf(event.currentPayload ?? event.payload)) {
			const name = path.slice(path.lastIndexOf(".") + 1)
			if (!SECRET_NAMES.has(name.toLowerCase()) || holdsDigest(ast) || allowed.has(`${tag}.${path}`)) continue
			findings.push({
				_tag: "SecretField",
				tag,
				field: path,
				message:
					`${tag}.${path}: a payload field named "${name}" that is not a Digest. An event is copied to every replica ` +
					`and kept, so a secret in it can be redeemed by any of them (authentication.md §3.2). Keep the secret out ` +
					`of the event and type the field as Actor.Digest, or allow "${tag}.${path}" once reviewed.`,
			})
		}
	}
	return findings
}
