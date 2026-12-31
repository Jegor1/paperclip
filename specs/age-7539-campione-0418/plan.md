# Piano
- `packages/db/src/campione-0418/verifica.ts`: lettura «## Verifica» identica a `verifica.estrai_sezione()`.
- `anonimizza.ts`: HMAC con chiave casuale per esecuzione; testo con stessa classe di caratteri, righe «## Verifica» intatte; UUID pseudonimi.
- `campione.ts`: selezione a pagine (keyset su created_at,id) con tetti; export e completezza (righe vs `count()`); attese 0418.
- `sorgente.ts`: postgres.js con `default_transaction_read_only=on` + transazione READ ONLY REPEATABLE READ + controllo `transaction_read_only`.
- `importa.ts` + `applyMigrationsThrough()` in `client.ts`: DB vuoto → 0333 → insert a colonne esplicite → migrazioni successive → conteggi.
- `cli.ts`: `esporta` / `importa`; log senza ID, testi, URL; uscita solo nel polmone.
