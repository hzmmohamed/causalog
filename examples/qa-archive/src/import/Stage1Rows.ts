/**
 * Stage 1's tables: `Users`, and `Posts` joined to their initial revisions in `PostHistory`. A post's content is
 * its first title, body and tags (revision types 1, 2 and 3, written in the same instant as the post), not the
 * `Posts` row, which holds the post as of the dump's date. `Posts` gives the structure: type, parent, owner, date.
 *
 * A post's references are resolved from the dump, never from what the import has reached, so every run of the same
 * dump appends the same events:
 * - An owner who registered after their post (accounts are merged and re-dated) is imported just before the post.
 * - An answer is imported only when its question is in the dump and older than it. An answer to a deleted question,
 *   or one older than its question (a merged question's), is skipped and counted.
 */
import { join } from "node:path"
import { Commands } from "causalog"
import { Effect } from "effect"
import type { QuestionId, UserId } from "../kit.ts"
import { ImportAnswer, ImportQuestion, ImportUser } from "../stages/1-qa/commands.ts"
import { dumpDate, readRows, type Row } from "./Rows.ts"
import { sortedRows } from "./Sorted.ts"
import type { Appended, CommandCall, Lookup, Skip, TableImporter } from "./Table.ts"
import { Stream } from "effect"

const QUESTION = "1"
const ANSWER = "2"
/** `PostHistoryTypeId`s of a post's initial title, body and tags. */
const INITIAL = { "1": "Title", "2": "Body", "3": "Tags" } as const
/** How long an unclaimed revision is kept waiting for its post: the dump writes both in the same instant. */
const WINDOW_MS = 60_000

/** The site's own user (`Id="-1"`): it owns posts whose author is gone, and stands for no one. */
const COMMUNITY = "-1"

/** A copy of `s` that holds no slice of a larger string (a whole line of the file). */
const flat = (s: string): string => Buffer.from(s, "utf8").toString("utf8")

/** Each user of the dump by `Id`: their name and registration date, for a post whose owner isn't imported yet. */
const usersOf = async (dir: string): Promise<Map<string, { readonly name: string; readonly at: string }>> => {
	const users = new Map<string, { readonly name: string; readonly at: string }>()
	await Effect.runPromise(
		Stream.runForEach(readRows(join(dir, "Users.xml")), (row) =>
			Effect.sync(() => users.set(flat(row["Id"]!), { name: flat(row["DisplayName"] ?? ""), at: flat(row["CreationDate"]!) }))
		)
	)
	return users
}

/**
 * The posts of `dir` that are questions or answers, in date order, each with:
 * - its initial revisions as `$Title`, `$Body` and `$Tags` (the `Posts` row's own values when a revision is missing);
 * - its owner's name and registration date as `$OwnerName` and `$OwnerAt`, when the owner is in the dump;
 * - for an answer, `$QuestionFirst` (`"1"`) when its question is in the dump and older than it.
 */
export async function* postsWithRevisions(dir: string): AsyncGenerator<Row> {
	const users = await usersOf(dir)
	const questions = new Map<number, number>()
	const posts = sortedRows(join(dir, "Posts.xml"), (row) => {
		if (row["PostTypeId"] === QUESTION) questions.set(Number(row["Id"]), Date.parse(`${row["CreationDate"]}Z`))
		return row["PostTypeId"] === QUESTION || row["PostTypeId"] === ANSWER
	})
	const revisions = sortedRows(join(dir, "PostHistory.xml"), (row) => (row["PostHistoryTypeId"] ?? "") in INITIAL)
	const waiting = new Map<string, { at: number; fields: Record<string, string> }>()
	let next = await revisions.next()
	for await (const post of posts) {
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
		const owner = post["OwnerUserId"] === undefined ? undefined : users.get(post["OwnerUserId"])
		const parent = post["ParentId"] === undefined ? undefined : Number(post["ParentId"])
		const asked = parent === undefined ? undefined : questions.get(parent)
		const questionFirst = asked !== undefined && (asked < now || (asked === now && parent! < Number(post["Id"])))
		yield {
			...post,
			$Title: own?.fields["$Title"] ?? post["Title"] ?? "",
			$Body: own?.fields["$Body"] ?? post["Body"] ?? "",
			$Tags: own?.fields["$Tags"] ?? post["Tags"] ?? "",
			...(owner === undefined ? {} : { $OwnerName: owner.name, $OwnerAt: owner.at }),
			...(questionFirst ? { $QuestionFirst: "1" } : {}),
		}
	}
	await revisions.return(undefined)
}

