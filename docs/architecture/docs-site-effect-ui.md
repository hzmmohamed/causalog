# The docs site and Effect UI

**Date:** 2026-12-21. **Status:** research and design for the owner; a map to decide from, with a
recommendation (section 9) and the open decision DR-81 in the register. Nothing in the library or the site was
migrated. The one code change on this branch is the search shortcut fix of section 7.1, in its own commit.

**How it was produced.** Effect UI was read in its published source, `effect@4.2.1` as installed in this
workspace (`node_modules/.pnpm/effect@4.2.1/node_modules/effect/src/ui/`, written `UI/` below), not from search
snippets. The other projects were read in their repositories, READMEs, `package.json` files and npm registry
metadata, on 2026-12-21. The site was built and measured on the author's machine (section 6), and the search
fault was reproduced in Chromium against both the local build and the deployed site (section 7.1). Every external
source is listed in section 11 and cited by its number, as [S3].

**Marks.** *Measured* = run here, numbers in section 6. *Read* = read in the source or page cited. *Inference* =
the author's reasoning, not stated by any source.

**Fetched for this study** (the link was metered): npm registry JSON for about twenty packages, GitHub API reads
(READMEs, single files, commit lists) of the repositories in section 11, and four web pages. Nothing was cloned or
installed from the network; the bundle measurements used the `effect` and `vite` already in the workspace,
through a throwaway prototype in a scratch directory that is not part of this branch.

---

## 1. Summary

- **Effect UI exists and is installed already.** `effect` 4.2.0 (2026-12-02) added `effect/ui`, `effect/ui/html`
  and `effect/ui/kit`; this repository pins `effect` 4.2.1, so the library is in `node_modules` today
  [S1, S2]. Every module is marked `@stability experimental`, and the release note says the API "may change in
  minor releases" [S1]. Its source took 186 commits in its first three weeks in the monorepo [S4].
- **Search was not broken by configuration.** The index builds (220 sections from 46 of the 48 pages) and the box opens on
  a US layout. Ctrl+K does nothing when Caps Lock is on or a non-Latin layout is active (Arabic, Russian,
  Greek…), because VitePress matches `event.key === "k"` exactly [S30]. A 25-line theme fix on this branch
  matches the physical key as well (section 7.1). Effect UI's own `HtmlKeyboard.shortcuts` has the same blind
  spot (it compares `key` too), so a migration would not have fixed it.
- **Recommendation: option (a), islands inside VitePress, starting with the live demo.** It gives the reader
  the thing that matters (the demo's screen written in the same Effect style as the library, reading
  `@causalog/atom` atoms) at a measured cost of about +130 KiB minified (+40 KiB gzip) on one lazily loaded page,
  and it can be undone by deleting a directory. A full move to an Effect UI site (option c) or to Stato
  (option b) costs weeks, loses VitePress features the guide depends on (40 snippet includes, containers,
  syntax highlighting), raises every page's script floor, and bets the whole site on an experimental API.
- **Search design: an Effect `Search` service over MiniSearch, fed by the same build that writes `llms.txt`**,
  with one record per API declaration, identifier-aware tokens, and the vocabulary table's retired words mapped to
  their replacements. It runs on the main thread (a Web Worker is unnecessary at this size); semantic search is a
  later, optional mode (section 7.5).

## 2. The site today

| What | Value | How known |
|---|---|---|
| Generator | VitePress 1.6.4 (latest stable; 2.0 is at alpha 21) | `package.json`; npm [S31] |
| Pages | 23 written pages, 25 generated reference pages, 49 HTML files | `docs-site/`, *measured* |
| Words | about 25,700 in written pages | `wc -w`, *measured* |
| Theme | 2,771 lines (Vue, CSS, TypeScript) under `docs-site/.vitepress/theme/` | *measured* |
| VitePress-only Markdown in use | 40 `<<<` snippet includes, 1 `::: tip` container, 38 lines of raw HTML, 2 `<ClientOnly>`, 2 demo components; 41 code fences (`ts`, `sh`, `text`, `md`) highlighted by Shiki | `grep` over `docs-site/`, *measured* |
| Agents' copies | `llms.txt`, `llms-full.txt`, one `.md` per page (`docs-site/.vitepress/llms.ts`) | read |
| Deploy | GitHub Pages, static, base `/causalog/` (`.github/workflows/pages.yml`) | read |
| Search | VitePress `local` provider (MiniSearch) | `config.mts` |

The guide's code is included from type-checked, tested example files (`<<< @/…` with regions,
`docs-site/contributing.md`). That property ("the guide's code is included and run") is the most valuable thing the
current setup has, and any option must keep it.

## 3. What Effect UI is, read in its source

Effect UI is an Elm-style component library: a component is a value with Schemas for its props, Model, messages
and events, plus pure `init`, `update` and `view`; side effects are `Command`s run in the instance's own Scope
(`UI/Component.ts`, module doc). Views are plain trees built with `h` (`UI/View.ts`), rendered by a virtual DOM
bounded by components (`UI/Renderer.ts`). The parts that matter for a docs site:

