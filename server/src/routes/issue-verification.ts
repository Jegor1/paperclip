// Rotte della verifica dei task (AGE-5163): stato, richiesta di modifica, decisione.
import type { Request, Response, Router } from "express";
import type { Db } from "@paperclipai/db";
import { z } from "zod";
import { logActivity } from "../services/activity-log.js";
import { issueVerificationService, type VerificationActor, type VerificationChangePayload } from "../services/issue-verification.js";
import { agents } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { parseVerifica, validateVerificaText, VERIFICA_HEADING } from "../services/issue-verification.js";
import { readStoricoVerifica, readStoredVerifica, verificaView, withAuthoritativeVerifica, writeFirstVerifica } from "../services/verifica-store.js";
import { getActorInfo } from "./authz.js";
import type { verificationApproverWork } from "../services/verification-approver-work.js";
import { logger } from "../middleware/logger.js";

const requestSchema = z.object({
  proposta: z.string().min(1),
  motivo: z.string().min(1),
  approvatoreAgentId: z.string().uuid().nullish(),
});
const firstWriteSchema = z.object({ testo: z.string().min(1), approvalId: z.string().uuid().optional() });
const decisionSchema = z.object({
  decisione: z.enum(["approva", "respingi"]),
  motivazione: z.string().min(1),
});

const reassignSchema = z.object({
  approvatoreAgentId: z.string().uuid(),
  motivo: z.string().min(30),
});

type IssueRow = { id: string; companyId: string; identifier: string | null; description: string | null; assigneeAgentId: string | null };

