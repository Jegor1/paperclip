# AGE-8638 · mappa recovery e wake del pacchetto 2026.1023.0

Gli SHA-256 identificano i file JavaScript installati censiti nella PR #63 e ricontrollati sul pacchetto corrente. Il commit è l’ultimo commit del corrispondente sorgente TypeScript sul branch `age-8638-recovery-wake-source`; non è un confronto byte per byte fra JS compilato e TS.

| Sorgente | SHA-256 JS installato | Commit sorgente | Esito |
| --- | --- | --- | --- |
| `server/src/services/execution-recovery-resolution.ts` | `58d6effe6a75c07d745f7f55b3ed23662b14473038ca644a85091ec36aacfa00` | `3d176e5349` | scarto: risoluzione di esecuzione generica già in `develop`; i tre nuovi wake non la chiamano |
| `server/src/services/heartbeat/queue.ts` | `d445bacce611d0ab39dfd42ffec261eea412e1dfac760ed03a35a6545309eeb8` | `c4a37e4dbc` | portato in questa PR |
| `server/src/services/heartbeat/run-control.ts` | `23485ed3701b7836fd685a86c2fda8dbf5e19da4a2b4c1981937ba63afa0d3b8` | `d4848eeb55` | scarto: stop e annullo dei run già in `develop`; la nuova ammissione è in `queue.ts` |
| `server/src/services/heartbeat/run-preparation.ts` | `e875e9c040bfe189b141f8879a83239a7f887cdc7702589d4e3001ff9fd8c0be` | `b102867be2` | portato in questa PR |
| `server/src/services/heartbeat/task-markdown.ts` | `b7c7be17e5d1e6e60e591b1f0d8b6b07c2305279aa1e81acfe9bf403d64959aa` | `c9b78dc2e0` | già coperto dalla PR #65 (prompt compatto) |
| `server/src/services/heartbeat.ts` | `cef8f4af6093e5003e0fb722c5b9b8fcb788edd5a366d1cb8ce4f07b73178676` | `48fbe3737e` | portato in questa PR |
| `server/src/services/issue-blocker-cancelled-wakeups.ts` | `200d79e5fd8f2dab45e2b3d8a7e85571ae85dde7e25c3694b1e5c106afe13126` | `b102867be2` | portato in questa PR |
| `server/src/services/legacy-execution-recovery.ts` | `810461f8e6261d64158b533cfd6d59abc534a1111ed071978215a9f11521c968` | `45a566c80f` | scarto: recupero dei run legacy già in `develop`; i nuovi recuperi usano moduli dedicati |
| `server/src/services/recovery/ai-connection-recovery.ts` | `60c77dc4f610401408d1c3e6284f85181938406a92ec8c00ee77252ab8f80325` | `97bf799494` | portato in questa PR |
| `server/src/services/recovery/deferred-wake-liveness.ts` | `3d6582329700910555a3704a57f91a9f0ab81180ca83554f8d5ab879045d01c7` | `3a295125f1` | scarto: età dei wake differiti già in `develop`, non coinvolta nei tre flussi |
| `server/src/services/recovery/disposition-repair.ts` | `2a9de0758ebd084291d3950b2a01699320a0b23eb014dd42e224e081cc345962` | `d4848eeb55` | scarto: riparazione dello stato finale già in `develop`, distinta dai nuovi wake |
| `server/src/services/recovery/escalation-recovery.ts` | `5339740b0ccee8f7ed6c0280dc54763629bda43ef44d9d4f6ef33d784f3d9b5a` | `48fbe3737e` | portato in questa PR |
| `server/src/services/recovery/issue-graph-liveness.ts` | `022275e802b7d2060678c77c956ea1342b9c205eb1e5b063ceafeef4d9d3694e` | `d4848eeb55` | scarto: verifica generica del grafo già in `develop`; AGE-6911 usa `recovery-gaps.ts` |
| `server/src/services/recovery/orphan-deferred-promotion.ts` | `e92f829f255cad4c8d464aa8a92c70ac4405cd4ca615908300db48f516b6697f` | `f9acf9e8c0` | scarto: promozione dei wake orfani già in `develop`, non chiamata dai nuovi moduli |
| `server/src/services/recovery/service.ts` | `67c37652ca8cca4c1ebc1711984cc04b4a8a1893de6674b33c6f06be2035f628` | `d9911470d8` | scarto: coordinatore generico già in `develop`; i nuovi hook sono in `index.ts` e `heartbeat.ts` |
| `server/src/services/recovery/stranded-notice.ts` | `6489e9dffc133b463cdecc6881179c112795c9f02a1366c6db2c2b261f0d7e0a` | `c3b802eb44` | portato in questa PR |

| `server/src/index.ts` | `923d362563060e4efdb8429ea29a831949b136c37b08b31191e67438bc1eb068` | `48fbe3737e` | portato in questa PR: pianificazione dei recuperi |
| `server/src/routes/issues.ts` | `c514c2edcdef044b65e64cb0d697dc88af861559aa165ff8a07099cdb77f5b20` | `70c06ec93d` | portato in questa PR: route e recupero dei blocchi |
| `server/src/services/issue-catena.ts` | `f305d79f99f3da4f3ebea6a542d67f2cc20193e23d84c996cedfcefa8f2c4df2` | `70c06ec93d` | portato in questa PR: catena dei blocchi |
| `server/src/services/issues.ts` | `380ba286ab7ff23fd081823d3ff9ba55e9ef9c9fca7e7b8c3a7505c5d7e2a6e4` | `d78e31a330` | portato in questa PR: wake post-commit |
| `server/src/services/native-runtime/status-decision-committer.ts` | `954eba3b6f7cc45d7c30764d2280a252f83c1c11d5f745d595d47691c4f3a437` | `70c06ec93d` | portato in questa PR: commit dello stato |
| `server/src/modules/run-dispatch/index.ts` | `bb1740c4318b3b1b0b1c95780b6dc2f13299f556f0e02389d736958ce0ea19cc` | `45a566c80f` | scarto: guardia di dispatch già in `develop`; la nuova eccezione è in `heartbeat/queue.ts` |

## Integrazione

I tre moduli nuovi e le loro chiamate da `server/src/index.ts`, `server/src/services/heartbeat.ts`, `server/src/services/issues.ts`, `server/src/services/heartbeat/queue.ts` e `server/src/services/heartbeat/run-preparation.ts` provengono dai commit sorgente dei branch `fix/age-6911-recupero-interno-v3` e `age-7846-wake-blocco-annullato`. I commit sono stati portati dopo il prompt compatto della PR #65. Le patch di `recovery-gaps.ts`, `recovery-guards.ts` e `recovery-proof.ts` completano il recupero interno di AGE-6911.

Le voci scartate riguardano il recupero generico, i wake differiti o il controllo di run già presenti su `develop`; i tre flussi richiesti sono collegati direttamente nei file portati. `task-markdown.ts` appartiene alla PR #65 e resta qui come dipendenza.