| Module | What it does | Relevance |
|---|---|---|
| `effect/ui/html` `BrowserHost.mount` | Mounts a component tree into any element of a page, as a Layer | An island inside a VitePress page |
| `UiAtom.share` | Turns an `effect/reactivity` Atom into a provider components `reads` and re-render on | `@causalog/atom`'s query atoms plug in with no adapter (section 5.2) |
| `Mount.make` | Work an element starts with its node (a canvas, a measured box), with its args as a Stream | The DAG drawing of the static demo |
| `HtmlServer.renderToHtml`, `HtmlHydrate` | Server rendering and hydration of the root or of a sub-root | Prerendered islands |
| `effect/ui/html/HtmlServerVite` | Vite plugin: renders in `vite dev`, prerenders the listed paths in `vite build`, writes `<path>.html` and `404.html`; without `serverOutDir` the output is static | Option (c) |
| `effect/ui/html/MarkdownVite` | Compiles `.md` at build time to document data; frontmatter checked by a Schema; "islands" (`::Name`) typed by Schemas; CommonMark **without raw HTML** plus GFM tables; anything outside that fails the build | Option (c) content; also why migration is not mechanical |
| `effect/ui/kit` | Headless widgets: Dialog, Combobox, Tabs, Accordion, Typeahead and others | A search box, tabs for code groups |
| `effect/ui/testing` | Stories and scenes that drive a component without a DOM | Tests for demo screens |

Notes from the source that weigh on the options:

- `Markdown`'s default `CodeBlock` view renders `<pre><code>` with no highlighting (`UI/html/Markdown.ts:810`);
  highlighting is the site's job (Stato brings Shiki for it [S8]).
- `HtmlServerVite` documents its own gotchas: a relative `base` breaks assets on nested pages, `vite build --watch`
  is unsupported, and the server entry must import in Node at build time (`UI/html/HtmlServerVite.ts`).
- `HtmlKeyboard.shortcuts` matches `key === payload.key` (`UI/html/internal/keys.ts:26`), the same comparison that
  breaks VitePress's Ctrl+K on non-Latin layouts. The payload does carry `code` (`UI/html/Html.ts:337`), so a
  hand-written handler can do better.
- No search module exists in `effect/ui` [S4].

