---
"causalog": minor
"@causalog/api": minor
---

Confirm-before-write for agents.

- `Commands.plan(command, input)` and `CommandDefinition.plan`: the run up to its append (decode, requirements, handler), then what it would append (`CommandPlan`: draft events with encoded payloads and backlinks, the requirements that held, the position read). Nothing is appended. It refuses exactly as a run refuses.
- `Api` gains `planners`: each exposed command's plan, with the same request-context middleware as its procedure.
- `Ai.toToolkit` / `toolkitHandlers` / `mcpTools` / `toMcp` take options:
  - `confirm` (`"all"` or command names): those tools answer a proposal kept by the new `Ai.Proposals` port (`layerMemory`) instead of running. `Ai.confirm(api, id, { headers })` runs it once, unexpired and hash-checked. It is not a tool, so an agent can't confirm its own proposal.
  - `mode: "catalogue"`: two tools, `find_operations` and `run_operation` (input as JSON text), instead of one per operation.
