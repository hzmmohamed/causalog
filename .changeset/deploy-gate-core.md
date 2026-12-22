---
"causalog": minor
---

The deploy gate is in the core (DP-1, DP-2, DP-3): `Deployment.check(model, { lock, domains, previous, devices })` reports what fails a deploy as tagged findings (`RuleLockBroken`, `DomainLintFinding`, `RegistryIncompatible`, `RegistrySkew`), and `Deployment.gate` fails with `Deployment.GateFailed { model, findings }` when it reports any. The lock and the baseline are read by path through Effect's `FileSystem` (`NodeFileSystem.layer` on Node); a file that is absent or does not parse fails with `LockUnreadable` or `BaselineUnreadable` (each with its `path`), never a finding. `devices` is `{ recorded: (since: DateTime.Utc) => Effect<ReadonlyArray<SeenDeviceRegistry>>, published, seen?: { within } }`, with a 30-day window by default (AL-5). `Deployment.Lock` holds the rule lock: `of`, `render`, `hash`, `parse`, `compare`, `entryOf`, `Entry` and `LockFile`.

**Breaking:** the manifest is version 2, and `registry` holds the registry's `description` (`Registry.describe`) beside its `fingerprint`, so the next deploy's gate can check the registry's evolution against it. `Deployment.Manifest` decodes version 2 only; a version 1 manifest is not read. Recompute a kept manifest with `Deployment.manifest(model, { store })`.