**Status.** The 4.2.0 release note: "Its API is unstable and may change in minor releases" [S1]. The launch page:
"still experimental" [S5]; the blog post calls it a "public preview" [S6]. The move into the monorepo
(PR #11180, merged 2026-12-01) said `@stability unstable`; today's source says `@stability experimental` [S3].
The earlier preview repository, `Effect-TS/ui`, is archived and was never published to npm [S3]. Because it ships
inside `effect`, its version is `effect`'s: there is no separate package to pin, and an `effect` minor upgrade
(which the library itself needs) may change UI APIs at the same time. `@causalog/atom` is already in that
position with `effect/reactivity` (its README, "Stability").

## 4. The options

### 4.1 Compared

| | (a) VitePress + Effect UI islands | (b) Stato | (c) Static Effect UI site (`HtmlServerVite`) | (d) Others: Astro Effect UI, Effectpress, `@effect/docgen` |
|---|---|---|---|---|
| What changes | The demo pages' Vue components become Effect UI components mounted by a thin wrapper | The whole site moves to another generator | The whole site is rewritten as an Effect UI app, prerendered | The whole site moves |
| Guide content | Untouched | Ported to Stato's Markdown (mdast) | Ported to `MarkdownVite`'s subset, or a custom pipeline | Ported |
| `<<<` snippet includes (40) | Kept | Unknown; not in its README [S8] | Rebuilt by hand (a Vite plugin that inlines regions) | Varies |
| Syntax highlighting | Kept (Shiki) | Shiki [S8] | To add (Shiki at build time) | Varies |
| Search | Kept; improved per section 7 | Built in, sharded, Effect-written [S9] | To build (section 7) | Orama (Effectpress) [S16], Lunr via Jekyll (docgen) [S15] |
| API reference | Kept (`scripts/docs-site.ts`) | Generated from code: Schemas, HttpApi, RPC, TypeScript via docgen [S8] | Kept as generated Markdown, or rebuilt | docgen: per-module Markdown for Jekyll [S15] |
| `llms.txt` and `.md` copies | Kept | Built in [S8] | To port (`llms.ts` is VitePress-hook code) | — |
| JS on a plain page | Unchanged: 169 KiB min / 61 KiB gzip | Islands only [S8]; not measured | Effect + UI to hydrate: at least 269 KiB min / 77 KiB gzip (section 6) | — |
| Maturity of what we depend on | VitePress stable; Effect UI experimental, confined to two pages | One author, 2 weeks old, 1 star, exact pins on `effect` 4.2.1 and Vite 8.3.8 [S7] | Effect UI experimental across the whole site | Effectpress: Foldkit, not Effect UI, npm placeholder only [S16]; Astro Effect UI: experiment [S12] |
| Cost to adopt | Days (one demo); undo by deleting a directory | Weeks; a second migration if Stato stalls | Weeks to a month or more (section 6.4) | Weeks |

### 4.2 (a) Keep VitePress, mount Effect UI islands

A VitePress page keeps its Markdown and drops an element for the island; a small Vue wrapper (`onMounted`) runs
`Layer.launch(BrowserHost.mount(App, props, element))` and interrupts the fibre on `onBeforeUnmount`. The island
is loaded with `defineAsyncComponent`, exactly as `LiveDemo.vue` and `Demo.vue` are today
(`docs-site/.vitepress/theme/index.ts`), so nothing reaches the server render. A prerendered island
(`HtmlServer.renderToHtml` at build time, `HtmlHydrate` on a sub-root, as Stato does for its search root [S8]) is
possible later; for the demos it buys little, since they need their runtime before they show anything useful.

Pros:
- The reader-facing gain (section 5) lands where it matters, on the two demo pages.
- The guide, its included code, search, `llms.txt`, the reference generator and the deploy stay as they are.
- The experimental dependency is confined: if an `effect` minor breaks the UI API, two pages need work, and the
  Vue screens in git history are a fallback.
- No new build tool: Vite already builds the theme; `effect/ui` needs no plugin for client-only islands.

Cons:
- Two UI stacks on one site (Vue for the theme, Effect UI for the demos). Contributors read both.
- Vue still ships on every page, so the demo pays for Effect UI on top of it (+130 KiB min, section 6).
- The VitePress theme is Vue; any island that must sit in the chrome (a search box) needs a Vue shell around it.
- VitePress itself: 1.6.4 is from 2025-08 and 2.0 is still alpha [S31]. Not urgent, but the site is on a line
  that is between majors.

### 4.3 (b) Stato

Stato is "a documentation framework with first-class Effect support": Markdown guides plus references generated
from Effect Schemas, HttpApi (with OpenAPI), RPC (OpenRPC), Config Schemas and TypeScript libraries, rendered with
Effect UI components into a static site [S7, S8]. It renders each page with `HtmlServer.renderToHtml` through
its own Vite plugin (not `HtmlServerVite`) and hydrates only islands: the search root and the API explorers [S8].
Search is built in: a custom engine (`@stato/search`) that indexes titles, headings, body text and declared
fields and symbols, ranks titles and headings first, requires every query term, suggests close spellings, and
fetches a manifest plus only the shards it needs [S9]. It also writes `llms.txt` and per-page Markdown, and has a
"bring an existing site" path from Starlight [S8].

Pros:
- The closest thing to "docs that eat Effect's dog food": the reference is generated from the same Schemas the
  library exports; an `HttpApi` explorer would suit `@causalog/api`.
- Search that is already API-aware and sharded.
- Island hydration by design, so plain pages stay light (not measured here).

Cons:
- **Maturity.** One author; repository created 2026-12-05, 47 commits, last commit 2026-12-14, 1 star; eleven npm
  releases 0.1.0–0.1.10 in four days, none since 2026-12-08 [S7]. A docs site is a multi-year commitment.
- Exact pins on `effect` 4.2.1 and Vite 8.3.8, and Node ^24.15 [S7]: the library could not take an `effect` minor
  until Stato does.
- Its reference model is Schema- and HttpApi-centred. causalog's reference is an API report per entry point plus
  two specs (`scripts/docs-site.ts`); what Stato would generate for `Model.make`, `Command.make` or the query kit is
  untested.
- Snippet includes from tested files, the guide's strongest property, are not documented [S8].
- A full migration (content, theme, deploy) before knowing whether the project lasts.

Verdict: watch it; take ideas from its search (section 7); do not migrate now.

### 4.4 (c) A static, prerendered Effect UI site

`HtmlServerVite.plugin({ entry })` builds the client, builds the server entry, requests each path the entry's
`prerender` export lists, and writes static HTML; with no `serverOutDir` there is no server at all
(`UI/html/HtmlServerVite.ts`). Two public sites do this:

- **pleat's docs.** The repository named in the brief, `ArthurMynl/pleat`, is a fork; the upstream is
  `Manzanita-Research/pleat` [S10]. Pleat is a typed CSS-in-TS library for Effect UI, not a docs tool. Its `site/`
  prerenders 8 pages with `HtmlServerVite` and `serverOutDir`, hydrates the whole root, uses `BrowserRouter` for
  client navigation and ships the UI devtools in production. It is built on a pre-release snapshot of `@effect/ui`
  with `effect` 4.1.7, so it would need porting to 4.2's import paths. No search [S10].
- **hafeed.tech.** A personal site (AGPL-3.0), about 30 commits, `effect` 4.2.0 with `HtmlServerVite` and no
  `serverOutDir`, so purely static; a post-build script writes `<path>/index.html`, Markdown copies, `llms.txt`
  and a sitemap. Articles are parsed by its own code, not `MarkdownVite`. Full hydration from a `#state` JSON
  script. No search [S11].

Pros:
- One stack: the site, its demos and its search are all Effect, all Schemas, all testable with
  `effect/ui/testing`.
- Typed frontmatter and typed Markdown islands (`MarkdownVite`), which would catch a broken demo embed at build.
- Full control of the page model; no Vue.

Cons:
- **Everything VitePress gives is rebuilt by hand**: layout, sidebar, nav, dark mode, outline, prev/next, edit
  links, 404, code highlighting, copy buttons, snippet includes with regions, search, `llms.txt` hooks.
- **`MarkdownVite` rejects raw HTML** and anything outside CommonMark + GFM (`UI/html/Markdown.ts`, module doc);
  the 38 raw-HTML lines, the `::: tip` container and the 40 `<<<` includes must each be re-expressed.
- **Heavier plain pages.** Hydrating a page needs Effect and the UI runtime: a one-button island already costs
  269 KiB min / 77 KiB gzip, against 169 KiB / 61 KiB for a whole VitePress page today (section 6). Pages could
  skip hydration and ship no script, but then the sidebar, search and theme switch need another plan.
- The whole site rides the experimental API; an `effect` minor can break every page.
- Neither example has search, and neither documents its output size.

### 4.5 (d) The other leads

- **effect-ui.com** is an unofficial directory generated from the awesome list (83 projects); no search [S13].
- **ui.effect.website** is the official launch page; its source is `examples/ui/launch` in the monorepo [S5].
- **awesome-effect-ui** lists Stato as the only docs framework; for static or island rendering it lists the
  Alchemy Effect UI guide, Astro Effect UI (islands in Astro), an `effect-ui-vite` starter and elianiva.com
  (islands hydrated when visible or idle); no search library [S12].
- **storybook-effect-ui** is a Storybook 11 framework that builds stories from `effect/ui/testing` cases: 4 commits,
  0 stars, `@makhbeth/storybook-effect-ui` 0.2.0 of 2026-12-18 [S14]. Useful for documenting components, not a
  docs site; causalog has no component library to document.
- **`@effect/docgen`** 4.2.1, versioned with `effect`, supports Effect 4; it writes Markdown for a Jekyll
  just-the-docs site (`remote_theme`, Lunr search through `enableSearch`) and type-checks and runs `@example`
  blocks [S15]. The example-checking is the part worth having; causalog already checks its examples
  (`pnpm docs:examples`), and its reference comes from API reports, so docgen would replace working code with a
  Jekyll dependency. Not recommended.
- **Effectpress** ("the Effect docs framework") is built on Foldkit, not Effect UI, with `effect` 4.0.0-beta.102,
  Orama search behind an Effect interface, and only a 0.0.0 placeholder on npm [S16]. Not usable.
- **Astro Effect UI** renders Effect UI components and hydrated islands inside Astro [S12]. It is the same shape as
  option (a) with Astro in VitePress's place: a second migration for no reader gain.

## 5. What the reader gains

### 5.1 The live demo as a case study

The live demo already separates its runtime from its screen. `examples/company/src/live/` is plain Effect with no
Vue in it: `Network.ts` (342 lines) builds the devices, hub and background sync; `Views.ts` (242 lines) turns a
`NetworkState` into the rows and text each pane prints; `Session.ts` (88 lines) is a **promise bridge** so a Vue
page can drive it without Effect: `startSession(onState)` runs the network in a Scope it made with
`Scope.makeUnsafe()`, forks a fibre that pushes every `SubscriptionRef` change into a callback, and wraps each
command in `Effect.runPromise`. The Vue side (`docs-site/.vitepress/theme/live/`, 592 lines of Vue and 402 of
CSS) then keeps its own copies of that state in `shallowRef`s, guards against stale sessions with a generation
counter, and converts failures to strings (`LiveDemo.vue`, `build`, `act`).

With Effect UI the bridge goes away:

- The network becomes a Layer the island's root requires; its state is a `SubscriptionRef` read through
  `Subscription`, or an Atom shared with `UiAtom.share`.
- Each button sends a message; `update` returns a `Command` that runs `network.run(device, command, input)`;
  `h.isRunning(Command)` replaces the hand-kept `busy` flag (`UI/Component.ts`, module example).
- The stale-session guard disappears: each instance runs its Commands in its own Scope (`UI/Component.ts`), so a
  rebuild that remounts the screen with a new key drops the old session's answers with it (*inference* from the
  module docs; to confirm in phase 2).
