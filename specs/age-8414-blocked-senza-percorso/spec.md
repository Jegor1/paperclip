# AGE-8414 · `blocked` solo con un percorso di sblocco

## Problema
La route PATCH controlla il percorso di sblocco solo quando il task entra in
`blocked` (`existing.status !== "blocked"`). Restano aperti due varchi:
- la creazione di un task già `blocked` senza bloccatori, interazioni o motivo;
- una modifica che toglie l'ultimo bloccatore (o azzera il motivo) a un task già
  `blocked`, che resta così fermo senza che nessuno lo svegli (es. AGE-8317).

## Invariante (servizio `issues`)
Un task può restare `blocked` solo con almeno uno di:
1. un bloccatore `blocks` non chiuso (non `done`/`cancelled`);
2. un'interazione pendente attiva o un'approvazione `pending` collegata;
3. un `unblockDescriptor` strutturato: responsabile (`agentId`, `userId` o
   `board`) e azione concreta (almeno 20 caratteri e 3 parole, non una frase
   vaga come «in attesa», «waiting», «tbd»).

Si applica in `issueService.create` (stato iniziale `blocked`) e in
`issueService.update` quando la scrittura arriva da un attore (agente o utente)
e tocca il percorso: entrata in `blocked`, `blockedByIssueIds` impostato, o
`unblockDescriptor` cambiato, con stato finale `blocked`. Le scritture di
sistema del recupero (che aprono una recovery action intestata al board) restano
fuori: non sono il varco segnalato e romperle fermerebbe il recupero.
Errore: 422 `blocked_without_path` con messaggio che spiega le tre vie.

## Riparazione dei casi esistenti
Comando applicativo `pnpm blockers:repair-orphans` (anteprima di default,
`--apply` per scrivere, `--company <id>`, `--json`):
- seleziona i task `blocked` senza nessuno dei percorsi sopra e senza recovery
  action attiva/escalated (quella è un percorso intestato al board);
- li porta in `todo` tramite il servizio, scrive un commento di audit e una riga
  di activity log `issue.blocked_orphan_repaired`;
- accoda un solo wake all'assegnatario agente per task (chiave di idempotenza
  per task); task senza agente: solo `todo`, nessun wake;
- idempotente: alla seconda esecuzione non trova più orfani e non scrive nulla;
- i task che nel frattempo hanno un percorso valido (es. AGE-8317 con
  descriptor) restano invariati.

## Fatto quando
Vedi `## Verifica` di AGE-8414.
