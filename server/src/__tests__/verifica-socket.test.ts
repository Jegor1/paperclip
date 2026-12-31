import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createVerificaSocketServer } from "../services/verifica-socket.js";
import type { JournalEntry } from "../services/verifica-daemon.js";

const ISSUE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const paths: string[] = [];
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe("journal del socket crea-task", () => {
  it("registra anche 400, 404 e 413 prima che una richiesta arrivi al writer", async () => {
    const journal: JournalEntry[] = [];
    const writer = {
      insert: async () => "scritta" as const,
      updateApproved: async () => {},
    };
    const server = createVerificaSocketServer(writer, (entry) => journal.push(entry));
    const dir = mkdtempSync(join(tmpdir(), "verifica-journal-")); paths.push(dir);
    const socketPath = join(dir, "writer.sock");
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const send = (path: string, body: string) => new Promise<number>((resolve, reject) => {
      const req = request({ socketPath, path, method: "POST", headers: { authorization: "Bearer token-segreto" } }, (res) => {
        res.resume(); res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject); req.end(body);
    });
    try {
      expect(await send("/v1/insert", JSON.stringify({ issueId: ISSUE, testo: 7 }))).toBe(400);
      expect(await send("/non-esiste", "{}")).toBe(404);
      expect(await send("/v1/insert", "x".repeat(1_048_577))).toBe(413);
      expect(journal).toEqual([
        { attore: null, operazione: "insert", issueId: ISSUE, esito: "richiesta_non_valida" },
        { attore: null, operazione: "unknown", issueId: null, esito: "operazione_sconosciuta" },
        { attore: null, operazione: "insert", issueId: null, esito: "richiesta_troppo_grande" },
      ]);
      expect(JSON.stringify(journal)).not.toContain("token-segreto");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
