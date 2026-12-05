// Rotte della verifica dei task (AGE-5163): stato, richiesta di modifica, decisione.
import type { Request, Response, Router } from "express";
import type { Db } from "@paperclipai/db";
import { z } from "zod";
import { logActivity } from "../services/activity-log.js";
import { issueVerificationService, type VerificationActor, type VerificationChangePayload } from "../services/issue-verification.js";
import { storicoVerifica } from "../services/verifica-crea-task.js";
import { badRequest } from "../errors.js";
import { getActorInfo } from "./authz.js";

const requestSchema = z.object({
  proposta: z.string().min(1),
  motivo: z.string().min(1),
  approvatoreAgentId: z.string().uuid().nullish(),
});
const decisionSchema = z.object({
  decisione: z.enum(["approva", "respingi"]),
  motivazione: z.string().min(1),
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
    addComment: (issueId: string, body: string, actor: { agentId?: string; userId?: string; runId?: string | null }) => Promise<unknown>;
    wakeup: (agentId: string, options: Record<string, unknown>) => Promise<unknown>;
  },
) {
  const { db } = deps;
  const service = issueVerificationService(db);

  async function loadIssue(req: Request, res: Response) {
    const issue = await deps.getAccessibleResource(req, res, deps.getIssue(req.params.id as string), "Issue not found");
    if (!issue) return null;
    if (!(await deps.assertReadAllowed(req, res, issue))) return null;
    return issue;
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
    res.json(await service.state(issue, info.actorType === "agent" ? info.agentId : null));
  });

  // Storico append-only (AGE-6934): ogni versione della Verifica e della descrizione, con chi l'ha chiesta, l'identità
  // DB che l'ha scritta, quando, il motivo, il testo prima e dopo e l'approvazione.
  router.get("/issues/:id/verifica/storico", async (req, res) => {
    const issue = await loadIssue(req, res);
    if (!issue) return;
    res.json({ issueId: issue.id, revisioni: await storicoVerifica(db, issue.id) });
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
          payload.attuale ?? "(nessuna: è la prima scrittura)",
          "",
          "Proposta:",
          payload.proposta,
        ].join("\n"),
        info.actorType === "agent" ? { agentId: info.agentId ?? undefined, runId: info.runId } : { userId: info.actorId },
      )
      .catch(() => undefined);
    if (payload.approvatoreIndicato) {
      await deps
        .wakeup(payload.approvatoreIndicato.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "verification_change_requested",
          payload: { issueId: issue.id, approvalId: approval.id },
          requestedByActorType: info.actorType,
          requestedByActorId: info.actorId,
          contextSnapshot: {
            source: "issue.verification_change_requested",
            issueId: issue.id,
            taskId: issue.id,
            approvalId: approval.id,
            wakeReason: "verification_change_requested",
          },
        })
        .catch(() => undefined);
    }
    res.status(201).json({ id: approval.id, stato: approval.status, ...payload });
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
