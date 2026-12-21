---
"causalog": patch
---

`causalog/memory` bundles 0.9 kB less (gzipped): the sync wire schemas and error classes in `SyncPorts` are marked pure, so an entry that does not use them drops them. No change to behaviour or to the public API.
