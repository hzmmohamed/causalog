---
"@causalog/postgres": patch
---

Live delivery listens on the database the store queries. A client configured with both a `url` and a `database` (or a `host`, `port`, `username`, `password` or `ssl` that differs from the URL's) opened its LISTEN connection with the URL's values, while the store queried with the explicit ones; its subscribers then missed every NOTIFY and waited for the poll. The LISTEN connection now takes the explicit options over the URL's, as the store's queries do.
