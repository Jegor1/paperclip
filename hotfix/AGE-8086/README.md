# AGE-8086: candidate for the installed Paperclip reconciler

## Provenance and scope

- The running managed installation reports `paperclipai 2026.1023.0`. Its package-lock resolves `@paperclipai/server@2026.1023.0` to npm integrity `sha512-RynRtEwcnN0EDRZJqANuhpO5WDZtIPd3IykGrf++dxrzz/0csVpwrWmsFiFRFDvT8Fne6feocnP2n9XySQhAYA==`.
- npm's SLSA attestation for that exact package records upstream source commit `ff835a3fc62fb50dd1c3cc2ff2246029adeb0d39`. Its embedded `dist/build-info.json` reports `1b4c803816e82b0265c8422e1a804327a7ed8c54` (the `v2026.1023.0` tag), which is the health commit. These are different provenance fields; the health commit is not evidence that the whole installed file matches the tag.
- The npm tarball's `dist/services/recovery/service.js` SHA-256 is `045a3e250179498817b7a721d94ace5cfd31dc5f03c292dbd6c70f5cdb28ad0f`. The **installed** file is `6b20574a0fc838dbb24f7d71b7ca0d5d7e55b2a5ece5df27aba1baa7506ee836` and has a later modification time. The npm/tag source does not contain `recovery: cannot block source on its children, skipping`; the installed file does. This catch was introduced in fork commit `e277860decb388ae4195ef02a44ffa48661dd88b` (AGE-4008). The on-disk file also contains other fork code, so it cannot be identified as the unmodified npm package or a single proven Git commit. The preimage SHA above identifies the exact installed source bytes used for this candidate.
- Fork `develop` at `d6ab0626ced085ffe5caaff70667aaada62450b1` already has the filter and catch, but includes other unreleased changes. This branch is based on fork `master` `ac4f13d20` and adds only the reconciler filter, the existing catch, regression coverage, and the isolated runtime overlay. No migration or unrelated runtime module is shipped.

## Candidate

Applying `reconciler.patch` to the installed preimage produces the candidate `service.js`. Its SHA-256 is `67c37652ca8cca4c1ebc1711984cc04b4a8a1893de6674b33c6f06be2035f628`. The patch records the exact preimage-to-candidate delta; its SHA-256 is `8b51e31fab5713d1314bfca45d5e26d8700208d69cda05087e72bac09bf8a8f2`. The catch remains untouched in the generated JavaScript overlay. The source change in `server/src/services/recovery/service.ts` records the same behavior for later normal builds.

The filter follows `blocks` edges from the source issue. A child already reachable directly or through other issues is excluded from new blockers, avoiding a cycle. Independent healthy children remain eligible. The catch still handles a concurrent dependency change after the filter query.

## Gate for Merge & Deploy

1. Independent QA in AGE-8087 checks this precise PR head and generated `service.js` SHA on PostgreSQL test data: direct cycle, transitive cycle, independent healthy child, and catch presence. Do not resume AGE-8076 before its verdict.
2. Before installation, confirm the live package version, build-info commit, and preimage SHA above. `install.sh` enforces version and preimage SHA; the operator additionally confirms the current service and restart procedure.
3. Run `bash hotfix/AGE-8086/install.sh /home/agenzia/.paperclip/cli/current /home/agenzia/lavori/AGE-8086/rollback`. Restart Paperclip using the existing local service procedure; verify `/health`, the candidate file SHA, and the recovery warning count on the next reconciliation interval. If the gate fails, run `bash hotfix/AGE-8086/rollback.sh /home/agenzia/.paperclip/cli/current /home/agenzia/lavori/AGE-8086/rollback`, restart, and confirm the original SHA.

The backup is not deleted. The overlay is specific to the installed `2026.1023.0` tree and may be replaced by a managed npm upgrade. The source map in that package predates this temporary overlay; use the PR source for line-level debugging.
