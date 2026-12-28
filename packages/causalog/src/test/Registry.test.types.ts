/**
 * #505 (RG-4, V-2): one finding shape, `Registry.Finding` (`{ _tag, message }`), which every finding list of
 * causalog extends; and `Registry.incompatibilities`, taking a registry or a description on either side.
 */
import { Schema as S } from "effect"

import * as Deployment from "../Deployment.js"
import type { DomainFinding } from "../DomainLint.js"
import type { ModelProblem, ModelWarning } from "../Model.js"
import * as Registry from "../Registry.js"

// Each finding of causalog is a Registry.Finding.
export const incompatibility: Registry.Finding = null as unknown as Registry.Incompatibility
export const warning: Registry.Finding = null as unknown as Registry.RegistryWarning
export const problem: Registry.Finding = null as unknown as ModelProblem
export const modelWarning: Registry.Finding = null as unknown as ModelWarning
export const domain: Registry.Finding = null as unknown as DomainFinding
export const gate: Registry.Finding = null as unknown as Deployment.Finding
// So a report prints any list of them alike.
const print = (findings: ReadonlyArray<Registry.Finding>) => findings.map((f) => `${f._tag}: ${f.message}`)
print(null as unknown as ReadonlyArray<ModelProblem | Deployment.Finding | Registry.Incompatibility>)
// @ts-expect-error a finding has a message
export const bare: Registry.Finding = { _tag: "TagRemoved" }

// Registry.incompatibilities takes a registry or its description, on either side.
const before = Registry.define({ Test: { A: { payload: { a: S.String }, oneFactPer: ["a"] } } })
const after = Registry.define({
	Test: { A: { payload: { a: S.String }, oneFactPer: ["a"] }, B: { payload: {}, oneFactPer: "occurrence" } },
})
export const found: ReadonlyArray<Registry.Incompatibility> = [
	...Registry.incompatibilities(before, after),
	...Registry.incompatibilities(Registry.describe(before), after),
	...Registry.incompatibilities(before, Registry.describe(after)),
	...Registry.incompatibilities(Registry.describe(before), Registry.describe(after)),
]
// @ts-expect-error neither a registry nor a description
Registry.incompatibilities(before, 42)
// @ts-expect-error the old name is gone
Registry.evolution(Registry.describe(before), Registry.describe(after))