- `Views.ts` stays as it is: its functions already return plain data, which is what a `view` consumes.

What the reader sees is the point: the screen's source reads like the library's own examples. A reader who opens
the demo's code finds `Command`, `Layer`, `Schema` and `Stream`, the same words as the guide, not Vue refs around
promises. The demo becomes a worked answer to "how do I put a causalog model behind a UI", which today the docs
answer only with `@causalog/atom`'s README.

### 5.2 `@causalog/atom` gets a first-class binding

`@causalog/atom` provides `QueryAtom.make` (a query's live answer, with `frontier`, `pendingLocal` and
`provisional`) and `CommandAtom.make`, on `effect/reactivity`; its README says "framework bindings (React, Vue)
are the application's". `UiAtom.share(atom, { name, schema? })` turns exactly such an Atom into a provider a
component lists in `reads`, re-rendering when it changes and writing it through a silent Command
(`UI/UiAtom.ts`). So an Effect UI island can show a query's answer and its provisional badge, and run a command,
with no glue code: the binding the atom package leaves to applications already exists in `effect`.

That makes a natural demo of section "Offline answers" of the guide (`docs-site/guide/offline.md`): a small island
with two devices, a query atom on each, showing `provisional` flip as sync acknowledges events. Today that page
explains it in prose.

### 5.3 Examples that run, and docs that eat their own dog food

- **Runnable snippets.** The guide's snippets come from tested files. An island can run those same files in the
  page (the static demo already does this with `Demo.vue`), so "try it" uses the code the reader just read.
- **One style.** Effect UI's model (Schemas for messages, pure `update`, Commands for effects, Layers for services)
  mirrors causalog's (Schemas for events, pure folds, commands that check requirements, Layers for stores). A reader
  learning one learns the other's shape.
- **Testable demos.** `effect/ui/testing` drives a component without a DOM, so a demo screen can have the same kind
  of tests the library has; the Vue screens have none today.

