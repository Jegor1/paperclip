import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestHandler } from "express";

/**
 * Il bearer con cui l'attore ha chiamato il server, tenuto solo in memoria per la durata della richiesta.
 * Serve a un solo scopo: inoltrarlo al demone crea-task, che lo valida da sé (AGE-13208). Mai in log o risposte.
 */
const storage = new AsyncLocalStorage<{ token: string }>();

export function verificaActorContextMiddleware(): RequestHandler {
  return (req, _res, next) => {
    const match = /^bearer\s+(\S+)\s*$/i.exec(req.header("authorization") ?? "");
    if (!match) { next(); return; }
    storage.run({ token: match[1]! }, next);
  };
}

export function currentVerificaActorToken(): string | null {
  return storage.getStore()?.token ?? null;
}