export function registerIssueVerificationRoutes(
  router: Router,
  deps: {
    db: Db;
    getIssue: (id: string) => Promise<IssueRow | null>;
    getAccessibleResource: (req: Request, res: Response, promise: Promise<IssueRow | null>, message: string) => Promise<IssueRow | null>;
    assertReadAllowed: (req: Request, res: Response, issue: IssueRow) => Promise<boolean>;
    assertMutationAllowed: (req: Request, res: Response, issue: IssueRow) => Promise<unknown>;
    applyDescription: (issueId: string, description: string, actor: VerificationActor) => Promise<unknown>;
    addComment: (issueId: string, body: string, actor: { agentId?: string; userId?: string; runId?: string | null }) => Promise<unknown>;
    wakeup: (agentId: string, options: Record<string, unknown>) => Promise<unknown>;
    /** task dell'approvatore e suo risveglio, idempotente (AGE-6371) */
    approverWork: ReturnType<typeof verificationApproverWork>;
    /** chiude il task dell'approvatore dopo la decisione, con il commento di prova */
    closeIssue: (issueId: string, comment: string) => Promise<unknown>;
  },
) {
  const { db } = deps;
  const service = issueVerificationService(db, { applyDescription: deps.applyDescription });

  async function loadStoredIssue(req: Request, res: Response) {
    const issue = await deps.getAccessibleResource(req, res, deps.getIssue(req.params.id as string), "Issue not found");
    if (!issue) return null;
    if (!(await deps.assertReadAllowed(req, res, issue))) return null;
    return issue;
  }

  async function loadIssue(req: Request, res: Response) {
    const issue = await loadStoredIssue(req, res);
    if (!issue) return null;
    return withAuthoritativeVerifica(db, issue);
  }

  function actorOf(req: Request): { info: ReturnType<typeof getActorInfo>; actor: VerificationActor } {
    const info = getActorInfo(req);
    return {
      info,
      actor: info.actorType === "agent" ? { agentId: info.agentId } : { userId: info.actorId },
    };
  }

  router.get("/issues/:id/verifica", async (req, res) => {
    const issue = await loadIssue(req, res);
    if (!issue) return;
    const info = getActorInfo(req);
    res.json({
      ...(await service.state(issue, info.actorType === "agent" ? info.agentId : null)),
      separata: verificaView(issue.verificaSalvata, issue.description),
    });
  });

  // Storico append-only (AGE-6934): ogni versione della Verifica e della descrizione, con l'identità che l'ha scritta.
  router.get("/issues/:id/verifica/storico", async (req, res) => {
    const issue = await loadStoredIssue(req, res);
    if (!issue) return;
    res.json({ issueId: issue.id, revisioni: await readStoricoVerifica(db, issue.id) });
  });

  // Prima scrittura su un task che non ha Verifica (richiesta di Jegor, routine, task vecchio). La scrive solo la
  // connessione esclusiva di crea-task; dopo è immutabile e si cambia con /verifica/richieste.
  router.post("/issues/:id/verifica", async (req, res) => {
    // Per decidere se la copia manca serve la descrizione salvata, non quella ricostruita dalla riga autorevole.
    const issue = await loadStoredIssue(req, res);
    if (!issue) return;
    const parsed = firstWriteSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Serve testo: l'elenco delle condizioni", parsed.error.issues);
    if (req.actor.type === "agent" && !(await deps.assertMutationAllowed(req, res, issue))) return;
    if (parseVerifica(issue.description).count > 0) {
      throw conflict("Il task ha già la sua Verifica: si cambia solo con una richiesta approvata (POST /api/issues/<id>/verifica/richieste).",
        { code: "verifica_presente" });
    }
    const problem = validateVerificaText(parsed.data.testo);
    if (problem) throw unprocessable(`Verifica non valida, ${problem}.`, { code: "verifica_non_valida" });
    const { info, actor } = actorOf(req);
    // Prima la riga autorevole: se la connessione esclusiva manca (ed è richiesta) o fallisce, niente cambia e niente 201.
    const scrittura = await writeFirstVerifica({ issueId: issue.id, companyId: issue.companyId, testo: parsed.data.testo,
      agentId: actor.agentId ?? null, userId: actor.userId ?? null, approvalId: parsed.data.approvalId ?? null });
    // "gia-presente" qui vuol dire lo stesso testo, rimasto in tabella da un tentativo la cui copia nella descrizione
    // non era riuscita: si completa la copia. Un testo diverso è già 409 (verifica_presente_diversa).
    const base = (issue.description ?? "").replace(/\s+$/g, "");
    const nextDescription = `${base}${base ? "\n\n" : ""}${VERIFICA_HEADING}\n\n${parsed.data.testo.trim()}\n`;
    if (scrittura !== "non-configurata") {
      // La Verifica è già scritta e vince sulla descrizione in ogni lettura: una copia nella descrizione non
      // riuscita non la annulla, si riallinea alla lettura (withAuthoritativeVerifica).
      await deps.applyDescription(issue.id, nextDescription, actor)
        .catch((error) => logger.error({ err: error, issueId: issue.id }, "Verifica scritta, copia nella descrizione non riuscita"));
    } else {
      await deps.applyDescription(issue.id, nextDescription, actor);
    }
    await logActivity(db, {
      companyId: issue.companyId, actorType: info.actorType, actorId: info.actorId, agentId: info.agentId, runId: info.runId,
      action: "issue.verifica_written", entityType: "issue", entityId: issue.id,
      details: { testo: parsed.data.testo.trim(), via: scrittura === "scritta" ? "crea-task" : "descrizione" },
    });
    res.status(201).json({ verifica: verificaView(await readStoredVerifica(db, issue.id), nextDescription) });
  });

  router.post("/issues/:id/verifica/richieste", async (req, res) => {
    const issue = await loadIssue(req, res);
    if (!issue) return;
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Richiesta non valida: servono proposta, motivo e (per gli agenti) approvatoreAgentId", parsed.error.issues);
    if (req.actor.type === "agent" && !(await deps.assertMutationAllowed(req, res, issue))) return;
    const { info, actor } = actorOf(req);
    const { approval, payload } = await service.requestChange({
      issue,
      actor,
      proposta: parsed.data.proposta,
      motivo: parsed.data.motivo,
      approvatoreAgentId: parsed.data.approvatoreAgentId ?? null,
    });
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: info.actorType,
      actorId: info.actorId,
      agentId: info.agentId,
      runId: info.runId,
      action: "issue.verification_change_requested",
      entityType: "issue",
      entityId: issue.id,
      details: {
        approvalId: approval.id,
        richiedente: payload.richiedente,
        approvatoreIndicato: payload.approvatoreIndicato,
        motivo: payload.motivo,
        attuale: payload.attuale,
        proposta: payload.proposta,
      },
    });
    await deps
      .addComment(
        issue.id,
        [
          `**Richiesta di modifica della verifica** (${approval.id})`,
          `Richiedente: ${payload.richiedente.nome ?? "board"} (${(payload.richiedente.vendor ?? ["board"]).join("+")})`,
          payload.approvatoreIndicato
            ? `Approvatore indicato: ${payload.approvatoreIndicato.nome} (${payload.approvatoreIndicato.vendor.join("+")})`
            : "Approvatore: board",
          `Motivo: ${payload.motivo}`,
          "",
          "Verifica attuale:",
          payload.attuale,
          "",
          "Proposta:",
          payload.proposta,
        ].join("\n"),
        info.actorType === "agent" ? { agentId: info.agentId ?? undefined, runId: info.runId } : { userId: info.actorId },
      )
      .catch(() => undefined);
    // L'approvatore riceve un task suo e viene svegliato su quello (AGE-6371). Un errore non perde la richiesta:
    // resta in payload.risveglio e il giro del server (o POST .../risveglio) lo ritenta.
    const risveglio = payload.approvatoreIndicato
      ? await deps.approverWork
        .ensure(approval.id, { actorType: info.actorType === "agent" ? "agent" : "user", actorId: info.actorId })
        .catch((error) => {
          logger.error({ err: error, approvalId: approval.id }, "lavoro dell'approvatore non preparato: lo ritenta il giro del server");
          return null;
        })
      : null;
    res.status(201).json({ id: approval.id, stato: approval.status, ...payload, ...(risveglio ? { risveglio } : {}) });
  });

  // Retry del risveglio (AGE-6371): stesso task, stessa richiesta. Lo chiedono il richiedente, l'approvatore indicato
  // o Jegor; non decide niente.
  router.post("/issues/:id/verifica/richieste/:requestId/risveglio", async (req, res) => {
    const issue = await loadIssue(req, res);
    if (!issue) return;
    const request = (await service.requestsFor(issue.id)).find((a) => a.id === req.params.requestId);
    if (!request) throw notFound("Richiesta di modifica non trovata su questo task");
    if (request.status !== "pending") throw conflict(`La richiesta è già ${request.status}.`, { code: "richiesta_chiusa" });
    const payload = request.payload as unknown as VerificationChangePayload;
    if (!payload.approvatoreIndicato) throw unprocessable("La richiesta non ha un approvatore indicato: decide Jegor.", { code: "approvatore_mancante" });
    const info = getActorInfo(req);
    if (req.actor.type === "agent" && info.agentId !== request.requestedByAgentId && info.agentId !== payload.approvatoreIndicato.agentId) {
      throw forbidden("Il risveglio lo chiedono il richiedente, l'approvatore indicato o Jegor.");
    }
    const risveglio = await deps.approverWork.ensure(request.id, {
      actorType: info.actorType === "agent" ? "agent" : "user",
      actorId: info.actorId,
    });
    res.json({ id: request.id, stato: request.status, risveglio });
  });

  // Riassegnazione di una richiesta pendente (AGE-12128): Direzione, CTO e Jegor. Proposta, motivo e hash restano.
  router.post("/issues/:id/verifica/richieste/:requestId/riassegna", async (req, res) => {
    const issue = await loadIssue(req, res);
    if (!issue) return;
    const parsed = reassignSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Riassegnazione non valida: servono approvatoreAgentId e motivo (almeno 30 caratteri)", parsed.error.issues);
    const { info, actor } = actorOf(req);
    const result = await service.reassign({
      issue,
      requestId: req.params.requestId as string,
      approvatoreAgentId: parsed.data.approvatoreAgentId,
      motivo: parsed.data.motivo,
      actor,
      isBoard: req.actor.type === "board",
    });
    const chi = result.by.nome ?? "board";
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: info.actorType,
      actorId: info.actorId,
      agentId: info.agentId,
      runId: info.runId,
      action: "issue.verification_change_reassigned",
      entityType: "issue",
      entityId: issue.id,
      details: {
        approvalId: result.approval.id,
        riassegnataDa: chi,
        da: result.precedente,
        a: result.nuovo,
        motivo: parsed.data.motivo.trim(),
        propostaHash: result.payload.propostaHash,
        attualeHash: result.payload.attualeHash,
      },
    });
    await deps
      .addComment(
        issue.id,
        [
          `**Richiesta di modifica della verifica riassegnata** (${result.approval.id})`,
          `Riassegnata da: ${chi}`,
          `Da: ${result.precedente?.nome ?? "board"} (${(result.precedente?.vendor ?? ["board"]).join("+")})`,
          `A: ${result.nuovo.nome} (${result.nuovo.vendor.join("+")})`,
          `Motivo: ${parsed.data.motivo.trim()}`,
          `Proposta e hash invariati (proposta ${result.payload.propostaHash}).`,
        ].join("\n"),
        info.actorType === "agent" ? { agentId: info.agentId ?? undefined, runId: info.runId } : { userId: info.actorId },
      )
      .catch(() => undefined);
    const risveglio = await deps.approverWork
      .reassignWork(result.approval.id, { actorType: info.actorType === "agent" ? "agent" : "user", actorId: info.actorId })
      .catch((error) => {
        logger.error({ err: error, approvalId: result.approval.id }, "lavoro del nuovo approvatore non preparato: lo ritenta il giro del server");
        return null;
      });
    res.json({ id: result.approval.id, stato: result.approval.status, ...result.payload, ...(risveglio ? { risveglio } : {}) });
  });

  router.post("/issues/:id/verifica/richieste/:requestId/decisione", async (req, res) => {
    const issue = await loadIssue(req, res);
    if (!issue) return;
    const parsed = decisionSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Decisione non valida: servono decisione (approva|respingi) e motivazione", parsed.error.issues);
    const { info, actor } = actorOf(req);
    const result = await service.decide({
      issue,
      requestId: req.params.requestId as string,
      decision: parsed.data.decisione,
      motivazione: parsed.data.motivazione,
      actor,
      isBoard: req.actor.type === "board",
    });
    const decisione = (result.payload as VerificationChangePayload).decisione!;
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: info.actorType,
      actorId: info.actorId,
      agentId: info.agentId,
      runId: info.runId,
      action: decisione.esito === "approvata" ? "issue.verification_change_approved" : "issue.verification_change_rejected",
      entityType: "issue",
      entityId: issue.id,
      details: {
        issueIdentifier: issue.identifier,
        approvalId: result.approval.id,
        approvatore: decisione.approvatore,
        motivazione: decisione.motivazione,
        richiedente: result.payload.richiedente,
        attuale: result.payload.attuale,
        proposta: result.payload.proposta,
      },
    });
    await deps
      .addComment(
        issue.id,
        [
          `**Modifica della verifica ${decisione.esito}** (${result.approval.id})`,
          `Decisa da: ${decisione.approvatore.board ? "Jegor (board)" : decisione.approvatore.nome} (${(decisione.approvatore.vendor ?? ["board"]).join("+")})`,
          `Richiedente: ${result.payload.richiedente.nome ?? "board"} (${(result.payload.richiedente.vendor ?? ["board"]).join("+")})`,
          `Motivazione: ${decisione.motivazione}`,
        ].join("\n"),
        info.actorType === "agent" ? { agentId: info.agentId ?? undefined, runId: info.runId } : { userId: info.actorId },
      )
      .catch(() => undefined);
    await deps.approverWork
      .closeWork({
        companyId: issue.companyId,
        approvalId: result.approval.id,
        esito: decisione.esito,
        originalRef: issue.identifier ?? issue.id,
        close: deps.closeIssue,
      })
      .catch((error) => logger.error({ err: error, approvalId: result.approval.id }, "task dell'approvatore non chiuso dopo la decisione"));
    if (result.requesterAgentId) {
      await deps
        .wakeup(result.requesterAgentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "verification_change_decided",
          payload: { issueId: issue.id, approvalId: result.approval.id, esito: decisione.esito },
          requestedByActorType: info.actorType,
          requestedByActorId: info.actorId,
          contextSnapshot: {
            source: "issue.verification_change_decided",
            issueId: issue.id,
            taskId: issue.id,
            approvalId: result.approval.id,
            wakeReason: "verification_change_decided",
          },
        })
        .catch(() => undefined);
    }
    res.json({ id: result.approval.id, stato: result.approval.status, ...result.payload });
  });
}

