import { and, eq, gte, inArray, isNull, lt, lte, ne } from "drizzle-orm";
import { z } from "zod";
import { agents, clipcityPayGrades, heartbeatRuns, issueComments, issues, type Db } from "@paperclipai/db";

const row = z.object({}).passthrough();
async function registry<T extends z.ZodType>(entries: T, key: "giri" | "valutazioni" | "punti",
  companyId: string, source: "registro" | "valutazioni" | "punti",
  params: { da: string; a: string; limite: number }, read: VerifiedPerformanceReader): Promise<z.infer<T>[]> {
  const parsed = z.object({ troncato: z.boolean() }).passthrough()
    .safeParse(await read(companyId, source, params));
  if (!parsed.success) throw new Error(`Incomplete or truncated verified performance ${key}`);
  const rows = z.array(entries).safeParse(parsed.data[key]);
  if (!rows.success) throw new Error(`Incomplete or truncated verified performance ${key}`);
  if (!parsed.data.troncato) return rows.data as z.infer<T>[];
  const start = Date.parse(params.da), end = Date.parse(params.a);
  if (!rows.data.length || !Number.isFinite(start) || !Number.isFinite(end) || end - start <= 1)
    throw new Error(`Incomplete or truncated verified performance ${key}`);
  const middle = new Date(start + Math.floor((end - start) / 2)).toISOString();
  const [left, right] = await Promise.all([
    registry(entries, key, companyId, source, { ...params, a: middle }, read),
    registry(entries, key, companyId, source, { ...params, da: middle }, read),
  ]);
  return [...left, ...right];
}
const runEvidence = row.extend({ runId: z.string().uuid(), issueId: z.string().uuid().nullable().optional(), agentId: z.string().uuid() });
const verdictEvidence = row.extend({ id: z.string(), giroId: z.string().uuid(), agentId: z.string().uuid(),
  valutazione: z.enum(["OK", "KO"]), ts: z.string() });
const pointEvidence = row.extend({ id: z.string(), eventoId: z.string(), agentId: z.string().uuid(),
  punti: z.number(), ts: z.string() });

export type VerifiedPerformanceReader = (companyId: string, key: "registro" | "valutazioni" | "punti",
  params: { da: string; a: string; limite: number }) => Promise<unknown>;

