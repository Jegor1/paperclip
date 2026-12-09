import { describe, expect, it } from "vitest";
import { assertSocketIsolated } from "./verifica-writer-daemon.js";

const sock = (mode: number, uid = 1001) => ({ mode, uid, isSocket: () => true });

describe("assertSocketIsolated", () => {
  it("accetta un socket 0600 di un utente diverso dagli agenti", () => {
    expect(() => assertSocketIsolated(sock(0o140600), 1000)).not.toThrow();
  });
  it("rifiuta permessi per gruppo o altri", () => {
    expect(() => assertSocketIsolated(sock(0o140660), 1000)).toThrow(/0600/);
    expect(() => assertSocketIsolated(sock(0o140606), 1000)).toThrow(/0600/);
  });
  it("rifiuta un socket dell'utente degli agenti", () => {
    expect(() => assertSocketIsolated(sock(0o140600, 1000), 1000)).toThrow(/agenti/);
  });
  it("rifiuta un descrittore che non è un socket", () => {
    expect(() => assertSocketIsolated({ mode: 0o100600, uid: 1, isSocket: () => false })).toThrow(/socket/);
  });
});
