---
"@causalog/api": minor
---

`causalog run <Command>` takes a flag per input field, named as the field is written (AP-13):
`causalog run LoanBook --book bciq… --member bciq…` sends what `--input '{"book":"bciq…","member":"bciq…"}'`
sends. The fields come from the Api's `GET /openapi.json`: a flag that names no field of the command exits 1 and
lists its fields, and a field flag given with `--input` or given twice exits 1. Each field is sent as its schema
types it, through every shape the OpenAPI document writes: a number (`S.Number`, `S.Int`, optional or nullable),
written in decimal, or a boolean is parsed from its text, `null` is null for a nullable field, an object or array
field is read as JSON, and any other field is sent as written; a value its type cannot read exits 1 before anything
is sent. `--title=Dune` works too, and is how to give a value that starts with `--`: a field flag followed by
another flag exits 1 (`--title needs a value`). `url`, `outputs`, `token`, `input`, `help` and `version` are the
tool's own flags, never field flags. `--input` works as before.
