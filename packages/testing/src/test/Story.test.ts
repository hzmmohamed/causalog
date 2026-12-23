/**
 * `Story` (V08, second half): given a chain, when a command, then events or
 * a refusal, strict about what is not asserted; and a counterexample of
 * `Verify.model`, printed as a story and pasted into a test, fails the same
 * way.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect } from "effect"

import { Model, Rule } from "causalog"
import { Schema as S } from "effect"
import * as Story from "../Story.js"
import * as Verify from "../Verify.js"
import { commands, library, Library, loanBook, OpenLoans, options, registerMember, registry, returnBook } from "./libraryModel.js"

const book = { title: "Seeing Like a State", isbn: "978-0300078152" }

/** One book and Mary, as a chain whose named nodes are refs. */
const given = Story.make(Library).given((chain) =>
	chain
		.add("book", { tag: "BookAdded", payload: book, backlinks: {} })
		.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
)

/**
 * A command that appends two events, a book and a member, which no command of the library does: `given`'s `as`
 * names them with a record.
 */
const enrol = Model.kit(registry).Command.make("Enrol", {
	description: "Adds a book and registers its first reader.",
	offline: true,
	input: { title: S.String, isbn: S.String, name: S.String },
	emits: ["BookAdded", "MemberRegistered"],
	handle: (input, chain) =>
		chain
			.add("book", { tag: "BookAdded", payload: { title: input.title, isbn: input.isbn }, backlinks: {} })
			.add("member", { tag: "MemberRegistered", payload: { name: input.name }, backlinks: {} }),
})
const Enrolling = Model.make("Library", { events: registry, commands: [...commands, enrol], queries: [OpenLoans], rules: [] })

/** The message of the defect `effect` dies with. */
const dies = <A, E>(effect: Effect.Effect<A, E>) =>
	Effect.map(Effect.flip(Effect.sandbox(effect)), (cause) => (Cause.squash(cause) as Error).message)

const NoLoanEver = Rule.always("NoLoanEver", { over: OpenLoans, forEach: "BookAdded", holds: (open) => open === 0 })
const Broken = library([NoLoanEver], [OpenLoans])

