# AGE-11038 — Recupero dei task `blocked` fermi per sempre

## Problema
In produzione 1269 task sono `blocked`. Nessun meccanismo li risveglia: bloccanti già chiusi (~184), nessun bloccante né descrittore (~53), solo descrittore (~33), bloccante vivo ma fermo da >3 giorni (~21), bloccante in backlog (~12). La PR #138 blocca solo i nuovi casi.

## Requisiti
- A. Task `blocked` assegnato a un agente, tutti i bloccanti chiusi (done/cancelled) e pronti (`isDependencyReady`): riportato a `todo`, commento di sistema che spiega il motivo, wake all'agente.
- B. Task `blocked` di un agente senza bloccante vivo, senza interazione/approvazione pendente e senza descrittore con owner agente valido: wake `blocked_without_live_blocker`. Lo stato non cambia.
- C. Bloccante vivo ma in backlog, senza agente, o senza attività da più di 3 giorni: commento sul bloccante e wake all'agente del bloccante (se c'è) altrimenti all'agente del task bloccato (motivo `blocked_blocker_stale`).
- Throttle: stesso task al massimo una volta ogni N ore (default 24, `PAPERCLIP_BLOCKED_RECOVERY_THROTTLE_HOURS`); massimo 50 task per giro (`PAPERCLIP_BLOCKED_RECOVERY_LIMIT`); mai task con `assigneeUserId`.
- Interruttore `PAPERCLIP_BLOCKED_RECOVERY_ENABLED` (default acceso).
- Dentro il servizio di recupero e il giro periodico esistente; wake solo via `enqueueWakeup`; nessuna lettura dal `db` globale dentro transazioni.
- I wake B e C devono passare il filtro delle dipendenze (`DEPENDENCY_BLOCKED_INTERACTION_WAKE_REASONS`), altrimenti un task con bloccanti non risolti li scarta.

## Causa a monte del caso A
Alla chiusura del bloccante Paperclip emette solo un wake `issue_blockers_resolved` (idempotente per stato pronto) e non cambia mai lo stato del dipendente. Se quel wake va perso (agente in pausa, run fallita, wake saltato) o l'agente non cambia stato, il backstop vede un wake già esistente e non riprova mai: il task resta `blocked` con bloccanti chiusi per sempre.
