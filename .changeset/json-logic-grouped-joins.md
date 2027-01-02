---
"json-logic-effect": patch
---

A long `and` or `or` is emitted as parenthesized groups of at most 32 clauses, so a payload filter of hundreds of
conditions stays within a Cloudflare Durable Object's expression depth limit. The answers are the same.
