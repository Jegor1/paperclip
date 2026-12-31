# AGE-8350 · Migrazione unica delle richieste umane storiche

Padre: AGE-8326 (decisione tecnica, punto 5). Base: AGE-8347 (gate dei blocchi), AGE-8348 (richiesta
condivisa per perimetro esatto), AGE-8349 (policy R1–R8, scadenza, esito unico). Rilascio in produzione: AGE-8334.

## Specify

1. Comando applicativo `scripts/migrate-human-requests.ts` (servizio `humanRequestMigrationService`):
   - `--company <id>` obbligatorio; senza `--apply` è **anteprima**: classifica ogni voce e non scrive nulla.
   - `--apply --run-id <id>` applica; il run id finisce nell'audit di ogni scrittura.
   - `--census` stampa il censimento delle catene.
   - `--route IT=<agentId> --route Sicurezza=<agentId> --route CTO=<agentId>`; senza flag i destinatari si
     cercano per nome/ruolo fra gli agenti attivi. Se il destinatario manca il comando si ferma prima di scrivere.
2. **Voci**: ogni task aperto (non `done`/`cancelled`, visibile) assegnato a un utente. Agenti in attesa = task
   con agente assegnato bloccati da quel task (`blocks` entranti), altrimenti il padre se ha un agente.
   Voci senza agente in attesa: `untouched` (operazioni del board su task umani che non bloccano agenti).
3. **Classificazione** (pura, `classifyHistoricalHumanRequest`):
   - materia dal marcatore di `per-jegor` «Materia riservata: R<n>» (o `[R<n>]` nel titolo);
   - `convert`: una sola materia R1–R8 e policy AGE-8349 ok;
   - `reroute`: policy rifiuta per comando/secret/collegamento/test → IT/Sicurezza/CTO; senza materia →
     responsabile (`reportsTo`) dell'agente in attesa, altrimenti CTO;
   - `uncertain` → CTO con audit: più materie diverse, R9 (proposta, non nel perimetro R1–R8 della policy),
     «Impegno di Jegor» che blocca un agente, materia R1–R8 ma contenuto vietato (segnali in conflitto).
     Mai inoltrata a Jegor, mai unita ad altre per somiglianza.
4. **Perimetro esatto** di una `convert`: `decisionKind` = materia, `action` = `historical_request`,
   `resources` = righe dell'elenco puntato sotto un titolo «Perimetro» della descrizione se presente, altrimenti
   `text-sha256:<digest del titolo senza AGE-n e della descrizione normalizzati negli spazi>`. Stesso testo =
   stessa chiave = stessa richiesta condivisa; testo diverso (anche simile) = chiave diversa.
5. **Applicazione** per voce, idempotente:
   - `convert`: `requestOrSubscribe` su ogni agente in attesa (una card per chiave, gli altri si iscrivono);
     il task umano passa `cancelled` con commento (chiave, richiesta, run id); se un'altra voce ha già creato la
     stessa chiave il commento dice «doppione di AGE-n».
   - `reroute`/`uncertain`: il task passa all'agente destinatario (`todo`, nessun utente) con commento che cita
     regola e motivo; gli archi `blocks` restano (ora agente→agente, ammessi dal gate).
   - audit `activity_log` `issue.human_request_migrated` con `{ runId, decision, category, key, requestId }`;
     una voce già migrata (stessa azione sullo stesso task) non riscrive audit né commento.
6. **Ripartenza**: il task umano annullato chiude il blocco; il backstop `reconcileResolvedDependencyWakeBackstop`
   sveglia gli agenti bloccati senza blocchi aperti (salta chi ha una richiesta pendente: lo sveglierà l'esito);
   le voci rimandate sono `todo` assegnate a un agente e le prende il riconciliatore dei task assegnati.
   Nessuna patch ai singoli blocchi.
7. **Censimento** (`--census`): per ogni task agente aperto risale gli archi `blocks` con bloccante aperto fino
   ai terminali; conta le catene con terminale assegnato a un utente, divise in `lawful`/`forbidden`/`uncertain`
   con lo stesso classificatore. Prima/dopo: l'anteprima stampa i conteggi per decisione, il censimento le catene.

## Clarify

- Archi obsoleti: un arco da un task umano annullato è già risolto per il grafo; lo si lascia perché porta al
  backstop e all'esito «bloccante annullato» (AGE-9022). Toglierlo prima della sveglia la perderebbe.
- Addressee della richiesta = l'utente assegnatario del task storico.
- La scadenza delle richieste convertite è quella predefinita di AGE-8349 (72 h): nessun silenzio vale sì.

## Plan

- `server/src/services/human-request-migration.ts`: classificatore puro, `plan`, `apply`, `census`.
- `scripts/migrate-human-requests.ts`: CLI.
- Test `server/src/__tests__/human-request-migration.test.ts` su postgres embedded con fixture storiche.

## Tasks

1. Test rossi: classificatore (convert/reroute/uncertain/untouched); anteprima non scrive; due apply → stesso
   stato, audit e richieste senza doppioni; doppioni storici su una sola card; censimento 0 catene a utente dopo.
2. Servizio. 3. CLI. 4. typecheck + vitest.

## Analyze

- Rischio perimetro esteso: la chiave usa il testo esatto o l'elenco esplicito; nessun raggruppamento fuzzy.
- Rischio doppia card: `requestOrSubscribe` serializza per chiave (advisory lock + indice parziale).
- Rischio di scrivere a metà: ogni passo è idempotente; un secondo `--apply` completa le voci rimaste.
