# Factory map: decisions

Picked by the owner on 2026-12-28, in round 1 of `factory-map.html`: **1B 2A 3B 4:yes**.

## 1. How progress is shown: 1B Ability cards

One card per area: Model and commands, Stores, Sync and phones, Projections and queries, Serverless, Identity and
access, Agents and tools, Publishing. Each card has:

- the owner's question for that area ("Can people sign in, and can I limit what they see?");
- a bar: done (success colour) and building (warning colour), out of the card's abilities;
- one plain-language line for each ability, with a dot: done, building or not started.

Issue numbers show only when an area is opened. The open view lists each ability's issues and their state.
"Building" always says whether the work adds an ability or is polish. A warning line at the top appears only
when something waits on the owner (for now: publishing to npm).

- Taken from 1A: nothing.
- Rejected 1A Grid: a full grid of issue chips gets dense fast and hides how far along an area is.
- Rejected 1C Milestones: milestones mix kinds of work. "API clean-up 37 of 42" looks like progress but adds no
  ability.

## 2. How the mix of work is shown: 2A Weekly bars

One stacked bar per week of closed issues, coloured by kind: new ability (success), API polish (brand), speed
and size (warning), factory tooling (text-3), docs (danger). Each bar shows its total.

- Rejected 2B One sentence: it shows this week only, so the drift is easy to miss.

## 3. Where the map lives: 3B Public docs-site page

A roadmap page on the docs site (VitePress), rebuilt on every push to `main` by `pages.yml`, so it updates after
every merge. Because it is public:

- it links to GitHub issues and pull requests, never to T3 threads;
- "building" means an issue with an open pull request that closes it;
- it says nothing about the owner's private actions beyond "not on npm yet";
- no RouteLab content (DR-17): the RouteLab milestone is left out.

- Rejected 3A Private page: the owner prefers one public place. Note: the factory thread can still pin the
  public link.
- Rejected 3C Daily card: it goes stale and scrolls away in the thread.

## 4. Labels: yes

Every issue carries one `area:*` label (the eight areas above, plus `area:factory` for the factory's own work) and
one `kind:*` label (`kind:ability`, `kind:polish`, `kind:perf`, `kind:tooling`, `kind:docs`). The criteria drafter
sets both when it drafts a block and shows them on each batch. Existing issues get them in one pass.

## Open questions

- Ability lines are written by hand in a small data file next to the page. The orchestrator drafts a new line
  when it starts an issue that adds an ability, and the owner approves it with the criteria batch.

## New tokens for the app

- `.bar` (with `.bar.lg`): added to `design/_kit/kit.css` for the mockups. On the docs site it becomes a scoped
  style in the page's component, using VitePress's own variables.
