/**
 * Stage 1's tables: `Users`, and `Posts` joined to their initial revisions in `PostHistory`. A post's content is
 * its first title, body and tags (revision types 1, 2 and 3, written in the same instant as the post), not the
 * `Posts` row, which holds the post as of the dump's date. `Posts` gives the structure: type, parent, owner, date.
 */
import { join } from "node:path"
import { Commands } from "causalog"
import { Effect } from "effect"
import type { QuestionId, UserId } from "../kit.ts"
import { ImportAnswer, ImportQuestion, ImportUser } from "../stages/1-qa/commands.ts"
import { dumpDate, type Row } from "./Rows.ts"
import { sortedRows } from "./Sorted.ts"
import type { CommandCall, Lookup, Skip, TableImporter } from "./Table.ts"

const QUESTION = "1"
const ANSWER = "2"
/** `PostHistoryTypeId`s of a post's initial title, body and tags. */
const INITIAL = { "1": "Title", "2": "Body", "3": "Tags" } as const
/** How long an unclaimed revision is kept waiting for its post: the dump writes both in the same instant. */
const WINDOW_MS = 60_000

/** The site's own user (`Id="-1"`): it owns posts whose author is gone, and stands for no one. */
const COMMUNITY = "-1"

/**
 * The posts of `dir` that are questions or answers, in date order, each with its initial revisions as `$Title`,
 * `$Body` and `$Tags` (the `Posts` row's own values when a revision is missing).
 */
export async function* postsWithRevisions(dir: string): AsyncGenerator<Row> {
	const revisions = sortedRows(join(dir, "PostHistory.xml"), (row) => (row["PostHistoryTypeId"] ?? "") in INITIAL)
	const waiting = new Map<string, { at: number; fields: Record<string, string> }>()
	let next = await revisions.next()
	for await (const post of sortedRows(join(dir, "Posts.xml"), (row) => row["PostTypeId"] === QUESTION || row["PostTypeId"] === ANSWER)) {
		const date = post["CreationDate"]!
		while (!next.done && next.value["CreationDate"]! <= date) {
			const revision = next.value
			const postId = revision["PostId"]!
			const entry = waiting.get(postId) ?? { at: Date.parse(`${revision["CreationDate"]}Z`), fields: {} }
			entry.fields[`$${INITIAL[revision["PostHistoryTypeId"] as keyof typeof INITIAL]}`] = revision["Text"] ?? ""
			waiting.set(postId, entry)
			next = await revisions.next()
		}
		const own = waiting.get(post["Id"]!)
		waiting.delete(post["Id"]!)
		const now = Date.parse(`${date}Z`)
		for (const [postId, entry] of waiting) if (now - entry.at > WINDOW_MS) waiting.delete(postId)
		yield {
			...post,
			$Title: own?.fields["$Title"] ?? post["Title"] ?? "",
			$Body: own?.fields["$Body"] ?? post["Body"] ?? "",
			$Tags: own?.fields["$Tags"] ?? post["Tags"] ?? "",
		}
	}
	await revisions.return(undefined)
}

const idOf = (row: Row, field: string): number | undefined => {
	const value = row[field]
	return value === undefined || value === "" ? undefined : Number(value)
}

/** The owner's event, when the post has one: not a deleted user, not the Community user, and imported already. */
const ownerOf = (row: Row, lookup: Lookup): UserId | undefined =>
	row["OwnerUserId"] === undefined || row["OwnerUserId"] === COMMUNITY
		? undefined
		: (lookup.get("UserRegistered")?.get(Number(row["OwnerUserId"])) as UserId | undefined)

const call = (tag: string, seId: number, run: CommandCall["run"]): CommandCall => ({ tag, seId, run })

export const users: TableImporter = {
	table: "Users",
	rows: (dir) => sortedRows(join(dir, "Users.xml")),
	toCommand: (row) => {
		const seId = idOf(row, "Id")!
		return call(
			"UserRegistered",
			seId,
			Effect.map(
				Commands.run(ImportUser, { seId, displayName: row["DisplayName"] ?? "", at: dumpDate(row["CreationDate"]!) }),
				(done) => done.ids.user as string
			)
		)
	},
}

export const posts: TableImporter = {
	table: "Posts",
	rows: postsWithRevisions,
	toCommand: (row, lookup): CommandCall | Skip => {
		const seId = idOf(row, "Id")!
		const at = dumpDate(row["CreationDate"]!)
		const owner = ownerOf(row, lookup)
		if (row["PostTypeId"] === QUESTION)
			return call(
				"QuestionAsked",
				seId,
				Effect.map(
					Commands.run(ImportQuestion, {
						seId,
						title: row["$Title"]!,
						body: row["$Body"]!,
						tagsRaw: row["$Tags"]!,
						at,
						...(owner === undefined ? {} : { owner }),
					}),
					(done) => done.ids.question as string
				)
			)
		const parent = idOf(row, "ParentId")
		const question = parent === undefined ? undefined : (lookup.get("QuestionAsked")?.get(parent) as QuestionId | undefined)
		// The answer's question was deleted before the dump: it isn't in it.
		if (question === undefined) return { skip: "AnswerPosted" }
		return call(
			"AnswerPosted",
			seId,
			Effect.map(
				Commands.run(ImportAnswer, { seId, body: row["$Body"]!, question, at, ...(owner === undefined ? {} : { owner }) }),
				(done) => done.ids.answer as string
			)
		)
	},
}

/** Stage 1's tables, in the order rows of one instant are imported: users before their posts. */
export const importers: ReadonlyArray<TableImporter> = [users, posts]
