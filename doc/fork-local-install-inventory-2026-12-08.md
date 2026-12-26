# AGE-8619 — inventario del fork e dell’installazione npm

Acquisito il 2026-12-08 in sola lettura. Installazione attiva: `2026.1023.0`, `current → installs/npm/2026.1023.0`. Punta remota `develop`: `e06b3e3299ad8b367f193230251532b6f1fec9a4`. Il manifest completo e leggibile da macchina è [fork-local-install-inventory-2026-12-08.json](fork-local-install-inventory-2026-12-08.json).

## Stato del censimento

La descrizione del task parla di 34 file. La fotografia attuale contiene **50 candidati compilati**: 33 con `.originale`, 10 nuovi con `.nuovo-agenzia`, 4 JavaScript modificati senza backup e 3 dichiarazioni `.d.ts` modificate. I 50 restano candidati finché il confronto semantico col sorgente e la baseline npm non è concluso. Un commit indicato sotto è l’ultimo che ha modificato quel percorso su `develop`; **non prova ancora** l’equivalenza con la patch installata.

Dei 1.416 rami remoti incluso `develop`, il JSON censisce gli altri 1.415 con SHA, ancestry, PR e file sorgente sovrapposti. Il sottoinsieme con identificativo AGE è di 63 rami, di cui 45 senza ancestry nella punta attuale. I rami senza differenze nei percorsi mappati sono esclusi da questo task; quelli con differenze richiedono confronto delle patch prima di una decisione di merge o scarto.

## File installati

