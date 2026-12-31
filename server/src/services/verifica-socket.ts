import { createServer, request, type Server } from "node:http";
import type { VerificaWriter } from "./verifica-store.js";
import { VerificaDaemonError, type JournalEntry } from "./verifica-daemon.js";

const MAX_BODY_BYTES = 1_048_576;
const REQUEST_TIMEOUT_MS = 5_000;
type InsertInput = Parameters<VerificaWriter["insert"]>[0];
type UpdateInput = Parameters<VerificaWriter["updateApproved"]>[0];

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_BODY_BYTES;
}

function isInsertInput(value: unknown): value is InsertInput {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return isUuid(item.issueId) && isUuid(item.companyId) && isText(item.testo)
    && (item.agentId == null || isUuid(item.agentId))
    && (item.userId == null || isText(item.userId));
}

function isUpdateInput(value: unknown): value is UpdateInput {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return isUuid(item.issueId) && isText(item.testo) && isUuid(item.approvalId);
}

function sendJson(res: import("node:http").ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** The daemon accepts exactly the two VerificaWriter operations; it never exposes a TCP listener. */
export function createVerificaSocketServer(writer: VerificaWriter, journal?: (entry: JournalEntry) => void): Server {
  const server = createServer(async (req, res) => {
    const operazione = req.url === "/v1/insert" ? "insert" : req.url === "/v1/update-approved" ? "update-approved" : "unknown";
    let issueId: string | null = null;
    const record = (esito: string) => {
      try { journal?.({ attore: null, operazione, issueId, esito }); } catch { /* il journal non espone il corpo */ }
    };
    if (req.method !== "POST" || (req.url !== "/v1/insert" && req.url !== "/v1/update-approved")) {
      record("operazione_sconosciuta");
      sendJson(res, 404, { error: "operazione_sconosciuta" });
      return;
    }
    try {
      let bytes = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) { record("richiesta_troppo_grande"); sendJson(res, 413, { error: "richiesta_troppo_grande" }); return; }
        chunks.push(chunk);
      }
      let body: unknown;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { record("richiesta_non_valida"); sendJson(res, 400, { error: "richiesta_non_valida" }); return; }
      issueId = body && typeof body === "object" && isUuid((body as Record<string, unknown>).issueId)
        ? (body as { issueId: string }).issueId : null;
      if (req.url === "/v1/insert") {
        if (!isInsertInput(body)) { record("richiesta_non_valida"); sendJson(res, 400, { error: "richiesta_non_valida" }); return; }
        const auth = /^bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
        sendJson(res, 200, { result: await writer.insert({ ...body, actorToken: auth?.[1] ?? null, actorCookie: req.headers.cookie ?? null }) });
      } else {
        if (!isUpdateInput(body)) { record("richiesta_non_valida"); sendJson(res, 400, { error: "richiesta_non_valida" }); return; }
        await writer.updateApproved(body);
        sendJson(res, 200, { result: "aggiornata" });
      }
    } catch (error) {
      if (res.headersSent) return;
      if (error instanceof VerificaDaemonError) sendJson(res, error.status, { error: error.code });
      else { record("scrittura_fallita"); sendJson(res, 503, { error: "scrittura_fallita" }); }
    }
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = REQUEST_TIMEOUT_MS;
  return server;
}

function callSocket(socketPath: string, path: string, body: InsertInput | UpdateInput, token?: string | null, cookie?: string | null): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const { actorToken: _omit, actorCookie: _omitCookie, ...wire } = body as InsertInput;
    const data = Buffer.from(JSON.stringify(wire));
    const req = request({ socketPath, path, method: "POST",
      headers: { "content-type": "application/json", "content-length": data.length,
        ...(token ? { authorization: `Bearer ${token}` } : cookie ? { cookie } : {}) } }, (res) => {
      let bytes = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) { req.destroy(new Error("Risposta del demone troppo grande")); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (res.statusCode !== 200) {
          let code = "";
          try { code = String((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: unknown }).error ?? ""); } catch { /* corpo non JSON */ }
          reject(Object.assign(new Error(`Demone crea-task: HTTP ${res.statusCode ?? 0}`), { status: res.statusCode ?? 0, code }));
          return;
        }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { reject(new Error("Risposta del demone non valida")); }
      });
      res.on("error", reject);
    });
    const timer = setTimeout(() => req.destroy(new Error("Timeout del demone crea-task")), REQUEST_TIMEOUT_MS);
    req.on("error", reject);
    req.on("close", () => clearTimeout(timer));
    req.end(data);
  });
}

export function createSocketVerificaWriter(socketPath: string): VerificaWriter {
  return {
    async insert(input) {
      const response = await callSocket(socketPath, "/v1/insert", input, input.actorToken, input.actorCookie) as { result?: unknown };
      if (response?.result !== "scritta" && response?.result !== "uguale" && response?.result !== "diversa") {
        throw new Error("Risposta insert del demone non valida");
      }
      return response.result;
    },
    async updateApproved(input) {
      const response = await callSocket(socketPath, "/v1/update-approved", input) as { result?: unknown };
      if (response?.result !== "aggiornata") throw new Error("Risposta update del demone non valida");
    },
  };
}