describe("Story", () => {
	it.effect("given a chain, when commands, then their events or refusals; the model's rules hold at the end", () =>
		Effect.gen(function* () {
			const played = yield* given
				.when(loanBook, { book: Story.ref("book"), member: Story.ref("mary") })
				.then({ loan: "BookLoaned" })
				.when(loanBook, { book: Story.ref("book"), member: Story.ref("mary") })
				.refused("BookAlreadyLoaned")
				.when(returnBook, { loan: Story.ref("loan") })
				.then(["BookReturned"])
				.run()
			expect(played.steps.map((step) => step.outcome._tag)).toEqual(["Accepted", "Refused", "Accepted"])
			expect(played.events.map((event) => [event.tag, event.step])).toEqual([
				["BookAdded", undefined],
				["MemberRegistered", undefined],
				["BookLoaned", 0],
				["BookReturned", 2],
			])
			expect(played.refs.get("loan")).toBe(played.events[2]!.id)
			expect(played.broken).toEqual([])
		})
	)

	it.effect("a when with nothing asserted fails: the story is strict about unasserted events", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(given.when(loanBook, { book: Story.ref("book"), member: Story.ref("mary") }).run())
			expect(error.step).toBe(0)
			expect(error.message).toBe(
				"Library: step 1: LoanBook {book: #0, member: #0}: nothing asserted, and it appended BookLoaned"
			)
		})
	)

	it.effect("an outcome that differs from the one asserted fails at its step", () =>
		Effect.gen(function* () {
			const loan = given.when(loanBook, { book: Story.ref("book"), member: Story.ref("mary") })
			// A tag outside the command's emits, as untyped code or a story pasted from an old report could pass it.
			const wrongTag = yield* Effect.flip(loan.then(["BookReturned"] as never).run())
			expect(wrongTag.reason).toBe("LoanBook {book: #0, member: #0}: expected BookReturned, but it appended BookLoaned")
			const wrongEvents = yield* Effect.flip(loan.then(["BookLoaned", "BookLoaned"]).run())
			expect(wrongEvents.reason).toBe("LoanBook {book: #0, member: #0}: expected BookLoaned, BookLoaned, but it appended BookLoaned")
			const notRefused = yield* Effect.flip(loan.refused("BookAlreadyLoaned").run())
			expect(notRefused.reason).toBe("LoanBook {book: #0, member: #0}: expected refused BookAlreadyLoaned, but it appended BookLoaned")
			const tooFew = yield* Effect.flip(loan.then([]).run())
			expect(tooFew.reason).toBe("LoanBook {book: #0, member: #0}: expected no events, but it appended BookLoaned")
			const unknown = yield* Effect.flip(given.when(returnBook, { loan: Story.ref("loan") }).then(["BookReturned"]).run())
			expect(unknown.reason).toBe('no event named "loan"')
		})
	)

	it.effect("a rule broken after the last step fails the story, with its instance and answer", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				Story.make(Broken)
					.given((chain) => chain.add("book", { tag: "BookAdded", payload: book, backlinks: {} }).add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} }))
					.when(loanBook, { book: Story.ref("book"), member: Story.ref("mary") })
					.then({ loan: "BookLoaned" })
					.run()
			)
			expect(error.step).toBeUndefined()
			expect(error.broken).toEqual([
				{ rule: "NoLoanEver", failure: { _tag: "Always", params: { book: error.played.refs.get("book") }, answer: 1 } },
			])
			expect(error.message).toMatch(/^Library: NoLoanEver broken \(always\) at \{"book":"[a-z0-9]+"\}: 1$/)
		})
	)

	it.effect("each counterexample of Verify.model is printed as a story that, pasted into a test, fails the same way", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(Verify.model(Broken, { ...options, replicas: { ...options.replicas, schedules: 0 } }))
			const examples = error.report.counterexamples
			expect(examples.map((example) => [example.section, example.rule])).toEqual([
				["Checked", "NoLoanEver"],
				["Sampled", "NoLoanEver"],
			])
			for (const example of examples) {
				// What a reader pastes: the text, evaluated with `Story` and the model in scope.
				const pasted = new Function("Story", "Library", `return ${example.story}`)(Story, Broken) as Story.Story
				const failed = yield* Effect.flip(Story.run(pasted))
				expect(failed.step).toBeUndefined()
				const { history: _, ...failure } = example.counterexample
				expect(failed.broken).toEqual([{ rule: "NoLoanEver", failure }])
			}
			const [checked] = examples
			expect(checked!.story).toMatchSnapshot()
			expect(checked!.mermaid).toMatchSnapshot()
			expect(error.message).toContain("      story:\n        Story.make(Library)\n")
		})
	)

	it.effect("the printed story, pasted as source, type-checks and fails the same way", () =>
		Effect.gen(function* () {
			const Library = Broken
			// Pasted from the snapshot above.
			const pasted = Story.make(Library)
				.given((chain) => chain
					.add("ba1", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
					.add("mr1", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
					.add("mr2", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
				)
				.when(Library.commands.LoanBook, { book: Story.ref("ba1"), member: Story.ref("mr1") })
				.then({ bl1: "BookLoaned" })
			const failed = yield* Effect.flip(pasted.run())
			expect(failed.broken.map(({ rule, failure }) => [rule, failure._tag, (failure as { answer: unknown }).answer])).toEqual([
				["NoLoanEver", "Always", 1],
			])
		})
	)

	it.effect("#436: when takes the command, and then the tags it emits", () =>
		Effect.gen(function* () {
			const input = { book: Story.ref("book"), member: Story.ref("mary") }
			const loaned = given.when(loanBook, input).then({ loan: "BookLoaned" })
			const played = yield* loaned.run()
			expect(played.steps.map((step) => step.outcome._tag)).toEqual(["Accepted"])
			expect(played.refs.get("loan")).toBe(played.events.find((event) => event.tag === "BookLoaned")!.id)
			expect(played.broken).toEqual([])

			const returned = yield* loaned.when(returnBook, { loan: Story.ref("loan") }).then({ back: "BookReturned" }).run()
			expect(returned.steps.map((step) => step.outcome._tag)).toEqual(["Accepted", "Accepted"])
			const back = returned.events.find((event) => event.tag === "BookReturned")!
			expect(returned.refs.get("back")).toBe(back.id)
			expect(back.parents).toEqual({ loan: returned.refs.get("loan") })

			const twice = yield* Effect.flip(given.when(loanBook, input).then({ a: "BookLoaned", b: "BookLoaned" }).run())
			expect(twice).toBeInstanceOf(Story.StoryFailed)
			expect(twice.step).toBe(0)
			expect(twice.reason).toMatch(/it appended BookLoaned$/)
		})
	)

	it.effect("#436: given runs a command with its input under a name", () =>
		Effect.gen(function* () {
			const withBook = Story.make(Library).given((chain) => chain.add("book", { tag: "BookAdded", payload: book, backlinks: {} }))
			const withMary = withBook.given(registerMember, { name: "Mary" }, { as: "mary" })
			const withAli = withMary.given(registerMember, { name: "Ali" }, { as: "ali" })

			const played = yield* withAli.when(loanBook, { book: Story.ref("book"), member: Story.ref("ali") }).then({ loan: "BookLoaned" }).run()
			const ali = played.refs.get("ali")
			const mary = played.refs.get("mary")
			expect(ali).toBeDefined()
			expect(mary).toBeDefined()
			expect(ali).not.toBe(mary)
			expect(played.events.find((event) => event.id === ali)).toMatchObject({ tag: "MemberRegistered", payload: { name: "Ali" } })
			expect(played.events.find((event) => event.id === mary)).toMatchObject({ tag: "MemberRegistered", payload: { name: "Mary" } })
			const loan = played.events.find((event) => event.tag === "BookLoaned")!
			expect(played.refs.get("loan")).toBe(loan.id)
			expect(loan.parents).toEqual({ book: played.refs.get("book"), member: ali })

			const bob = yield* Effect.flip(withAli.when(loanBook, { book: Story.ref("book"), member: Story.ref("bob") }).then({ loan: "BookLoaned" }).run())
			expect(bob).toBeInstanceOf(Story.StoryFailed)
			expect(bob.reason).toBe('no event named "bob"')
		})
	)

	it.effect("#436: refused names one of the command's refusals", () =>
		Effect.gen(function* () {
			const input = { book: Story.ref("book"), member: Story.ref("mary") }
			const onLoan = given.when(loanBook, input).then({ loan: "BookLoaned" })
			const refused = yield* onLoan.when(loanBook, input).refused("BookAlreadyLoaned").run()
			expect(refused.steps.map((step) => step.outcome._tag)).toEqual(["Accepted", "Refused"])
			const second = refused.steps[1]!.outcome
			expect(second._tag === "Refused" ? second.violations.map((v) => v.errorTypeName) : []).toEqual(["BookAlreadyLoaned"])

			const notOnLoan = yield* Effect.flip(given.when(loanBook, input).refused("BookAlreadyLoaned").run())
			expect(notOnLoan).toBeInstanceOf(Story.StoryFailed)
			expect(notOnLoan.step).toBe(0)
			expect(notOnLoan.reason).toMatch(/but it appended BookLoaned$/)
		})
	)

	it.effect("#436: a counterexample prints as a story by value", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(Verify.model(Broken, { ...options, replicas: { ...options.replicas, schedules: 0 } }))
			const [first] = error.report.counterexamples
			expect(first?.rule).toBe("NoLoanEver")
			expect(first!.story).toContain(".when(Library.commands.LoanBook, ")
			expect(first!.story).not.toContain('.when("')
			// What a reader pastes, as the test of pasted stories above does.
			const pasted = new Function("Story", "Library", `return ${first!.story}`)(Story, Broken) as Story.Story
			const failed = yield* Effect.flip(Story.run(pasted))
			expect(failed.step).toBeUndefined()
			const { history: _, ...failure } = first!.counterexample
			expect(failed.broken).toEqual([{ rule: "NoLoanEver", failure }])
		})
	)
	it("when and given take a command of the model, not its name", () => {
		const input = { book: Story.ref("book"), member: Story.ref("mary") }
		expect(() => given.when("LoanBook" as never, input as never)).toThrow(
			'Story.when: takes a command of the model (Library.commands.LoanBook), not "LoanBook"'
		)
		expect(() => given.given("RegisterMember" as never, { name: "Ali" } as never, { as: "ali" })).toThrow(
			'Story.given: takes a command of the model (Library.commands.RegisterMember), not "RegisterMember"'
		)
		// A definition the model does not hold, though it has the name of one of its commands.
		expect(() => given.when(Enrolling.commands.Enrol as never, input as never)).toThrow(
			"Story.when: Enrol is not a command of Library; pass Library.commands.Enrol"
		)
	})

	it.effect("refused holds the names it is given: none, or another, fails a refused step", () =>
		Effect.gen(function* () {
			const input = { book: Story.ref("book"), member: Story.ref("mary") }
			const again = given.when(loanBook, input).then({ loan: "BookLoaned" }).when(loanBook, input)
			const none = yield* Effect.flip(again.refused().run())
			expect(none.step).toBe(1)
			expect(none.reason).toBe("LoanBook {book: #0, member: #0}: expected refused (no requirement named), but it refused BookAlreadyLoaned")
			// A name outside the command's refusals, as untyped code could pass it.
			const other = yield* Effect.flip(again.refused("LoanAlreadyReturned" as never).run())
			expect(other.reason).toBe(
				"LoanBook {book: #0, member: #0}: expected refused LoanAlreadyReturned, but it refused BookAlreadyLoaned"
			)
		})
	)

	it.effect("given's as takes a record from the command's names of its events to refs", () =>
		Effect.gen(function* () {
			const enrolled = Story.make(Enrolling).given(
				enrol,
				{ title: book.title, isbn: book.isbn, name: "Mary" },
				{ as: { book: "shelved", member: "reader" } }
			)
			const played = yield* enrolled
				.when(loanBook, { book: Story.ref("shelved"), member: Story.ref("reader") })
				.then({ loan: "BookLoaned" })
				.run()
			const shelved = played.events.find((event) => event.tag === "BookAdded")!
			const reader = played.events.find((event) => event.tag === "MemberRegistered")!
			expect(played.refs.get("shelved")).toBe(shelved.id)
			expect(played.refs.get("reader")).toBe(reader.id)
			expect(played.events.find((event) => event.tag === "BookLoaned")!.parents).toEqual({ book: shelved.id, member: reader.id })

			// One name for two events, or a name the chain does not give, stops the story.
			const one = Story.make(Enrolling).given(enrol, { title: book.title, isbn: book.isbn, name: "Mary" }, { as: "both" })
			expect(yield* dies(Story.play(one))).toBe('Story: given Enrol: as "both" names one event, but it appended 2; name them with a record')
			const stray = Story.make(Enrolling).given(enrol, { title: book.title, isbn: book.isbn, name: "Mary" }, { as: { shelf: "x" } as never })
			expect(yield* dies(Story.play(stray))).toBe('Story: given Enrol: its chain names no event "shelf" (it names book, member)')
		})
	)

	it.effect("a given by command that is refused stops the story", () =>
		Effect.gen(function* () {
			const input = { book: Story.ref("book"), member: Story.ref("mary") }
			const twice = given.given(loanBook, input).given(loanBook, input)
			expect(yield* dies(Story.play(twice))).toBe("Story: given LoanBook: refused BookAlreadyLoaned")
		})
	)

	it("a story with a given by command prints it by value", () => {
		const story = Story.make(Library)
			.given(registerMember, { name: "Mary" }, { as: "mary" })
			.when(registerMember, { name: "Ali" })
			.then(["MemberRegistered"])
		expect(Story.render(story)).toBe(
			[
				"Story.make(Library)",
				'\t.given(Library.commands.RegisterMember, { name: "Mary" }, { as: "mary" })',
				'\t.when(Library.commands.RegisterMember, { name: "Ali" })',
				'\t.then(["MemberRegistered"])',
			].join("\n")
		)
	})
	// Live, so the clock is the real one: the given's ids come from logical time 0, not from the time it ran.
	it.live("a given by command runs at logical time 0: the same given gets the same id, the chain's", () =>
		Effect.gen(function* () {
			const byCommand = Story.make(Library).given(registerMember, { name: "Mary" }, { as: "mary" })
			const first = yield* Story.play(byCommand)
			yield* Effect.sleep("5 millis")
			const second = yield* Story.play(byCommand)
			const chained = yield* Story.play(
				Story.make(Library).given((chain) => chain.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} }))
			)
			expect(first.refs.get("mary")).toBeDefined()
			expect(second.refs.get("mary")).toBe(first.refs.get("mary"))
			expect(chained.refs.get("mary")).toBe(first.refs.get("mary"))
		})
	)

	it.effect("two givens of the same event append it once, and a second name for it stops the story", () =>
		Effect.gen(function* () {
			const twice = Story.make(Library)
				.given(registerMember, { name: "Mary" }, { as: "m1" })
				.given(registerMember, { name: "Mary" }, { as: "m2" })
			expect(yield* dies(Story.play(twice))).toBe(
				'Story: given 2 (RegisterMember): "m2" would name the event "m1" already names (given 1 (RegisterMember)): every given runs at logical time 0, so givens that append the same event append it once, whatever their commands; change this given\'s input, or name it "m1" here'
			)
			// After a chain given of the same event, too, and with another command appending it.
			const afterChain = given.given(registerMember, { name: "Mary" }, { as: "mary2" })
			expect(yield* dies(Story.play(afterChain))).toMatch(/^Story: given 2 \(RegisterMember\): "mary2" would name the event "mary" already names \(given 1 \(a chain\)\): /)
			const otherCommand = Story.make(Enrolling)
				.given(registerMember, { name: "Mary" }, { as: "mary" })
				.given(enrol, { title: book.title, isbn: book.isbn, name: "Mary" }, { as: { book: "b", member: "reader" } })
			expect(yield* dies(Story.play(otherCommand))).toMatch(/^Story: given 2 \(Enrol\): "reader" would name the event "mary" already names /)
			// Naming it with the earlier name, or not at all, binds nothing new: the store holds one Mary either way.
			const same = yield* Story.play(given.given(registerMember, { name: "Mary" }, { as: "mary" }).given(registerMember, { name: "Mary" }))
			expect(same.events.filter((event) => event.tag === "MemberRegistered")).toHaveLength(1)
		})
	)

	it.effect("a chain given is held to the same names: no second name for an event, no name for two", () =>
		Effect.gen(function* () {
			const mary = { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} } as const
			const ali = { tag: "MemberRegistered", payload: { name: "Ali" }, backlinks: {} } as const
			const renamed = Story.make(Library)
				.given(registerMember, { name: "Mary" }, { as: "m1" })
				.given((chain) => chain.add("m2", mary))
			expect(yield* dies(Story.play(renamed))).toMatch(
				/^Story: given 2 \(a chain\): "m2" would name the event "m1" already names \(given 1 \(RegisterMember\)\): /
			)
			const chainTwice = Story.make(Library)
				.given((chain) => chain.add("m1", mary))
				.given((chain) => chain.add("m2", mary))
			expect(yield* dies(Story.play(chainTwice))).toMatch(/^Story: given 2 \(a chain\): "m2" would name the event "m1" already names \(given 1 \(a chain\)\): /)
			const reused = Story.make(Library).given((chain) => chain.add("m", mary)).given((chain) => chain.add("m", ali))
			expect(yield* dies(Story.play(reused))).toBe(
				'Story: given 2 (a chain): "m" already names another event (given 1 (a chain)); give this one another name'
			)
		})
	)

	it.effect("a name given twice by command, to different events, stops the story", () =>
		Effect.gen(function* () {
			const reused = Story.make(Library)
				.given(registerMember, { name: "Mary" }, { as: "m" })
				.given(registerMember, { name: "Ali" }, { as: "m" })
			expect(yield* dies(Story.play(reused))).toBe(
				'Story: given 2 (RegisterMember): "m" already names another event (given 1 (RegisterMember)); give this one another name'
			)
		})
	)

	it.effect("a when with a given's command and input appends nothing new, and the failure names the given", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				Story.make(Library)
					.given(registerMember, { name: "Mary" }, { as: "m1" })
					.when(registerMember, { name: "Mary" })
					.then(["MemberRegistered"])
					.run()
			)
			expect(error.step).toBe(0)
			expect(error.reason).toBe(
				'RegisterMember {name: "Mary"}: expected MemberRegistered, but it appended no events (its events are the ones given 1 (RegisterMember) appended: this when ran at logical time 0, as every given does, so the same command with the same input appends the same events, which the store holds once; change this input, or the given\'s)'
			)
			// Another input appends its own event, and no cause is added to a mismatch that is not this one.
			const other = yield* Effect.flip(
				Story.make(Library).given(registerMember, { name: "Mary" }, { as: "m1" }).when(registerMember, { name: "Ali" }).then([]).run()
			)
			expect(other.reason).toBe('RegisterMember {name: "Ali"}: expected no events, but it appended MemberRegistered')
		})
	)

	it.effect.fails("#367: a played story's events carry their backlinks", () =>
		Effect.gen(function* () {
			const played = yield* given
				.when(loanBook, { book: Story.ref("book"), member: Story.ref("mary") })
				.then({ loan: "BookLoaned" })
				.when(returnBook, { loan: Story.ref("loan") })
				.then(["BookReturned"])
				.run()
			const byTag = (tag: string) => played.events.find((event) => event.tag === tag)!
			const book = played.refs.get("book")
			const mary = played.refs.get("mary")
			const loan = played.refs.get("loan")
			// @ts-expect-error #367: not built yet
			expect(byTag("BookLoaned").backlinks).toEqual({ book, member: mary })
			// @ts-expect-error #367: not built yet
			expect(byTag("BookReturned").backlinks).toEqual({ loan })
			// @ts-expect-error #367: not built yet
			expect(byTag("BookAdded").backlinks).toEqual({})
			expect(played.events.filter((event) => Object.hasOwn(event, "parents")).map((event) => event.tag)).toEqual([])
		})
	)
})