Counterpoints, so the gain is not overstated:
- Most readers come for the guide and the reference; Effect UI changes neither in option (a).
- A reader who does not use Effect UI may find Vue easier to read than Elm-style updates. The demos show causalog,
  and the UI style is secondary.
- The UI API may change under the demos; their code is then a moving example.

## 6. Performance and cost

### 6.1 Measurements

All on the author's machine, 2026-12-21, Node 24.22, `effect` 4.2.1, Vite 5.4.21 (VitePress's), minified,
production condition. Sizes in KiB (1024 bytes); gzip at Node's default level.

| What | min | gzip | Notes |
|---|---|---|---|
| A plain page today (guide, home, demo shell): every script it preloads | 169 | 61 | `framework` (Vue) 115, theme 53, app, page chunk |
| Site CSS | 130 | 23 | one file |
| Search box, loaded on first open | 62 | 21 | `VPLocalSearchBox` |
| Search index, loaded on first open | 289 | 68 | 220 sections from 48 pages |
| Live demo runtime, loaded on mount | 937 | 313 | `LiveDemo`, `Company`, `Session`, `Views` and helpers |
| … plus the unsafe model when switched | +138 | +51 | `Checks` |
| Effect baseline (Effect, Schema, Stream, SubscriptionRef) | 142 | 39 | prototype, Vite library build |
| Minimal Effect UI island (one counter, `BrowserHost.mount`) | 269 | 77 | prototype; type-checked |
| Live runtime alone, bundled the same way | 1,360 | 368 | prototype |
| Live runtime + Effect UI host and one component | 1,509 | 412 | **+149 min, +44 gzip** |
| Same pair with esbuild | 1,763 → 1,869 | 592 → 631 | +106 min, +39 gzip; esbuild shakes less |
| `pnpm docs:build` (reference generation and VitePress) | 9.1 s | | three runs: 9.12, 9.25, 9.07 s |

The prototype bundles are larger than the site's chunks because a library build keeps more than VitePress's app
build does; the **differences** are the numbers to use. Effect UI's host and renderer add about 110–150 KiB minified
(40–44 KiB gzip) to a page that already loads Effect. Replacing the Vue demo screens removes about 19 KiB
(`LiveDemo` chunk) but not Vue, which the theme needs. Net for option (a) on the live page: about **+130 KiB min,
+40 KiB gzip, roughly +14 %** on a chunk that already loads lazily and only on that page. A real screen uses more
of `effect/ui` than one button (kit widgets, `Subscription`, `UiAtom`), so read this as a lower bound.

### 6.2 Hydration and prerendering

- **(a)** Islands are client-only today, so there is nothing to hydrate: the demo shows a placeholder until its
  runtime arrives, as it does now. Prerendering an island's first frame (`HtmlServer.renderToHtml` in a VitePress
  build hook, `HtmlHydrate` on the element) is possible, but the server would have to run the network to render
  real rows; a static "loading" frame is enough.
- **(c)** Every page is prerendered HTML plus a `#state` script with its Model; the client decodes the Model with
  its Schema and adopts the server's nodes (`UI/html/HtmlHydrate.ts`; hafeed.tech's README [S11]). Interactivity
  costs the Effect UI floor (269 KiB min / 77 KiB gzip, above) on every page, against VitePress's 169 / 61 with
  Vue. Islands-only hydration (Stato's way [S8], or elianiva.com's on-visible islands [S12]) avoids that, at the
  price of writing the page chrome without the framework.
- Build time is not a concern for any option at this size (9 s today); an Effect UI prerender of ~50 pages
  would be the same order (*inference*).

### 6.3 Maintenance risk

| Dependency | Age | Versioning | Risk |
|---|---|---|---|
| `effect/ui` | public since `effect` 4.2.0, 2026-12-02 | Ships inside `effect`; "may change in minor releases" [S1] | High churn (186 commits in three weeks [S4]); breaks arrive with the `effect` minors the library must take anyway |
| VitePress | 1.x since 2023; 1.6.4 of 2025-08 | Semver; 2.0 alpha since 2025 | Low for 1.x; a 2.0 upgrade some day |
| Stato | 16 days | 0.1.x, exact pins | Very high: single author, quiet since 2026-12-14 [S7] |
| MiniSearch | mature, 7.2.0 of 2025-09 | Semver | Low; few releases, stable API [S21] |

### 6.4 What a migration would cost (*inference*)

| Work | (a) live demo island | (c) whole site |
|---|---|---|
| Screens | Rewrite 5 Vue files (592 lines) as components; keep `Views.ts`, `Network.ts`; drop `Session.ts`'s bridge | Same, plus the static demo (≈800 lines of Vue) |
| Layout and chrome | none | Nav, sidebar, outline, dark mode, 404, prev/next, copy buttons: new |
| Content | none | 23 pages through `MarkdownVite` or a custom pipeline; 40 snippet includes, 38 raw-HTML lines, containers |
| Search, `llms.txt`, reference | none | Port `llms.ts`, the reference pages, build search |
| Estimate | 2–4 days | 3–6 weeks |

## 7. Search

### 7.1 Why Ctrl+K gave nothing

