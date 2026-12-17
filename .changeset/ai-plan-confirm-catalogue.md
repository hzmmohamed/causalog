---
"causalog": minor
"@causalog/api": minor
---

Confirm-before-write for agents (DR-80).

- `Commands.plan(command, input)` and `CommandDefinition.plan`: the run up to its append (decode, requirements, handler), then what it would append (`Commands.CommandPlan`: draft events, `Commands.PlannedEvent`, with encoded payloads and backlinks as event ids or `{ ref }` to an earlier event of the plan, `Commands.PlannedBacklink`, in arrays too; the requirements that held; the position read; the reply encoded with the command's reply schema). Nothing is appended. It refuses exactly as a run refuses. Traced as `command.<name>.plan`.
- `Commands.runPlan(command, input, plan)` and `CommandDefinition.runPlan`: appends exactly the plan's events, against `plan.at`, or nothing. A run that drafts other events (another actor) or a store moved under the plan's reads refuses with the new `Commands.PlanChanged` (`reason: "events" | "moved"`; catalogued, 409). Traced as `command.<name>.runPlan`; every command span carries `command.mode`.
- `CommandDefinition` gains the required `plan` and `runPlan` (built by `Command.make`).
- `Api` gains `planners` and `planRunners`: each exposed command's plan and plan run, with the same request-context middleware as its procedure.
- `Ai.toToolkit` / `toolkitHandlers` / `mcpTools` / `toMcp` (its `tools` option) take `Ai.ToolkitOptions`:
  - `confirm` (`"all"` or command names): those tools answer a proposal (as JSON) kept by the new `Ai.Proposals` port (`layerMemory`, which drops expired proposals) instead of running. `Ai.confirm(api, id, { headers })` appends exactly the proposal's plan or nothing, failing with `Ai.ConfirmError` (`Ai.ProposalNotFound`, `PlanChanged`, or a run's refusal). A confirm that appends, or is refused for good (`PlanChanged` `"moved"`, `RequirementFailed`), uses the proposal up; any other failure keeps it until it expires (`Ai.PROPOSAL_TTL_MILLIS`, 30 minutes). It is not a tool, so an agent can't confirm its own proposal.
  - `mode: "catalogue"`: two tools, `Ai.FindOperations` (`find_operations`, at most `Ai.FIND_LIMIT` results) and `Ai.RunOperation` (`run_operation`, input as JSON text), instead of one per operation; the toolkit's type follows the mode (`Ai.ToolsOf`, `Ai.CatalogueTools`). A failure is the same tagged result as a per-operation tool's (`Ai.runOperationFailure`), plus the new `Ai.UnknownOperation` (catalogued, 404).
