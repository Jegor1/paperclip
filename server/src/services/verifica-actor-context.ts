import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestHandler } from "express";

/**
 * Il bearer con cui l'attore ha chiamato il server, tenuto solo in memoria per la durata della richiesta.
 * Serve a un solo scopo: inoltrarlo al demone crea-task, che lo valida da sé (AGE-13208). Mai in log o risposte.
 */
const storage = new AsyncLocalStorage<{ token: string | null; cookie: string | null }>();

function sessionCookie(header: string | undefined): string | null {
  const pairs = (header ?? "").split(";").map((part) => part.trim()).filter((part) => {
    const name = part.slice(0, part.indexOf("="));
    return /^(?:__Secure-)?(?:better-auth|paperclip-[a-zA-Z0-9-]+)\.session_token$/.test(name);
  });
  return pairs.length ? pairs.join("; ") : null;
}

export function verificaActorContextMiddleware(): RequestHandler {
  return (req, _res, next) => {
    const match = /^bearer\s+(\S+)\s*$/i.exec(req.header("authorization") ?? "");
    const token = req.actor.type === "agent" ? match?.[1] ?? null : null;
    const cookie = req.actor.type === "board" && req.actor.source === "session"
      ? sessionCookie(req.header("cookie")) : null;
    storage.run({ token, cookie }, next);
  };
}

export function currentVerificaActorToken(): string | null {
  return storage.getStore()?.token ?? null;
}

export function currentVerificaActorCookie(): string | null {
  return storage.getStore()?.cookie ?? null;
}
