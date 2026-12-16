# Piano · AGE-8805

1. Aggiungere i permessi specifici ai grant esistenti, con scope riconosciuto per task, utente e agente.
2. Scrivere test di route per assenza del grant, concessione, revoca e perimetro diverso.
3. Applicare guard nelle route di chiavi agente, ciclo di delega e follow-up; mantenere i guard dei profili tool e coprirli in test.
4. Verificare su agenzia-build, registrare audit e risultati, ottenere revisione indipendente, aprire PR verso `develop`.

## Coordinamento

Il lavoro è in un worktree separato da AGE-8777. Le modifiche a `issues.ts` non toccano la finalizzazione del run di AGE-8777 né la coda dei task AGE-8750/AGE-8770.