function median(values: number[]) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Registry evidence is obtained from the installed, server-owned evaluation plugin. */
export async function verifiedPerformanceScores(db: Db, companyId: string, earnedMonth: string,
  payoutDay: string, read: VerifiedPerformanceReader) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(earnedMonth) || !/^\d{4}-\d{2}-\d{2}$/.test(payoutDay))
    throw new Error("Invalid bonus period");
  const start = new Date(`${earnedMonth}-01T00:00:00Z`);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  const payout = new Date(`${payoutDay}T00:00:00Z`);
  if (Number.isNaN(payout.getTime()) || payout.getTime() < end.getTime()) throw new Error("Invalid bonus payout day");
  const heldBy = new Date(payout.getTime() - 30 * 24 * 60 * 60 * 1000);
  const limit = 1000;
  const period = { da: start.toISOString(), a: end.toISOString(), limite: limit };
  const giri = await registry(runEvidence, "giri", companyId, "registro", period, read);
  const valutazioni = await registry(verdictEvidence, "valutazioni", companyId, "valutazioni",
    { ...period, a: payout.toISOString() }, read);
  const punti = await registry(pointEvidence, "punti", companyId, "punti", period, read);
  const workers = await db.select({ id: agents.id, role: agents.role, reportsTo: agents.reportsTo,
    class: clipcityPayGrades.class }).from(agents)
    .innerJoin(clipcityPayGrades, and(eq(clipcityPayGrades.companyId, companyId), eq(clipcityPayGrades.role, agents.role)))
    .where(and(eq(agents.companyId, companyId), eq(agents.lifecycleState, "ready"), ne(agents.status, "terminated")));
  const closed = await db.select({ id: issues.id, agentId: issues.assigneeAgentId }).from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.status, "done"),
      gte(issues.completedAt, start), lt(issues.completedAt, end), lte(issues.completedAt, heldBy)));
  const ids = closed.map((task) => task.id);
  const realRuns = ids.length ? await db.select({ id: heartbeatRuns.id, issueId: heartbeatRuns.issueId,
    agentId: heartbeatRuns.agentId }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.issueId, ids),
      eq(heartbeatRuns.status, "succeeded"))) : [];
  const proofComments = ids.length ? await db.select({ issueId: issueComments.issueId,
    runId: issueComments.createdByRunId, body: issueComments.body }).from(issueComments)
    .where(and(eq(issueComments.companyId, companyId), inArray(issueComments.issueId, ids),
      isNull(issueComments.deletedAt))) : [];
  const backedRuns = new Set(giri.filter((giro) => giro.issueId)
    .map((giro) => `${giro.runId}:${giro.issueId}:${giro.agentId}`));
  const provenRuns = new Set(realRuns.filter((run) => backedRuns.has(`${run.id}:${run.issueId}:${run.agentId}`))
    .filter((run) => proofComments.some((comment) => comment.issueId === run.issueId
      && comment.runId === run.id && /^PROVA \d+:/m.test(comment.body)))
    .map((run) => `${run.issueId}:${run.agentId}:${run.id}`));
  const eligible = closed.filter((task) => task.agentId &&
    [...provenRuns].some((proof) => proof.startsWith(`${task.id}:${task.agentId}:`)));
  const eligibleRuns = new Map<string, string[]>();
  for (const task of eligible) eligibleRuns.set(task.id,
    realRuns.filter((run) => run.issueId === task.id && run.agentId === task.agentId
      && provenRuns.has(`${run.issueId}:${run.agentId}:${run.id}`)).map((run) => run.id));

  const counts = new Map<string, number>();
  const quality = new Map<string, number>();
  for (const task of eligible) {
    const agentId = task.agentId!;
    counts.set(agentId, (counts.get(agentId) ?? 0) + 1);
    const related = valutazioni.filter((v) => v.agentId === agentId && eligibleRuns.get(task.id)?.includes(v.giroId))
      .sort((a, b) => b.ts.localeCompare(a.ts));
    if (!related.length) throw new Error(`Missing verified evaluation for held task ${task.id}`);
    quality.set(agentId, (quality.get(agentId) ?? 0) + (related[0]?.valutazione === "OK" ? 1 : 0));
  }
  const q = new Map(workers.map((worker) => [worker.id,
    (quality.get(worker.id) ?? 0) / Math.max(1, counts.get(worker.id) ?? 0)]));
  const assessed = workers.filter((worker) => (counts.get(worker.id) ?? 0) > 0);
  const qAverage = assessed.length ? assessed.reduce((sum, worker) => sum + (q.get(worker.id) ?? 0), 0) / assessed.length : 0;
  const scores = new Map<string, number>();
  for (const worker of workers) {
    const peers = workers.filter((peer) => peer.role === worker.role);
    const typical = Math.max(1, median(peers.map((peer) => counts.get(peer.id) ?? 0)));
    const capacity = Math.min(1, (counts.get(worker.id) ?? 0) / typical);
    const seen = new Set<string>();
    let merit = 0, demerit = 0;
    for (const point of punti.filter((p) => p.agentId === worker.id)) {
      const key = point.eventoId;
      if (seen.has(key)) continue;
      seen.add(key);
      if (point.punti > 0) merit += point.punti;
      else demerit += point.punti;
    }
    const net = Math.min(10, merit) + demerit;
    const pointFactor = Math.max(0.6, Math.min(1.4, 1 + 0.04 * net));
    scores.set(worker.id, Math.max(0, Math.min(2,
      capacity * (qAverage > 0 ? (q.get(worker.id) ?? 0) / qAverage : 0) * pointFactor)));
  }
  return workers.map((worker) => {
    const own = scores.get(worker.id) ?? 0;
    const team = workers.filter((member) => member.reportsTo === worker.id);
    if (!team.length || !["middle_manager", "executive"].includes(worker.class)) return { agentId: worker.id, p: own };
    const teamAverage = team.reduce((sum, member) => sum + (scores.get(member.id) ?? 0), 0) / team.length;
    const ownWeight = worker.class === "executive" ? 0.3 : 0.4;
    return { agentId: worker.id, p: Math.max(0, Math.min(2, ownWeight * own + (1 - ownWeight) * teamAverage)) };
  });
}