**Checked:** `docs-site/.vitepress/config.mts` sets `search: { provider: "local" }`, which is correct. The build
emits the index (`@localSearchIndexroot.*.js`, 289 KiB, 220 sections across 46 of the 48 pages) and the box. In
Chromium, Ctrl+K on a US layout opens the box and `backlinks` returns eight results, on the local build and on the
deployed site alike.

**Cause:** VitePress opens local search with `onKeyStroke('k', e => e.ctrlKey || e.metaKey …)` in
`VPNavBarSearch.vue` [S30]. `onKeyStroke` compares `event.key` with `"k"`. That fails silently:

| Ctrl + the K key with | `event.key` | Opens before the fix | After |
|---|---|---|---|
| US layout | `k` | yes | yes |
| Caps Lock on, or Shift | `K` | **no** | yes |
| Arabic layout | `ن` | **no** | yes |
| Russian layout | `л` | **no** | yes |
| Ctrl+Alt+K (AltGr) | any | no | no (left alone on purpose) |

Reproduced by dispatching those key events in Chromium on the built site, and with a real Ctrl+Shift+K press.
VitePress's `main` branch still has the same line [S30], so upgrading would not help. The `/` shortcut has the
same weakness on layouts where `/` is another key; it was left alone.

**Fix (in this branch, its own commit):** `docs-site/.vitepress/theme/searchShortcut.ts` adds one capture-phase
`keydown` listener: when Ctrl or ⌘ is held, Alt is not, the physical key is `KeyK` and `key` is not `"k"`, it
clicks the search button. The plain `"k"` case stays VitePress's. It is not a configuration change (the
configuration was right), but it is small, theme-only and reversible.

### 7.2 What the current search misses

- **API declarations have no anchors.** Reference pages list declarations in tables, so a hit on `QueryAtom` lands
  at the top of `reference/causalog-atom`, not at the row; `reference/causalog` alone has 102 table rows. Reference
  pages contribute 2 to 3 sections each.
- **The demo pages are not indexed.** `demo.md` and `demo/live.md` are a component and no headings, so VitePress
  finds no section in them: "live demo" does not find the live demo.
- **Identifiers are split as prose.** `Verify.model` and `oneFactPer` are tokenized like words; nothing knows that
  `Command.make` is a declaration in the `causalog` entry point.
- **Retired words find nothing useful.** The vocabulary (`docs/decisions/2026-12-domains-and-vocabulary.md`) retires
  "invariant", "group", "scope" and others. A reader coming from another event-sourcing library types "invariant"
  and gets no pointer to "requirement".
- **Excerpts cost a page import per hit** in VitePress's detailed view [S20].

### 7.3 The libraries

| Library | Latest | License | min+gzip | Typo tolerance | Index | Vectors | Activity |
|---|---|---|---|---|---|---|---|
| MiniSearch | 7.2.0, 2025-09-16 | MIT | 6.2 kB | edit distance (`fuzzy`) | `toJSON`/`loadJSON`, one blob | no | mature, single maintainer [S21] |
| FlexSearch | 0.8.212, 2025-09-06 | Apache-2.0 | 4.5–17.6 kB | phonetic/tokenizer, not edit distance | keyed export parts; IndexedDB | no | active [S22] |
| Orama | 3.1.18, 2025-12-19 | Apache-2.0 | 26.2 kB | Levenshtein `tolerance` | `save`/`load`, persistence plugin | **vector and hybrid** | npm stalled; CHANGELOG lists an unpublished 3.2.0 [S23, S24] |
| Pagefind | 1.6.0, 2026-11-01 | MIT | 28 kB UI + per-site runtime | not documented | **chunked, loaded on demand**; `addCustomRecord` for non-HTML | no | active [S25, S26] |
| Lunr | 2.3.9, 2020-08-19 | MIT | 8.6 kB | `~n` | JSON | no | abandoned [S27] |
| Fuse.js | 7.5.0, 2026-07-13 | Apache-2.0 | 9.9 kB | Bitap fuzzy | key index; scans | no | active [S28] |

Sizes are jsDelivr's full minified ESM bundle gzipped, an upper bound (Bundlephobia refused automated requests).
**No Effect-native search library exists** on npm or GitHub [S4, S16]. The nearest are Stato's private
`@stato/search` [S9] and the Effect website's search, which wraps hosted Mixedbread vector search in an Effect
`Context.Service`, an `HttpApiBuilder` endpoint set and an `AtomHttpApi` client, so it needs a server [S29].

### 7.4 Design: an Effect `Search` service

The shape follows the Effect website's (a service behind a Layer, results through atoms [S29]) but stays offline.

**Index, at build time.** A step of `scripts/docs-site.ts`, next to the one that writes `llms-full.txt`, emits
`search/index.json` from three kinds of records:

1. *Sections* of written pages: as VitePress does today (page, heading, breadcrumb, text).
2. *Declarations* from the API reports (`api/*.api.md`, the source the reference pages are built from): name,
   kind, entry point, source file, the doc comment's first sentence, and an anchor. The reference generator gains
   one anchor per row so the hit lands on it.
3. *Vocabulary* entries from the vocabulary table: term, meaning, and the retired words it replaces.

Each record is Schema-typed (`Schema.Struct` per kind) so the build fails on a malformed record, and the index is a
MiniSearch serialization (the incumbent engine, 6 kB, edit-distance fuzzy, prefix and field boosts [S21]).

