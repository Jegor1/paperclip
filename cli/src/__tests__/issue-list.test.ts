import { Command } from "commander";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { registerIssueCommands } from "../commands/client/issue.js";

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const ASSIGNEE_AGENT_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const PARENT_ID = "629269e2-aeea-4cfe-ac41-01c26f0a7ec5";

function createProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({
    writeOut: () => {},
    writeErr: () => {},
  });
  registerIssueCommands(program);
  return program;
}

async function run(args: string[]): Promise<void> {
  await createProgram().parseAsync([
    ...args,
    "--api-base", "http://localhost:3100",
    "--api-key", "board-token",
  ], { from: "user" });
}

function jsonResponse(body: unknown, init: ResponseInit = { status: 200 }): Response {
  return new Response(JSON.stringify(body), init);
}

function stubFetchReturning(body: unknown) {
  const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(body)));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Mock del server che proietta le righe ai campi richieste (come projectIssueListRows). */
function stubFetchProjectingIssues(fullRows: Record<string, unknown>[]) {
  const fetchMock = vi.fn().mockImplementation((url: string | URL | Request) => {
    const fieldsParam = new URL(String(url)).searchParams.get("fields");
    let body: unknown = fullRows;
    if (fieldsParam) {
      const fields = fieldsParam.split(",").map((f) => f.trim()).filter(Boolean);
      body = fullRows.map((row) => {
        const out: Record<string, unknown> = {};
        for (const field of fields) {
          if (Object.hasOwn(row, field)) out[field] = row[field];
        }
        return out;
      });
    }
    return Promise.resolve(jsonResponse(body));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("issue list server-side filters (AGE-6531)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.PAPERCLIP_API_KEY;
    delete process.env.PAPERCLIP_API_URL;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the previous request shape when no new option is given", async () => {
    const fetchMock = stubFetchReturning([]);

    await run(["issue", "list", "-C", COMPANY_ID, "--status", "blocked"]);

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://localhost:3100/api/companies/${COMPANY_ID}/issues?status=blocked`,
    );
  });

  it("sends limit, fields, parentId and q to the server", async () => {
    const fetchMock = stubFetchReturning([]);

    await run([
      "issue", "list", "-C", COMPANY_ID,
      "--status", "blocked",
      "--assignee-agent-id", ASSIGNEE_AGENT_ID,
      "--project-id", PROJECT_ID,
      "--parent-id", PARENT_ID,
      "--limit", "5",
      "--fields", "identifier,title",
      "--q", "recovery",
    ]);

    const expected = new URLSearchParams();
    expected.set("status", "blocked");
    expected.set("assigneeAgentId", ASSIGNEE_AGENT_ID);
    expected.set("projectId", PROJECT_ID);
    expected.set("parentId", PARENT_ID);
    expected.set("limit", "5");
    expected.set("fields", "identifier,title");
    expected.set("q", "recovery");
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `http://localhost:3100/api/companies/${COMPANY_ID}/issues?${expected.toString()}`,
    );
  });

  it("sends --match to the server as q and still refines the rows locally", async () => {
    // Il server (mock) trova due righe; la rifinitura locale su
    // identifier/title/description tiene solo la prima, come prima della patch.
    const rows = [
      { identifier: "AGE-1", title: "recovery handler", description: null, status: "blocked" },
      { identifier: "AGE-2", title: "unrelated", description: "mentions recovery elsewhere", status: "blocked" },
    ];
    const fetchMock = stubFetchReturning(rows);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await run(["issue", "list", "-C", COMPANY_ID, "--match", "recovery handler"]);

    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.searchParams.get("q")).toBe("recovery handler");
    const printed = logSpy.mock.calls.map((call) => String(call[0]));
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain("AGE-1");
  });

  it("prefers --q over --match for the server parameter", async () => {
    const fetchMock = stubFetchReturning([]);

    await run([
      "issue", "list", "-C", COMPANY_ID,
      "--q", "server search",
      "--match", "local refine",
    ]);

    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.searchParams.get("q")).toBe("server search");
  });

  it("rejects an invalid or non-positive --limit before calling the server", async () => {
    const fetchMock = stubFetchReturning([]);
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);

    await expect(run(["issue", "list", "-C", COMPANY_ID, "--limit", "0"])).rejects.toThrow(
      "process.exit(1)",
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("--limit must be a positive integer"),
    );

    await expect(run(["issue", "list", "-C", COMPANY_ID, "--limit", "abc"])).rejects.toThrow(
      "process.exit(1)",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("projects the inline output to the requested fields", async () => {
    stubFetchReturning([{ identifier: "AGE-1", title: "solo due campi" }]);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await run(["issue", "list", "-C", COMPANY_ID, "--fields", "identifier,title"]);

    expect(logSpy).toHaveBeenCalledWith("identifier=AGE-1 title=solo due campi");
  });

  it("keeps --match results when --fields narrows the projection (QA case)", async () => {
    // Caso esatto del QA: il server trova AGE-1 per il titolo «recovery» e
    // proietta le righe ai campi della richiesta. Con --match la CLI deve
    // chiedere al server anche i campi necessari alla rifinitura locale
    // (identifier/title/description) e poi proiettare l'output ai soli campi
    // richiesti: il risultato valido non deve sparire (stampa []).
    const rows = [
      { identifier: "AGE-1", title: "recovery", description: null, status: "blocked" },
      { identifier: "AGE-2", title: "unrelated", description: null, status: "todo" },
    ];
    const fetchMock = stubFetchProjectingIssues(rows);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await run([
      "issue", "list", "-C", COMPANY_ID,
      "--match", "recovery",
      "--fields", "identifier,status",
      "--json",
    ]);

    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.searchParams.get("q")).toBe("recovery");
    const fields = (url.searchParams.get("fields") ?? "").split(",");
    expect(fields).toEqual(expect.arrayContaining(["identifier", "status", "title", "description"]));

    // Output proiettato ai soli campi richiesti, con il match conservato.
    const printed = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
    expect(printed).toEqual([{ identifier: "AGE-1", status: "blocked" }]);
  });

  it("rejects --limit values that are not a plain positive integer (5abc, 5.9)", async () => {
    // QA case: parseInt("5abc") === 5 e parseInt("5.9") === 5 non devono
    // passare inosservati: la stringa intera va validata prima della conversione.
    const fetchMock = stubFetchReturning([]);
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);

    for (const bad of ["5abc", "5.9"]) {
      await expect(
        run(["issue", "list", "-C", COMPANY_ID, "--limit", bad]),
      ).rejects.toThrow("process.exit(1)");
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--limit must be a positive integer"),
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});