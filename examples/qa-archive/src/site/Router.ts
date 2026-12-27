/**
 * The site's routes, in front of the Api on the Worker's one `fetch`: a path the site doesn't serve answers `None`,
 * and the Worker passes the request on.
 *
 *   /             the newest questions
 *   /q/:id        a question and its answers (`id` is the source site's)
 *   /tags         every tag
 *   /tags/:tag    a tag's questions
 *   /users/:id    a user's counts and posts
 *   /built        the stages
 */
import type { EventStoreReader } from "causalog/store"
import { Cause, Effect, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { escape } from "./Html.ts"
import { layout } from "./Layout.ts"
import type { Page, SiteOptions } from "./Page.ts"
import { built } from "./pages/Built.ts"
import { home } from "./pages/Home.ts"
import { question } from "./pages/Question.ts"
import { tag, tags } from "./pages/Tag.ts"
import { user } from "./pages/User.ts"

export type { SiteOptions } from "./Page.ts"

const html = (status: number, body: string) =>
	HttpServerResponse.text(body, { status, contentType: "text/html; charset=utf-8" })

const id = (s: string | undefined) => (s !== undefined && /^-?\d{1,10}$/.test(s) ? Number(s) : undefined)

/** The page a path names, if the site serves it. */
const pageOf = (path: string, options: SiteOptions) => {
	if (path === "/" || path === "") return Option.some(home(options))
	if (path === "/tags" || path === "/tags/") return Option.some(tags(options))
	if (path === "/built") return Option.some(built(options))
	const parts = path.split("/").filter((p) => p !== "")
	if (parts.length === 2 && parts[0] === "q" && id(parts[1]) !== undefined) return Option.some(question(id(parts[1])!, options))
	if (parts.length === 2 && parts[0] === "users" && id(parts[1]) !== undefined) return Option.some(user(id(parts[1])!, options))
	if (parts.length === 2 && parts[0] === "tags") {
		let name: string
		try {
			name = decodeURIComponent(parts[1]!)
		} catch {
			return Option.none()
		}
		return Option.some(tag(name, options))
	}
	return Option.none()
}

/** The site's answer to `request`, or `None` for a path it doesn't serve. A page whose queries fail answers 500. */
export const route = (request: HttpServerRequest.HttpServerRequest, options: SiteOptions) => {
	if (request.method !== "GET" && request.method !== "HEAD") return Effect.succeed(Option.none())
	const path = new URL(request.url, "http://site").pathname
	const page = pageOf(path, options)
	if (Option.isNone(page)) return Effect.succeed(Option.none())
	return (page.value as Effect.Effect<Page, unknown, EventStoreReader>).pipe(
		Effect.map((p) => Option.some(html(p.status, layout({ ...p, stage: options.stage, site: options.site })))),
		Effect.catchCause((cause) =>
			Effect.as(
				Effect.logError("the page's queries failed", cause),
				Option.some(
					html(
						500,
						layout({
							title: "Something failed",
							stage: options.stage,
							site: options.site,
							costs: [],
							body: `<h1 class="qt">The store couldn't answer this page</h1><p class="note">${escape(Cause.pretty(cause).split("\n")[0] ?? "")}</p>`,
						})
					)
				)
			)
		)
	)
}
