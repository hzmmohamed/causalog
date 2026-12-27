/**
 * The kit every stage defines its commands and queries with. A kit is typed by a registry, and the stages' commands
 * and queries are typed by stage 1's: a later stage that adds tags builds its own kit over `registryAt(n)`.
 */
import { Model, Registry } from "causalog"
import { domains as qa } from "./stages/1-qa/events.ts"

/** Stage 1's registry, alone: what stage 1's commands and queries are typed by. */
export const stage1Registry = Registry.define({ ...qa })

export const { Command, Query, Filter, Id } = Model.kit(stage1Registry)

export const UserId = Id("UserRegistered")
export type UserId = typeof UserId.Type
export const QuestionId = Id("QuestionAsked")
export type QuestionId = typeof QuestionId.Type
export const AnswerId = Id("AnswerPosted")
export type AnswerId = typeof AnswerId.Type
