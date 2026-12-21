# Live demo: decisions, round 1 (2026-12-21)

Page: `design/live-demo/live-demo.html`. Design: `docs/superpowers/specs/2026-12-21-live-demo-design.md`.

| # | Question | Pick |
|---|---|---|
| 1 | How are the three devices laid out? | **1A Side by side**: the dispatcher console and two courier phones (380 px panes) in one row, all live. Below 1200 px the panes stack, dispatcher first. |
| 2 | Where do the offline switch and peer state live? | **2A In each pane**: an online switch in each pane's header, and a footer naming the hub and the other devices (online or offline, waiting count, last action). An offline phone's footer says when it last reached the hub. |
| 3 | How does a device show its event store? | **3A Flip to graph**, plus **3C Shared timeline** as an extra (the owner: "the timeline is a good idea"). |
| 4 | Flag a broken rule with a page banner and marked panes? | **Yes**, as drawn in 1A "Rule broken": a banner under the toolbar naming the rule and both cases, a red border on the two panes involved, "2 open" in red on the package. |

## Taken from the other variants

- From 3C: the shared timeline, one lane per device and the hub, with each event's copies lined up in a column; pending events dashed. Agent's call on how it fits: a **Timeline** switch in the toolbar opens it as a band under the panes, off by default, so 1A's panes keep their height. It's built last, as its own step.

## Rejected

- 1B One big, two in a rail: the phones become summaries, so a visitor reads that a scan is waiting instead of seeing it.
- 1C Tabs: only one device on screen, so the sync happens out of sight.
- 2B Network map: the panes stop naming each other, and the map costs 150 px of height.
- 3B Drawer: too short to draw a graph; links between events are lost.

## Open questions

- None for the owner. Builder's calls are listed in the design doc.

## Tokens to add to the app

The kit's `NEW (live demo)` section (`design/_kit/kit.css`): the online switch, status dots, device panes with header and footer, the App/Events toggle, the data table, pending and broken events. The docs site's demo CSS (`docs-site/.vitepress/theme/demo/demo.css`) gets these as classes, built from VitePress tokens.