/** Riga del KO gravità 2 nel formato DEMERITO del registro meriti: colpisce l'agente nominato, anche a task aperto. */
export function verificaTamperDemerit(identifier: string, agentName: string): string {
  return `DEMERITO ${identifier} «${agentName}» gravità 2: KO Verifica modificata da ${agentName}`;
}

/**
 * Tentativo di cambiare la Verifica fuori dalle vie ammesse (AGE-5951): si registra una volta per richiesta, con
 * attore (dall'autenticazione, mai dal corpo), task, testo proposto e ora, e per un agente si scrive il KO nel task.
 */
export async function rejectVerificaTamper(input: {
  db: Db;
  req: Request;
  issue: { id: string; companyId: string; identifier: string | null };
  proposta: string;
  campo: "descrizione" | "verifica";
  via: string;
  addSystemComment: (issueId: string, body: string) => Promise<unknown>;
}): Promise<never> {
  const { db, req, issue } = input;
  const info = getActorInfo(req);
  const agentName = info.agentId
    ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, info.agentId)).then((rows) => rows[0]?.name ?? info.agentId)
    : null;
  await logActivity(db, {
    companyId: issue.companyId,
    actorType: info.actorType,
    actorId: info.actorId,
    agentId: info.agentId,
    runId: info.runId,
    action: "issue.verifica_tamper_rejected",
    entityType: "issue",
    entityId: issue.id,
    details: { campo: input.campo, proposta: input.proposta, via: input.via, tentatoIl: new Date().toISOString() },
  });
  if (agentName) {
    // Il registro meriti (impiegato.py) dà una VALUTAZIONE a chi ha chiuso il task, e solo a task chiuso: il KO va
    // a chi ha tentato, quindi la riga è un DEMERITO di sistema con il nome dell'agente, contato una volta per commento.
    const nome = agentName.replace(/[«»\r\n]/g, "").trim();
    await input.addSystemComment(
      issue.id,
      verificaTamperDemerit(issue.identifier ?? issue.id, nome) + "\n\n"
        + `Tentativo respinto con 403 (${input.via}): la Verifica si scrive solo alla creazione del task e si cambia solo con una richiesta approvata (AGE-5951).`,
    );
  }
  throw forbidden(
    "Modifica rifiutata: la Verifica del task è immutabile e la scrive solo crea-task (AGE-5163, AGE-5951). Il tentativo è registrato"
      + (agentName ? " con un KO gravità 2." : ".")
      + " Se va davvero cambiata: pc.chiedi_modifica_verifica(task, proposta, motivo, approvatore) oppure POST /api/issues/<id>/verifica/richieste.",
    { code: "verifica_immutabile" },
  );
}
