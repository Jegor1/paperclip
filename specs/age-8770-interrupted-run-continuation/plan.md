# Piano

1. Test rosso per run `interrupted` senza retry schedulabile e per run orfano
   terminalizzato nella passata; asserire wake durabile, idempotenza e hold.
2. Correggere il recovery nel modulo proprietario, rispettando i gate esistenti.
3. Aggiungere i motivi di skip al risultato e al log di ogni passata.
4. Eseguire i test mirati su agenzia-build, preparare PR verso `develop` e
   passare la revisione a Opus.
