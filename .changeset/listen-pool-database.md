---
"@causalog/postgres": patch
---

Live delivery listens on the database the store queries. Some client configs gave the LISTEN connection different values from the store's queries:

- both a `url` and an explicit `database`, `host`, `port`, `username`, `password` or `ssl`, where the LISTEN connection took the URL's values;
- a URL with `?dbname=`;
- a field set by neither the URL nor an option, where the LISTEN connection took the `PG*` environment variables.

The store's subscribers then missed every NOTIFY and waited for the poll. The LISTEN connection now resolves its server, role, database and TLS the same way the store's queries do.
