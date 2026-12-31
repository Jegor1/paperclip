import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configureVerificaWriterFromEnv, getVerificaWriter, setVerificaWriter } from "./verifica-store.js";
import { assertSystemdSocketEnv, readIsolatedVerificaUrl } from "../verifica-writer-daemon.js";

const dirs: string[] = [];
afterEach(() => {
  setVerificaWriter(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("credenziale del demone crea-task", () => {
  const uid = process.getuid?.() ?? 0;
  function credFile(mode: number) {
    const dir = mkdtempSync(join(tmpdir(), "crea-task-"));
    dirs.push(dir);
    const file = join(dir, "url");
    writeFileSync(file, "postgres://x");
    chmodSync(file, mode);
    return file;
  }

  it("rifiuta il demone che gira con l'utente degli agenti", () => {
    expect(() => readIsolatedVerificaUrl(credFile(0o400), {}, { uid, username: "agenzia" })).toThrow(/utente degli agenti/);
    expect(() => readIsolatedVerificaUrl(credFile(0o400), { PAPERCLIP_AGENTI_UTENTE: "robot" }, { uid, username: "robot" }))
      .toThrow(/utente degli agenti/);
  });

  it("rifiuta un file leggibile dal gruppo o da altri, o di un altro utente", () => {
    expect(() => readIsolatedVerificaUrl(credFile(0o440), {}, { uid, username: "paperclip" })).toThrow(/0400 o 0600/);
    expect(() => readIsolatedVerificaUrl(credFile(0o604), {}, { uid, username: "paperclip" })).toThrow(/0400 o 0600/);
    expect(() => readIsolatedVerificaUrl(credFile(0o400), {}, { uid: uid + 1, username: "paperclip" })).toThrow(/0400 o 0600/);
  });

  it("legge solo nel processo del demone con file privato", () => {
    expect(readIsolatedVerificaUrl(credFile(0o400), {}, { uid, username: "paperclip" })).toBe("postgres://x");
    expect(readIsolatedVerificaUrl(credFile(0o600), {}, { uid, username: "paperclip" })).toBe("postgres://x");
  });
});

describe("configurazione del server", () => {
  it("usa il socket senza aprire il file URL di crea-task", () => {
    const socket = join(tmpdir(), "paperclip-crea-task.sock");
    expect(configureVerificaWriterFromEnv({ PAPERCLIP_CREA_TASK_SOCKET: socket })).toBe(getVerificaWriter());
    expect(getVerificaWriter()).not.toBeNull();
    expect(() => configureVerificaWriterFromEnv({ PAPERCLIP_CREA_TASK_DATABASE_URL_FILE: "/file/inesistente" }))
      .toThrow(/riservato al demone/);
  });

  it("fallisce esplicitamente senza socket quando la Verifica separata è obbligatoria", () => {
    expect(() => configureVerificaWriterFromEnv({ PAPERCLIP_VERIFICA_SEPARATA: "obbligatoria" }))
      .toThrow(/senza PAPERCLIP_CREA_TASK_SOCKET/);
  });
});

describe("PROVA 5 (AGE-13208): il demone senza socket di systemd non parte", () => {
  it("rifiuta ambiente senza LISTEN_FDS, con pid diverso o con più descrittori", () => {
    expect(() => assertSystemdSocketEnv({}, 10)).toThrow(/socket passato da systemd/);
    expect(() => assertSystemdSocketEnv({ LISTEN_PID: "11", LISTEN_FDS: "1" }, 10)).toThrow();
    expect(() => assertSystemdSocketEnv({ LISTEN_PID: "10", LISTEN_FDS: "2" }, 10)).toThrow();
    expect(() => assertSystemdSocketEnv({ LISTEN_PID: "10", LISTEN_FDS: "1" }, 10)).not.toThrow();
  });
});
