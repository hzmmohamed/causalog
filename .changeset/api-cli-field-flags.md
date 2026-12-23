---
"@causalog/api": minor
---

`causalog run <Command>` takes a flag per input field, named as the field is written (AP-13):
`causalog run LoanBook --book bciq… --member bciq…` sends what `--input '{"book":"bciq…","member":"bciq…"}'`
sends. The fields come from the Api's `GET /openapi.json`: a flag that names no field of the command exits 1 and
lists its fields, and a field flag given with `--input` exits 1. A number or boolean field is parsed from its text,
an object or array field from JSON. `--input` works as before.
