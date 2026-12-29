import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { assertNotOlderThanInstalled, installedCommit } from "../commands/install.js";

const corrente = "1".repeat(40);
const nuovo = "2".repeat(40);
const risposta = (status: string) => vi.fn(async (_f: string, _a: string[]) => ({ stdout: JSON.stringify({ status }), stderr: "" }));

describe("nessun rilascio all'indietro (AGE-9188)", () => {
  it("accetta una versione che contiene quella installata", async () => {
    for (const status of ["ahead", "identical"]) {
      await expect(assertNotOlderThanInstalled("Jegor1/paperclip", corrente, nuovo, risposta(status), false)).resolves.toBeUndefined();
    }
  });

  it("rifiuta una versione più vecchia o divergente", async () => {
    for (const status of ["behind", "diverged"]) {
      await expect(assertNotOlderThanInstalled("Jegor1/paperclip", corrente, nuovo, risposta(status), false)).rejects.toThrow("does not contain the installed commit");
    }
  });

  it("confronta sul repo giusto, dall'installata alla nuova", async () => {
    const run = risposta("ahead");
    await assertNotOlderThanInstalled("Jegor1/paperclip", corrente, nuovo, run, false);
    expect(run.mock.calls[0]![1].at(-1)).toBe(`https://api.github.com/repos/Jegor1/paperclip/compare/${corrente}...${nuovo}`);
  });

  it("rifiuta se il confronto non si può fare", async () => {
    const rotto = vi.fn(async () => { throw new Error("rete giù"); });
    await expect(assertNotOlderThanInstalled("Jegor1/paperclip", corrente, nuovo, rotto, false)).rejects.toThrow("--allow-older");
  });

  it("lascia passare con --allow-older, con lo stesso commit o senza commit installato noto", async () => {
    const run = risposta("behind");
    await expect(assertNotOlderThanInstalled("Jegor1/paperclip", corrente, nuovo, run, true)).resolves.toBeUndefined();
    await expect(assertNotOlderThanInstalled("Jegor1/paperclip", nuovo, nuovo, run, false)).resolves.toBeUndefined();
    await expect(assertNotOlderThanInstalled("Jegor1/paperclip", null, nuovo, run, false)).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("legge il commit installato dal manifest git o dal build-info di un'installazione npm", () => {
    expect(installedCommit({ source: "git", sha: corrente.toUpperCase(), payloadPath: "/inesistente" } as any)).toBe(corrente);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-installato-"));
    const info = path.join(dir, "node_modules", "@paperclipai", "server", "dist");
    fs.mkdirSync(info, { recursive: true });
    fs.writeFileSync(path.join(info, "build-info.json"), JSON.stringify({ commit: corrente }));
    expect(installedCommit({ payloadPath: dir } as any)).toBe(corrente);
    // manifest npm con lo sha di una vecchia installazione git (caso reale del 10/12): vince il build-info
    expect(installedCommit({ source: "npm", sha: nuovo, payloadPath: dir } as any)).toBe(corrente);
    expect(installedCommit({ payloadPath: path.join(dir, "no") } as any)).toBeNull();
    expect(installedCommit(null)).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