| File compilato | SHA-256 installato | Sorgente | Ultimo commit del percorso su develop | Stato |
| --- | --- | --- | --- | --- |
| `@paperclipai/adapter-opencode-local/dist/server/execute.js` | `13b1d14d848b460639b9538addd0c6965ff2f0f237a641c65f640d2d38364871` | `packages/adapters/opencode-local/src/server/execute.ts` | `724fa6144d9dce39d8656d02d910a1eb067dc8cc` | sorgente presente; equivalenza da verificare |
| `@paperclipai/adapter-utils/dist/server-utils.js` | `12b897caa61f0b33a3e2813a70fd78803a3905e372daa70e9c27348fd6aff9ea` | `packages/adapter-utils/src/server-utils.ts` | `734c26533914511f943db8ea5a416277b5625af3` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/index.js` | `923d362563060e4efdb8429ea29a831949b136c37b08b31191e67438bc1eb068` | `server/src/index.ts` | `02fce9f4c45df19c87be25a218828a74fe072355` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/modules/agent-lifecycle/adapters/postgres.js` | `1fcdc11feaa03668e171b9b4c3cfa45f2ccd7d6435812367fbb94586cd3a97d0` | `server/src/modules/agent-lifecycle/adapters/postgres.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/modules/run-dispatch/adapters/postgres.js` | `1e23a43cabb5304ac1fbb1c209696250f6c55f9be6cf30600520c32188323e73` | `server/src/modules/run-dispatch/adapters/postgres.ts` | `45a566c80f9529af302785384cd3688a2efe96d7` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/modules/run-dispatch/domain/policy.js` | `6012d4434218f673c89df4373ef1cd21bc73578586f60a6fb2c830edced2fa72` | `server/src/modules/run-dispatch/domain/policy.ts` | `1ffbc4dfdcb599e6bf5f8e1e4a08561f4d63091d` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/modules/run-dispatch/index.js` | `bb1740c4318b3b1b0b1c95780b6dc2f13299f556f0e02389d736958ce0ea19cc` | `server/src/modules/run-dispatch/index.ts` | `45a566c80f9529af302785384cd3688a2efe96d7` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/routes/agents.js` | `603b86dcf63b26a4ccd4eb19f25a45dd1c4c60826b35090c771bdce174002933` | `server/src/routes/agents.ts` | `61bd4ac6919c2309f766a25e62273b074cee3261` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/routes/approvals.js` | `665fd189cbf226feec8f63c08f2a5f7554deda4d1889f41be427bdfdd4727966` | `server/src/routes/approvals.ts` | `97800349934bd54008b0b22bff49a88828bff550` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/routes/issue-verification.js` | `f7cb90c1ef7111b35319e6f4da0dac65a0bf1b619211f0b169fda76caf369c9c` | `server/src/routes/issue-verification.ts` | `02fce9f4c45df19c87be25a218828a74fe072355` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/routes/issues.js` | `c514c2edcdef044b65e64cb0d697dc88af861559aa165ff8a07099cdb77f5b20` | `server/src/routes/issues.ts` | `02fce9f4c45df19c87be25a218828a74fe072355` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/agent-execution-stop.js` | `37f6c04377fbc5fbd04ffe62d7eb26867b9567db60e231ff6ba5272b67321c5c` | `server/src/services/agent-execution-stop.ts` | `15aef8e0780c5ceb1c99fddd2eb5417be195a0c0` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/approvals.js` | `7001542d0b773295a7c12fccea546068484ddde00eac4dad7c737246b05d8268` | `server/src/services/approvals.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/attention.js` | `5363771cf5fb69f047cf26c7e689b5a262c21f13bf44163c519b35186317c55d` | `server/src/services/attention.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/conversation-continuation.js` | `215e94c25b99de25b36d69aa8b6828271754ed55d731a88fe695c76de2f9b196` | `server/src/services/conversation-continuation.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/execution-blocker.js` | `d08a82bd028111c87f3d0e0925baf737b682fa1a8e3727a8b31e9b8f605dfd08` | `server/src/services/execution-blocker.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/execution-recovery-resolution.js` | `58d6effe6a75c07d745f7f55b3ed23662b14473038ca644a85091ec36aacfa00` | `server/src/services/execution-recovery-resolution.ts` | `3d176e53494af0c0d07bc86deb3657d1c79780d7` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/execution-workspaces.js` | `e132ba77064860307dff9a7abdcef23f8cb6066e32981c1509280f5aff555d26` | `server/src/services/execution-workspaces.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/explicit-native-continuation.js` | `74ba3bb80897d5c26a85b1b856236b768e077f44d19635e9bfdf27a0c9be4540` | `server/src/services/explicit-native-continuation.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/heartbeat/queue.js` | `d445bacce611d0ab39dfd42ffec261eea412e1dfac760ed03a35a6545309eeb8` | `server/src/services/heartbeat/queue.ts` | `f81ad17f4e9cded9fc09e05247309937a091b290` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/heartbeat/run-control.js` | `23485ed3701b7836fd685a86c2fda8dbf5e19da4a2b4c1981937ba63afa0d3b8` | `server/src/services/heartbeat/run-control.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/heartbeat/run-preparation.js` | `e875e9c040bfe189b141f8879a83239a7f887cdc7702589d4e3001ff9fd8c0be` | `server/src/services/heartbeat/run-preparation.ts` | `f1911a4c535687be12c2638f35a4f42872f8e16e` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/heartbeat/task-markdown.js` | `b7c7be17e5d1e6e60e591b1f0d8b6b07c2305279aa1e81acfe9bf403d64959aa` | `server/src/services/heartbeat/task-markdown.ts` | `71f0c0c99efb30bc72c9c10233b46475e0aff4e8` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/heartbeat.js` | `cef8f4af6093e5003e0fb722c5b9b8fcb788edd5a366d1cb8ce4f07b73178676` | `server/src/services/heartbeat.ts` | `06c086a21d6ee5bd94431e084b4d32486658ed36` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/issue-blocker-cancelled-wakeups.js` | `200d79e5fd8f2dab45e2b3d8a7e85571ae85dde7e25c3694b1e5c106afe13126` | `server/src/services/issue-blocker-cancelled-wakeups.ts` | `—` | sorgente assente su develop |
| `@paperclipai/server/dist/services/issue-catena.js` | `f305d79f99f3da4f3ebea6a542d67f2cc20193e23d84c996cedfcefa8f2c4df2` | `server/src/services/issue-catena.ts` | `1af6881482e5028e0f262d577218730718490ad8` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/issue-verification.js` | `1f7c9abfe74b1c2ba242b97c3dfe3fcdc8eb60afc0014405dc06bd25974f6bed` | `server/src/services/issue-verification.ts` | `34bf60a2a5d65aae93077ea3920d8e303b2c22cb` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/issues.js` | `380ba286ab7ff23fd081823d3ff9ba55e9ef9c9fca7e7b8c3a7505c5d7e2a6e4` | `server/src/services/issues.ts` | `aab52775a073fbc6313b6319c5276be5ebf56d9f` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/legacy-execution-recovery.js` | `810461f8e6261d64158b533cfd6d59abc534a1111ed071978215a9f11521c968` | `server/src/services/legacy-execution-recovery.ts` | `45a566c80f9529af302785384cd3688a2efe96d7` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/native-runtime/native-session-handoff.js` | `41ce7e2827d14985f2030fcf40a2dd7fdbea9c092b5ba2c0553215a6de999f1f` | `server/src/services/native-runtime/native-session-handoff.ts` | `505e1a5582175a1ca835f4ae4fc9091fa451cb20` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/native-runtime/status-decision-committer.js` | `954eba3b6f7cc45d7c30764d2280a252f83c1c11d5f745d595d47691c4f3a437` | `server/src/services/native-runtime/status-decision-committer.ts` | `829f9e7eafe57588d214697efca336b35aecf45d` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/project-cards.js` | `67744a10b13a535edcb85f58ce7ea7d4122b48011a2083a11ff98e2a7ff2cfe9` | `server/src/services/project-cards.ts` | `—` | sorgente assente su develop |
| `@paperclipai/server/dist/services/recovery/ai-connection-recovery.js` | `60c77dc4f610401408d1c3e6284f85181938406a92ec8c00ee77252ab8f80325` | `server/src/services/recovery/ai-connection-recovery.ts` | `—` | sorgente assente su develop |
| `@paperclipai/server/dist/services/recovery/deferred-wake-liveness.js` | `3d6582329700910555a3704a57f91a9f0ab81180ca83554f8d5ab879045d01c7` | `server/src/services/recovery/deferred-wake-liveness.ts` | `3a295125f19eda12eec25ba6486ac9ad142946c4` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/recovery/disposition-repair.js` | `2a9de0758ebd084291d3950b2a01699320a0b23eb014dd42e224e081cc345962` | `server/src/services/recovery/disposition-repair.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/recovery/escalation-recovery.js` | `5339740b0ccee8f7ed6c0280dc54763629bda43ef44d9d4f6ef33d784f3d9b5a` | `server/src/services/recovery/escalation-recovery.ts` | `—` | sorgente assente su develop |
| `@paperclipai/server/dist/services/recovery/issue-graph-liveness.js` | `022275e802b7d2060678c77c956ea1342b9c205eb1e5b063ceafeef4d9d3694e` | `server/src/services/recovery/issue-graph-liveness.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/recovery/orphan-deferred-promotion.js` | `e92f829f255cad4c8d464aa8a92c70ac4405cd4ca615908300db48f516b6697f` | `server/src/services/recovery/orphan-deferred-promotion.ts` | `f9acf9e8c07cb6ad56f3db5abfc75f73ee9012e4` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/recovery/service.js` | `67c37652ca8cca4c1ebc1711984cc04b4a8a1893de6674b33c6f06be2035f628` | `server/src/services/recovery/service.ts` | `d9911470d8e3442b0948c4d9cb12a463c4c50bdc` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/recovery/stranded-notice.js` | `6489e9dffc133b463cdecc6881179c112795c9f02a1366c6db2c2b261f0d7e0a` | `server/src/services/recovery/stranded-notice.ts` | `d33b40a5c36176d30147a05b1bab406ed895c6bb` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/run-secret-redaction.js` | `56e093687e9227241ee20088fbc133a32214a9a1dd865086c7de68f267cb45bb` | `server/src/services/run-secret-redaction.ts` | `1d79d7e96dc21b4b77ae96b38360b34ae54556a0` | sorgente presente; equivalenza da verificare |
| `@paperclipai/server/dist/services/session-handoff-cap.js` | `a671b4ec4cbab18dbf0a770e809e9b1a7c9ee692778f013c531219f618d914fa` | `server/src/services/session-handoff-cap.ts` | `—` | sorgente assente su develop |
| `@paperclipai/server/dist/services/task-watchdogs.js` | `bf67fde0444581ce29e69e4782b505a4570360297be2a1124d4c7b885cbe00f1` | `server/src/services/task-watchdogs.ts` | `d4848eeb556ca67b3011f4ea601b7b134c07fa03` | sorgente presente; equivalenza da verificare |
| `@paperclipai/shared/dist/constants.js` | `f9e92cc7a5b8468d81feb7376c206fda0bc190754a4c4905e2c87427b175ff94` | `packages/shared/src/constants.ts` | `6cc765bd814f6f6c422fc5cae9933cdf04a49457` | sorgente presente; equivalenza da verificare |
| `@paperclipai/shared/dist/index.d.ts` | `ebb8c04947d830821f489e8d366f0622282e44c7e6b278eec71abee5f3f61872` | `packages/shared/src/index.ts` | `0fea85e7ecd31bc4628e402007fc144c427cfcab` | sorgente presente; equivalenza da verificare |
| `@paperclipai/shared/dist/index.js` | `ae682188479f4460df70d6933160c5f2e35bb1ed18aca34302604a857bb9f64c` | `packages/shared/src/index.ts` | `0fea85e7ecd31bc4628e402007fc144c427cfcab` | sorgente presente; equivalenza da verificare |
| `@paperclipai/shared/dist/validators/approval.d.ts` | `d33f4fc9cee836b3755a4a943405fc9d2bffabe0ff6585d75c9034cd3e7e3ca5` | `packages/shared/src/validators/approval.ts` | `3abe9e213433cdd9a9d710c600dec8c059f6df25` | sorgente presente; equivalenza da verificare |
| `@paperclipai/shared/dist/validators/approval.js` | `945125e91a57ba22a51db4658c61a535df98363d07d0a4bab7335fd945ea17cc` | `packages/shared/src/validators/approval.ts` | `3abe9e213433cdd9a9d710c600dec8c059f6df25` | sorgente presente; equivalenza da verificare |
| `@paperclipai/shared/dist/validators/index.d.ts` | `5942678c35c48bb58302a820563177e886a41de600659db29a377c8ca5029304` | `packages/shared/src/validators/index.ts` | `71f0c0c99efb30bc72c9c10233b46475e0aff4e8` | sorgente presente; equivalenza da verificare |
| `@paperclipai/shared/dist/validators/index.js` | `924d783fb173ff9be9e924a55149e9a605be2e55bdb2cef6130091639ce392ca` | `packages/shared/src/validators/index.ts` | `71f0c0c99efb30bc72c9c10233b46475e0aff4e8` | sorgente presente; equivalenza da verificare |

## Rami AGE del fork

| Ramo | Punta | Su develop | PR | Patch uniche | Esito del censimento |
| --- | --- | --- | --- | ---: | --- |
| `AGE-4991-transient-retry` | `d14fb9f8d6a2` | no | [#2](https://github.com/Jegor1/paperclip/pull/2) open | 2 | PR esistente; verifica merge/QA |
| `AGE-7375-fork-realign` | `10a124bd484a` | no | — | 4 | sorgenti installati diversi; da integrare o motivare scarto |
| `age-6458-run-model-phases` | `68a58c5e1ae3` | no | [#10](https://github.com/Jegor1/paperclip/pull/10) open | 2 | PR esistente; verifica merge/QA |
| `age-7040-recovery-cleanup` | `22c32223bdbd` | sì | [#18](https://github.com/Jegor1/paperclip/pull/18) merged | — | già in develop |
| `age-7171-recovery-source-owner` | `8d4f6beb4b1d` | no | — | 1 | sorgenti installati diversi; da integrare o motivare scarto |
| `age-7533-operational-sample` | `9c9a9f7af5b5` | no | [#40](https://github.com/Jegor1/paperclip/pull/40) open | 1 | PR esistente; verifica merge/QA |
| `age-7802-patch-1023-wake-orfane` | `878686854349` | no | — | 12 | sorgenti installati diversi; da integrare o motivare scarto |
| `age-7846-wake-blocco-annullato` | `df8d9fd41cc7` | no | — | 14 | sorgenti installati diversi; da integrare o motivare scarto |
| `cto/age-7772-conteggio-0418` | `00ebc54eabf3` | no | [#44](https://github.com/Jegor1/paperclip/pull/44) open | 3 | PR esistente; verifica merge/QA |
| `feat/age-6531-issue-list-filtri-server` | `1166fe3fa5ef` | no | [#39](https://github.com/Jegor1/paperclip/pull/39) open | 2 | PR esistente; verifica merge/QA |
| `feat/age-7480-run-adottabili-scope` | `7f4fb6d2ec4f` | no | [#37](https://github.com/Jegor1/paperclip/pull/37) open | 3 | PR esistente; verifica merge/QA |
| `feat/age-7560-trend-abbonamenti` | `e00136bc6f48` | no | [#42](https://github.com/Jegor1/paperclip/pull/42) open | 2 | PR esistente; verifica merge/QA |
| `feat/age-7565-storico-quote` | `27488c7c0586` | sì | [#43](https://github.com/Jegor1/paperclip/pull/43) merged | — | già in develop |
| `feature/age-6934-verifica-canonica` | `a0594064c391` | no | [#17](https://github.com/Jegor1/paperclip/pull/17) open | 7 | PR esistente; verifica merge/QA |
| `feature/age-7277-review-recovery` | `a3247d9289aa` | no | [#33](https://github.com/Jegor1/paperclip/pull/33) open | 3 | PR esistente; verifica merge/QA |
| `fix/age-5947-verifica-separata-1023` | `56cae089b4c1` | sì | [#3](https://github.com/Jegor1/paperclip/pull/3) merged | — | già in develop |
| `fix/age-5951-verifica-api-ui` | `98b874f82ae9` | no | [#4](https://github.com/Jegor1/paperclip/pull/4) open | 2 | PR esistente; verifica merge/QA |
| `fix/age-6371-risveglio-approvatore` | `51a2e85b39c0` | no | [#5](https://github.com/Jegor1/paperclip/pull/5) open | 3 | PR esistente; verifica merge/QA |
| `fix/age-6372-coda-jegor-verifiche` | `540daf1069e2` | sì | [#8](https://github.com/Jegor1/paperclip/pull/8) merged | — | già in develop |
| `fix/age-6373-ritiro-board-approval` | `627d97c2a89d` | no | [#7](https://github.com/Jegor1/paperclip/pull/7) merged | 3 | PR esistente; verifica merge/QA |
| `fix/age-6541-require-task-for-wake` | `9f5a50dc6727` | no | [#11](https://github.com/Jegor1/paperclip/pull/11) open | 6 | PR esistente; verifica merge/QA |
| `fix/age-6796-riconcilia-patch-live` | `11a98e4c58ed` | no | [#14](https://github.com/Jegor1/paperclip/pull/14) open | 7 | PR esistente; verifica merge/QA |
| `fix/age-6911-recupero-interno` | `6568015af4f4` | no | — | 6 | sorgenti installati diversi; da integrare o motivare scarto |
| `fix/age-6911-recupero-interno-v2` | `27c96bdc1206` | no | [#15](https://github.com/Jegor1/paperclip/pull/15) closed | 6 | PR esistente; verifica merge/QA |
| `fix/age-6911-recupero-interno-v3` | `857b2c865e4e` | no | [#57](https://github.com/Jegor1/paperclip/pull/57) open | 6 | PR esistente; verifica merge/QA |
| `fix/age-7069-assigned-todo-stall` | `d90ecbb1e85e` | no | [#21](https://github.com/Jegor1/paperclip/pull/21) open | 2 | PR esistente; verifica merge/QA |
| `fix/age-7072-admission-legacy-run` | `5483346a0b1d` | sì | [#22](https://github.com/Jegor1/paperclip/pull/22) merged | — | già in develop |
| `fix/age-7073-deferred-liveness` | `679d462c2a04` | sì | [#25](https://github.com/Jegor1/paperclip/pull/25) merged | — | già in develop |
| `fix/age-7074-promote-orphan-deferred` | `f9acf9e8c07c` | sì | [#31](https://github.com/Jegor1/paperclip/pull/31) merged | — | già in develop |
| `fix/age-7075-stale-run-promote` | `20cba01594b8` | sì | [#26](https://github.com/Jegor1/paperclip/pull/26) merged | — | già in develop |
| `fix/age-7076-regressione-age-6889` | `0de25444607d` | sì | [#35](https://github.com/Jegor1/paperclip/pull/35) merged | — | già in develop |
| `fix/age-7104-wake-blocco-annullato` | `2c1accbf0d7c` | no | [#23](https://github.com/Jegor1/paperclip/pull/23) open | 3 | PR esistente; verifica merge/QA |
| `fix/age-7105-allarme-blocker-backlog` | `9ddba66a5f44` | no | [#24](https://github.com/Jegor1/paperclip/pull/24) open | 3 | PR esistente; verifica merge/QA |
| `fix/age-7106-blocker-covered-live` | `c710901ee953` | no | [#28](https://github.com/Jegor1/paperclip/pull/28) open | 3 | PR esistente; verifica merge/QA |
| `fix/age-7180-deliberate-wait` | `c8c89b1d5e51` | no | [#27](https://github.com/Jegor1/paperclip/pull/27) open | 4 | PR esistente; verifica merge/QA |
| `fix/age-7221-legacy-claimed-recovery` | `c4cc8ba55c14` | sì | [#29](https://github.com/Jegor1/paperclip/pull/29) merged | — | già in develop |
| `fix/age-7227-terminated-owner` | `bd382250de13` | sì | [#30](https://github.com/Jegor1/paperclip/pull/30) merged | — | già in develop |
| `fix/age-7228-run-riuscito-senza-disposizione` | `89750cf803a0` | no | [#32](https://github.com/Jegor1/paperclip/pull/32) closed | 5 | PR esistente; verifica merge/QA |
| `fix/age-7927-stato-confine` | `fa88a33a7151` | no | — | 1 | nessuna differenza nei sorgenti installati; fuori perimetro |
| `fix/age-8047-recovery-cycle` | `8114440851f9` | sì | — | — | già in develop |
| `fix/age-8175-dependency-hold` | `f293d7353747` | no | [#49](https://github.com/Jegor1/paperclip/pull/49) open | 3 | PR esistente; verifica merge/QA |
| `fix/age-8291-recovery-todo-blocker` | `fa7e3d385c17` | no | [#50](https://github.com/Jegor1/paperclip/pull/50) merged | 0 | PR esistente; verifica merge/QA |
| `fix/age-8328-interaction-pending-wake` | `d4bcad651983` | no | [#53](https://github.com/Jegor1/paperclip/pull/53) open | 6 | PR esistente; verifica merge/QA |
| `fix/age-8331-blocchi-backlog` | `ebcb9efb3cd6` | no | [#52](https://github.com/Jegor1/paperclip/pull/52) open | 5 | PR esistente; verifica merge/QA |
| `fix/age-8347-blocchi-umani` | `8a6071766fa1` | no | [#58](https://github.com/Jegor1/paperclip/pull/58) open | 5 | PR esistente; verifica merge/QA |
| `fix/age-8360-stale-recovery` | `3d176e53494a` | sì | [#55](https://github.com/Jegor1/paperclip/pull/55) merged | — | già in develop |
| `fix/age-8414-blocked-senza-percorso` | `0974443a1ce4` | sì | [#56](https://github.com/Jegor1/paperclip/pull/56) merged | — | già in develop |
| `fix/age-8470-successful-run-recovery` | `ebc8aa240e14` | no | — | 1 | sorgenti installati diversi; da integrare o motivare scarto |
| `fix/age-8474-assignment-dependency-wake` | `7f89d3740ef7` | no | [#59](https://github.com/Jegor1/paperclip/pull/59) open | 3 | PR esistente; verifica merge/QA |
| `fix/age-8493-legacy-no-wake` | `0a3bb1f7c419` | sì | [#60](https://github.com/Jegor1/paperclip/pull/60) merged | — | già in develop |
| `fix/age-8494-reassigned-queued` | `f81ad17f4e9c` | sì | [#62](https://github.com/Jegor1/paperclip/pull/62) merged | — | già in develop |
| `hotfix/age-8047-recovery-cycle` | `da8743073943` | no | [#47](https://github.com/Jegor1/paperclip/pull/47) open | 0 | PR esistente; verifica merge/QA |
| `hotfix/age-8086-installed-reconciler` | `b3bda3d21a16` | no | [#48](https://github.com/Jegor1/paperclip/pull/48) merged | 1 | PR esistente; verifica merge/QA |
| `integration/age-7371-verifica-wake` | `f2bfd4be9c52` | sì | [#45](https://github.com/Jegor1/paperclip/pull/45) merged | — | già in develop |
| `it/AGE-6400-chiusura-storici` | `41064f68b886` | no | [#6](https://github.com/Jegor1/paperclip/pull/6) open | 26 | PR esistente; verifica merge/QA |
| `it/AGE-6400-patch-gen` | `feec77d52c60` | no | — | 18 | sorgenti installati diversi; da integrare o motivare scarto |
| `it/AGE-7043-callback` | `504851a525d0` | sì | [#20](https://github.com/Jegor1/paperclip/pull/20) merged | — | già in develop |
| `it/AGE-8143-registro-valutazioni` | `3071ac7ac553` | no | [#51](https://github.com/Jegor1/paperclip/pull/51) open | 3 | PR esistente; verifica merge/QA |
| `it/age-4099-ai-locale-label` | `9f4940eb0e97` | no | [#1](https://github.com/Jegor1/paperclip/pull/1) open | 1 | PR esistente; verifica merge/QA |
| `it/age-6935-confine-db` | `b38dfdf2fe1f` | no | [#16](https://github.com/Jegor1/paperclip/pull/16) open | 2 | PR esistente; verifica merge/QA |
| `release/age-6675-coda-board` | `b3e477cbe43d` | no | [#13](https://github.com/Jegor1/paperclip/pull/13) open | 3 | PR esistente; verifica merge/QA |
| `release/age-8317-integrate-master` | `fcb7db4f388a` | no | [#54](https://github.com/Jegor1/paperclip/pull/54) open | 3 | PR esistente; verifica merge/QA |
| `tool/age-7539-campione-0418` | `2e4f46688a64` | no | [#41](https://github.com/Jegor1/paperclip/pull/41) open | 2 | PR esistente; verifica merge/QA |

## Sorgenti mancanti sulla punta develop

- `server/src/services/issue-blocker-cancelled-wakeups.ts`: presente nel ramo `age-7846-wake-blocco-annullato` e nel precedente `age-7802-patch-1023-wake-orfane`; richiede confronto con la patch compilata e integrazione mirata.
- `server/src/services/project-cards.ts` e `server/src/services/session-handoff-cap.ts`: provenienza AGE-5957 (`e3fda70670`), presente in ramo storico; richiede riallineamento alla punta corrente.
- `server/src/services/recovery/ai-connection-recovery.ts` e `server/src/services/recovery/escalation-recovery.ts`: provenienza AGE-5847/AGE-6911, presente in `fix/age-6911-recupero-interno-v3`; richiede integrazione e test di recovery.

## Limiti e prossime prove

- I 33 file `.originale` hanno due hash nel JSON, installato e baseline salvata; i file senza backup richiedono il tarball npm originale per provare il delta byte per byte.
- `git cherry` nel JSON conta le patch equivalenti e quelle uniche per i rami AGE; una patch equivalente non dimostra da sola che l’intero ramo sia stato incorporato.
- Mancano ancora confronto semantico per file, merge autorizzati secondo D2, test mirati e build di `develop` su agenzia-build. Questo documento registra il censimento, non attesta la Verifica del task.