const idOf = (row: Row, field: string): number | undefined => {
	const value = row[field]
	return value === undefined || value === "" ? undefined : Number(value)
}

const importUser = (seId: number, displayName: string, at: string) =>
	Effect.map(Commands.run(ImportUser, { seId, displayName, at: dumpDate(at) }), (done): Appended => ({ tag: "UserRegistered", seId, id: done.ids.user as string }))

/**
 * The post's owner, imported first when the dump has them and the import hasn't reached their row yet; none for a
 * deleted user or the Community user.
 */
const withOwner = (row: Row, lookup: Lookup, post: (owner: UserId | undefined) => Effect.Effect<Appended, unknown, any>): CommandCall => {
	const seId = row["OwnerUserId"] === undefined || row["OwnerUserId"] === COMMUNITY ? undefined : Number(row["OwnerUserId"])
	const known = seId === undefined ? undefined : (lookup.get("UserRegistered")?.get(seId) as UserId | undefined)
	if (seId === undefined || known !== undefined || row["$OwnerAt"] === undefined) return { run: Effect.map(post(known), (a) => [a]) }
	return {
		run: Effect.gen(function* () {
			const user = yield* importUser(seId, row["$OwnerName"]!, row["$OwnerAt"]!)
			return [user, yield* post(user.id as UserId)]
		}),
	}
}

export const users: TableImporter = {
	table: "Users",
	rows: (dir) => sortedRows(join(dir, "Users.xml")),
	toCommand: (row) => {
		const seId = idOf(row, "Id")!
		return { run: Effect.map(importUser(seId, row["DisplayName"] ?? "", row["CreationDate"]!), (a) => [a]) }
	},
}

export const posts: TableImporter = {
	table: "Posts",
	rows: postsWithRevisions,
	toCommand: (row, lookup): CommandCall | Skip => {
		const seId = idOf(row, "Id")!
		const at = dumpDate(row["CreationDate"]!)
		if (row["PostTypeId"] === QUESTION)
			return withOwner(row, lookup, (owner) =>
				Effect.map(
					Commands.run(ImportQuestion, { seId, title: row["$Title"]!, body: row["$Body"]!, tagsRaw: row["$Tags"]!, at, ...(owner === undefined ? {} : { owner }) }),
					(done): Appended => ({ tag: "QuestionAsked", seId, id: done.ids.question as string })
				)
			)
		const parent = idOf(row, "ParentId")
		const question = parent === undefined || row["$QuestionFirst"] === undefined ? undefined : (lookup.get("QuestionAsked")?.get(parent) as QuestionId | undefined)
		// The question was deleted before the dump, or is younger than its answer (a merged question): left out.
		if (question === undefined) return { skip: "AnswerPosted" }
		return withOwner(row, lookup, (owner) =>
			Effect.map(
				Commands.run(ImportAnswer, { seId, body: row["$Body"]!, question, at, ...(owner === undefined ? {} : { owner }) }),
				(done): Appended => ({ tag: "AnswerPosted", seId, id: done.ids.answer as string })
			)
		)
	},
}

/** Stage 1's tables, in the order rows of one instant are imported: users before their posts. */
export const importers: ReadonlyArray<TableImporter> = [users, posts]