**API-aware tokens.** Identifiers are indexed whole and in parts: `Verify.model` → `verify.model`, `verify`,
`model`; `oneFactPer` → `onefactper`, `one`, `fact`, `per`. Declarations boost on name over text; an exact name
match ranks first. A query that is exactly a retired word answers first with its replacement ("invariant → see
*requirement*"), using the vocabulary records.

**Service.**

```ts
// Sketch, not code in this branch.
class Search extends Context.Service<Search>()("docs/Search", {
  make: Effect.gen(function* () {
    const index = yield* loadIndex          // fetch + Schema.decode + MiniSearch.loadJSON, once, lazily
    return {
      query: (text: string, options?: { kind?: "section" | "declaration" | "term" }) =>
        Effect.sync(() => rank(index, text, options))   // typed hits: page, anchor, kind, excerpt
    }
  })
}) {}
```

Excerpts are stored in the index (the first ~160 characters of each section), so no page import per hit.

**Where it runs.**

| Where | When | Verdict |
|---|---|---|
| Main thread | Default. A few hundred records search in well under a frame (*inference*) | **Use** |
| Web Worker | Only if the index passes a few MB or typing stutters; the service's Layer swaps to a worker client with the same interface | Not now |
| Cloudflare Worker | Only for semantic search with server-side embeddings (7.5); the site is static on GitHub Pages, so this adds a deploy | Later, optional |

Because the engine sits behind a Layer, the three are Layer swaps, not rewrites; that is the Effect gain here.

**The box.** In option (a), keep VitePress's box for now and feed it the richer records (its `_splitIntoSections`
and `_render` hooks accept custom splitting [S20]), or replace it with a small island: a kit `Dialog` and
`Combobox` reading `Search`, opened by a shortcut that matches `code` as well as `key` (section 3's note).
The second is the first island worth building after the demo, since it touches every page; the bundle cost then
lands on every page that opens search (Effect + UI ≈ 77 KiB gzip, loaded on first open like the current box).

### 7.5 Smarter search, later

- **Typo tolerance**: already there with MiniSearch's `fuzzy`; keep it at 0.2 for words, off for identifiers.
- **Semantic, offline**: embed every section at build time and ship the vectors (about 400 sections × 384 floats ≈
  150 kB as int8, *inference*); embed only the query in the browser with transformers.js and all-MiniLM-L6-v2 (23 MB
  quantized, downloaded once) [S17, S18]; run hybrid ranking in Orama (`vector[384]`, `mode: "hybrid"`) [S23]. The
  23 MB model is the cost; it fits an opt-in "ask in plain words" mode, not the default box.
- **Semantic, served**: a Cloudflare Worker with Workers AI embeddings (`bge-small-en-v1.5`, $0.020 per million
  tokens) and Vectorize (free tier: 30M queried and 5M stored dimensions a month; this site needs about 0.3M
  stored) [S19, S32]. Lexical search stays the offline fallback.
- **For agents**: `llms.txt` and `llms-full.txt` already serve agents better than any in-page box; the search
  index and `llms-full.txt` should come from one pass so they never disagree.

## 8. Risks

| Risk | Where | Mitigation |
|---|---|---|
| An `effect` minor changes `effect/ui` APIs | (a) the demos; (c) every page | (a) confines it to islands; pin `effect` exactly as today; the upgrade PR rebuilds the site (CI's `docs` job already does) |
| Two copies of `effect` in one page break Schema decoding across them | islands | Islands import the workspace `effect`, the same copy the runtime uses; `effect-4.2-changelog.md` already warns |
| Stato stalls | (b) | Do not adopt now |
| The Effect UI demo is harder to read for non-Effect readers | (a) | Keep `Views.ts` as plain functions; comment the `update`; keep the page's prose about the model, not the UI |
| Search index grows with the reference | all | Measure at each milestone; Pagefind's chunking or a worker if it passes a few MB |
| Layout-dependent shortcuts elsewhere (`/`) | today | Same `code`-based check if a reader reports it |

## 9. Recommendation and phases

Recommend **option (a)**: keep VitePress; use Effect UI for interactive islands, starting with the live demo;
build search as an Effect service over MiniSearch; revisit (b) or (c) on evidence. Recorded as the open decision
**DR-81** in `docs/decisions/README.md`.

| Phase | What | Exit check | Undo |
|---|---|---|---|
| 0 (this branch) | Ctrl+K on every layout; this document | Box opens with key `k`, `K`, `ن`, `л` | Revert one commit |
| 1 | Search records: one anchor per declaration in the reference; declarations and vocabulary in the index (VitePress's hooks, still MiniSearch) | `QueryAtom` lands on its row; "invariant" offers "requirement" | Revert the generator change |
| 2 | Live demo as an Effect UI island; `Session.ts`'s promise bridge removed; screen tests with `effect/ui/testing` | Same behaviour as today's demo; live chunk within +150 KiB min of 937 KiB | Restore the Vue files from git |
| 3 | An "Offline answers" island on `@causalog/atom` (`UiAtom.share` over `QueryAtom`) | Provisional badge flips on sync | Delete the island |
| 4 | Search box as an island over the `Search` service, if phase 1 shows the VitePress box is the limit | Same results; shortcut matches `code` | Return to VitePress's box |
| Later, on evidence | Re-evaluate (b) Stato or (c) a full Effect UI site when `effect/ui` drops `experimental` and VitePress 2 is stable; semantic search if readers ask | — | — |

## 10. Vocabulary

This document follows `docs/decisions/2026-12-domains-and-vocabulary.md`. "Requirement", "rule", "cone",
"milestone" and the others are used only in their table senses; "island" and "component" are Effect UI's terms;
"section" is a heading and its text in a docs page.

## 11. Sources

All read on 2026-12-21.

| # | Source |
|---|---|
| S1 | `effect@4.2.0` release notes — https://github.com/Effect-TS/effect/releases/tag/effect%404.2.0 |
| S2 | npm registry, `effect` (4.2.0 on 2026-12-02, 4.2.1 on 2026-12-06; 4.1.7 has no `ui` exports) — https://registry.npmjs.org/effect |
| S3 | PR #11180, "Move Effect UI into the effect monorepo as effect/ui" — https://github.com/Effect-TS/effect/pull/11180 ; archived preview repo — https://github.com/Effect-TS/ui |
| S4 | `effect/ui` source and commit history on `main` — https://github.com/Effect-TS/effect/tree/main/packages/effect/src/ui ; https://github.com/Effect-TS/effect/commits/main/packages/effect/src/ui |
| S5 | Effect UI launch page — https://ui.effect.website/ ; its source — https://github.com/Effect-TS/effect/tree/main/examples/ui/launch |
| S6 | "Effect UI: Bringing Effect to the Frontend" — https://effect.website/blog/effect-ui ; "Effect 4.2" — https://effect.website/blog/releases/effect/42 |
| S7 | Stato repository and npm `stato-docs` — https://github.com/Mumma6/stato ; https://registry.npmjs.org/stato-docs |
| S8 | Stato's Vite plugin and UI (`packages/vite/README.md`, `packages/vite/src/render.ts`, `packages/ui/src/SearchBrowserEntry.ts`) — https://github.com/Mumma6/stato/tree/main/packages |
| S9 | Stato's search engine — https://github.com/Mumma6/stato/blob/main/packages/search/README.md |
| S10 | pleat (fork and upstream; `site/vite.config.ts`, `site/src/entry.server.ts`, `site/src/entry.client.ts`, `site/package.json`) — https://github.com/ArthurMynl/pleat ; https://github.com/Manzanita-Research/pleat |
| S11 | hafeed.tech (`apps/web/vite.config.ts`, `apps/web/package.json`, README, `scripts/build-static-files.mjs`) — https://github.com/hafeedtech/hafeed.tech |
| S12 | awesome-effect-ui — https://github.com/checkfu/awesome-effect-ui ; Astro Effect UI — https://github.com/opsydyn/fold-kit-experiments/tree/main/packages/astro-effect-ui |
| S13 | effect-ui.com directory — https://effect-ui.com/ |
| S14 | storybook-effect-ui — https://github.com/MakhBeth/storybook-effect-ui ; https://registry.npmjs.org/@makhbeth/storybook-effect-ui |
| S15 | `@effect/docgen` README and source — https://github.com/Effect-TS/effect/tree/main/packages/tools/docgen ; https://registry.npmjs.org/@effect/docgen |
| S16 | Effectpress — https://github.com/Aniket-508/effectpress ; npm search for Effect search packages — https://registry.npmjs.org/-/v1/search?text=effect%20search |
| S17 | transformers.js — https://github.com/huggingface/transformers.js |
| S18 | all-MiniLM-L6-v2 ONNX sizes — https://huggingface.co/api/models/Xenova/all-MiniLM-L6-v2/tree/main/onnx ; model card — https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2 |
| S19 | Workers AI pricing — https://developers.cloudflare.com/workers-ai/platform/pricing/ |
| S20 | VitePress local search: `localSearchPlugin.ts`, `VPLocalSearchBox.vue`, `support/local-search.ts` — https://github.com/vuejs/vitepress/tree/main/src |
| S21 | MiniSearch — https://github.com/lucaong/minisearch |
| S22 | FlexSearch — https://github.com/nextapps-de/flexsearch |
| S23 | Orama — https://github.com/oramasearch/orama ; search options — https://github.com/oramasearch/orama/blob/main/packages/orama/src/types.ts |
| S24 | Orama CHANGELOG and plugins — https://github.com/oramasearch/orama/blob/main/CHANGELOG.md ; https://github.com/oramasearch/orama/tree/main/packages |
| S25 | Pagefind — https://pagefind.app/ ; https://pagefind.app/docs/ ; https://pagefind.app/docs/ranking/ |
| S26 | Pagefind Node API — https://pagefind.app/docs/node-api/ |
| S27 | Lunr — https://github.com/olivernn/lunr.js |
| S28 | Fuse.js — https://github.com/krisk/Fuse |
| S29 | The Effect website's search feature — https://github.com/Effect-TS/website/tree/main/apps/web/src/features/search |
| S30 | VitePress search shortcut — https://github.com/vuejs/vitepress/blob/main/src/client/theme-default/components/VPNavBarSearch.vue |
| S31 | npm registry, `vitepress` (1.6.4 on 2025-08-05; 2.0.0-alpha.21 on 2026-10-25) — https://registry.npmjs.org/vitepress |
| S32 | Vectorize pricing — https://developers.cloudflare.com/vectorize/platform/pricing/ |
