import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertCredentialIsolated } from "./verifica-store.js";

// AGE-5951: la credenziale di crea-task vale solo se gli agenti non la leggono.
describe("assertCredentialIsolated", () => {
  const uid = process.getuid?.() ?? 0;
  function credFile(mode: number) {
    const file = join(mkdtempSync(join(tmpdir(), "crea-task-")), "url");
    writeFileSync(file, "postgres://x");
    chmodSync(file, mode);
    return file;
  }

  it("rifiuta il server che gira con l'utente degli agenti", () => {
    expect(() => assertCredentialIsolated(credFile(0o400), {}, { uid, username: "agenzia" })).toThrow(/stesso utente degli agenti/);
    expect(() => assertCredentialIsolated(credFile(0o400), { PAPERCLIP_AGENTI_UTENTE: "robot" }, { uid, username: "robot" }))
      .toThrow(/stesso utente degli agenti/);
  });

  it("rifiuta un file leggibile dal gruppo o da altri, o di un altro utente", () => {
    expect(() => assertCredentialIsolated(credFile(0o440), {}, { uid, username: "paperclip" })).toThrow(/0400 o 0600/);
    expect(() => assertCredentialIsolated(credFile(0o604), {}, { uid, username: "paperclip" })).toThrow(/0400 o 0600/);
    expect(() => assertCredentialIsolated(credFile(0o400), {}, { uid: uid + 1, username: "paperclip" })).toThrow(/0400 o 0600/);
  });

  it("accetta un file 0400 o 0600 del server, con un utente diverso da quello degli agenti", () => {
    expect(() => assertCredentialIsolated(credFile(0o400), {}, { uid, username: "paperclip" })).not.toThrow();
    expect(() => assertCredentialIsolated(credFile(0o600), {}, { uid, username: "paperclip" })).not.toThrow();
  });
});
