# AGE-9151 · Rebase di #71 e #83 su develop

## Contesto
develop ha ricevuto #77 (ripresa automatica per quota del fornitore, backoff in
`provider-quota-backoff`) e #79 (hold legacy di un giro interrotto da riavvio
riconciliato dall'assegnatario, `reconcileLegacyHoldWithAgent`).

## Cosa resta di #71
Rebase pulito: i due commit AGE-8770 (sweep dei lock stantii, vincolo del
fallback dei giri interrotti) restano come sono.

## Cosa resta di #83
- **Superato da #79**: consegna dell'hold legacy all'assegnatario con wake
  `issue_execution_reconciliation_needed`. Tenerlo darebbe due wake per lo stesso giro.
- **Superato da #77**: backoff e ripresa per quota (monitor su in_progress,
  ripresa quando la quota torna, limite per agente per passata).
- **Delta ancora utile**: un giro fallito per quota *strutturata*
  (`errorCode` o `errorFamily` = `provider_quota`) dopo i tentativi legacy riceve
  un hold legacy della board, che precede la corsia quota di #77 e la blocca per
  sempre. Il delta lo rilascia al sistema (`handed_back`) prima del controllo
  dell'hold e non ne crea uno nuovo per quel giro.

## Requisiti
1. Hold legacy attivo/escalated (o con replay bloccato) di un giro quota strutturato
   dell'assegnatario: rilasciato, evidenza `providerQuotaRelease`, attività registrata.
2. Decisione di riconciliazione della board già presa: non toccata.
3. Hold che protegge un ripristino del workspace: non toccato.
4. `adapter_failed` con testo che somiglia a una quota: resta alla board, nessun replay.
5. Task in revisione: invariato.
