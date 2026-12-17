# Design documents

> **Renamed on 2026-12-13.** The library was called `graph-eventstore` until 2026-12-13 and is now **causalog**
> (DR-74): the core is `causalog`, the other packages are `@causalog/*`, the template is `create-causalog`
> (DR-12), and the repository is `hzmmohamed/causalog`. Older documents keep the old name as written: the 0.1
> thread briefs (`plans/threads/0.1/`), the dated decision records (`decisions/2026-*.md`), evaluations
> (`evaluation/`), review rounds (`reviews/`), the module map and restructure study (`architecture/module-map/`,
> `architecture/module-restructure.html`), the 0.1 sections of the rebuild plan, the rebuild todos
> (`plans/2026-12-10-rebuild-todos.md`) and each package's `docs/history/`. Read `graph-eventstore-<x>` there as
> `@causalog/<x>` and `packages/graph-eventstore-<x>/` as `packages/<x>/`.

| Folder | What it holds |
|---|---|
| [`architecture/`](architecture/) | Designs and studies of the library |
| [`decisions/`](decisions/) | The decision register ([`README.md`](decisions/README.md)) and its records |
| [`plans/`](plans/) | The rebuild plan, the thread briefs per milestone, the RouteLab migration |
| [`spec/`](spec/) | The event id format and the sync protocol |
| [`evaluation/`](evaluation/), [`reviews/`](reviews/) | Dated evaluations and review rounds |
| [`research/`](research/) | Dated research on how to work: the [software factory](research/2026-12-15-software-factory.md) study, [CI time on pull requests](research/2026-12-16-ci-time.md) and the beta-channel question |
| [`factory/`](factory/) | How the factory works: the [completion criteria](factory/criteria.md) block and `criteria-check`, the [review standard](factory/review.md) and its verdict schema, and the [risk floor](factory/risk.md) |
