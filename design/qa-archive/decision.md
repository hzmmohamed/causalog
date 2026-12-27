# The Q&A archive's read-only site: decisions

Decided by the owner on 2026-12-27, round 1 of `qa-archive.html`. The design is
`docs/superpowers/specs/2026-12-27-qa-archive-design.md`.

| # | Question | Pick |
|---|---|---|
| 1 | How is a question page laid out? | **1A One column**: the thread alone, counts in the text, comments under each post |
| 2 | Where does a page show what its queries cost? | **2B Cost by section**: each section's heading carries its query's kind, time and fold-cache outcome; a one-line total at the foot |
| 3 | Does the site say which stage it's at, and mark what's new? | **3A Stage shown**: a stage badge in the bar, a note on the home page, the newest stage's parts marked "new in stage N" |

## Rejected

- **1B Side rail:** it echoes the source site's layout (an anti-goal) and adds queries to every page.
- **2A Cost table:** its numbers sit below the fold, far from what they measure.
- **2C Cost bar:** one line can't say which part was slow without a click.
- **3B Plain:** it hides on the site the stages the site exists to show.

## Taken from the other variants

- From 2C, 2B keeps a one-line total at the foot ("3 queries · 13.0 ms"), without its "Show details" button.

## Carried into the build

- Only the newest stage's parts are marked "new". Earlier stages' parts look ordinary.
- "How this was built" lists every stage and its model change.
- Comments show the first five per post, then "show N more", a link to the same page with all of them.
- The home page lists 30 questions.
- At 390 px, 1A narrows the score column to 40 px.
- The credit line (CC BY-SA, the source site, original post and author) is on every page.
- "Events read" joins each cost chip once issue #552 lands.

## Tokens

No new tokens: every value is from `design/_kit/kit.css`.
