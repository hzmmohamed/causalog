/**
 * Writes `src/site/style.ts`, the site's CSS: `design/_kit/kit.css` without its embedded font (the site falls back
 * to the system's), then the layout rules of `design/qa-archive/qa-archive.html`, then the few the built pages
 * add. The kit's dark tokens apply under `prefers-color-scheme: dark` as well as on `.app.dark`.
 *
 *   node scripts/style.ts
 */
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url).href)
const kit = readFileSync(path("../../../design/_kit/kit.css"), "utf8")
const mockup = readFileSync(path("../../../design/qa-archive/qa-archive.html"), "utf8")

const withoutFont = kit.replace(/@font-face\s*\{[^}]*\}/g, "").replace(/\/\*[\s\S]*?\*\//g, "")
const dark = /\.app\.dark\s*\{([^}]*)\}/.exec(withoutFont)?.[1]
if (dark === undefined) throw new Error("kit.css has no .app.dark block")
const styles = [...mockup.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!)
const layout = styles.find((s) => s.includes(".app .qlist"))
if (layout === undefined) throw new Error("qa-archive.html has no layout block")

const added = `
@media (prefers-color-scheme: dark) { .app {${dark}} }
html, body { margin: 0; background: var(--page-bg, #ffffff); }
@media (prefers-color-scheme: dark) { html, body { --page-bg: #1b1b1f; } }
.app { min-height: 100vh; }
.app a { color: var(--vp-c-brand-1); text-decoration: none; }
.app a:hover { text-decoration: underline; }
.app .nav-title { color: var(--vp-c-text-1); }
.app .nav-links > a { padding: 0 12px; line-height: var(--vp-nav-height); font-size: 14px; font-weight: 500; color: var(--vp-c-text-1); white-space: nowrap; }
.app .nav-links > a.on { color: var(--vp-c-brand-1); }
.app .body pre { font-family: var(--vp-font-family-mono); font-size: 13px; line-height: var(--vp-code-line-height); background: var(--vp-code-block-bg); border-radius: 8px; padding: 12px 16px; overflow-x: auto; margin: 0 0 10px; }
.app .body p code { font-family: var(--vp-font-family-mono); font-size: var(--vp-code-font-size); color: var(--vp-code-color); background: var(--vp-code-bg); border-radius: 4px; padding: 2px 5px; }
.app .body { min-width: 0; overflow-wrap: anywhere; }
.app .qlist div.q.two { grid-template-columns: 70px 1fr; }
.app .note { font-size: 13px; color: var(--vp-c-text-2); margin: 8px 0 0; }
.app .stages li { margin: 0 0 10px; }
@media (max-width: 640px) {
  .app .nav { padding: 0 16px; gap: 12px; flex-wrap: wrap; height: auto; min-height: var(--vp-nav-height); }
  .app .nav-links { margin-left: 0; }
  .app .nav-links > a { padding: 0 8px; line-height: 40px; }
  .app .wrap { padding: 20px 16px; }
  .app .post { grid-template-columns: 40px 1fr; gap: 12px; }
  .app .qlist div.q, .app .qlist div.q.two { grid-template-columns: 52px 1fr; }
  .app .qlist div.q .n.wide { display: none; }
  .app .costbar, .app .credit { padding-left: 16px; padding-right: 16px; flex-wrap: wrap; }
  .app .meta .cost { margin-left: 0; }
}
`

const css = `${withoutFont.replace(/\n\s*\n/g, "\n").trim()}\n${layout.trim()}\n${added.trim()}\n`
const out = `// Written by \`node scripts/style.ts\` from design/_kit/kit.css and design/qa-archive/qa-archive.html: don't edit by hand.

/** The site's stylesheet. */
export const STYLE = ${JSON.stringify(css)}
`
writeFileSync(path("../src/site/style.ts"), out)
console.log(`src/site/style.ts: ${css.length} characters`)
