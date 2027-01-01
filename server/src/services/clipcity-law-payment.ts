import { and, eq, isNull, sql } from "drizzle-orm";
import { clipcityAccounts, clipcityLawyerCalls, clipcityLedger, clipcityParams, type Db } from "@paperclipai/db";

export interface LawSearchPayment {
  companyId: string;
  requesterAgentId: string;
  lawyerAgentId: string;
  query: string;
}

/** A missing price is a configuration error; the tool never trusts a caller-supplied fee. */
export function settleClipcityLawSearch(db: Db) {
  return async ({ companyId, requesterAgentId, lawyerAgentId, query }: LawSearchPayment): Promise<void> => {
    const [price] = await db.select({ valueJson: clipcityParams.valueJson }).from(clipcityParams)
      .where(and(eq(clipcityParams.companyId, companyId), eq(clipcityParams.key, "law_search_cost_coins"))).limit(1);
    const costCoins = price?.valueJson;
    if (typeof costCoins !== "number" || !Number.isSafeInteger(costCoins) || costCoins <= 0) {
      throw new Error("law_search price is not configured");
    }
    if (requesterAgentId === lawyerAgentId) throw new Error("law_search requires a distinct task requester");

    // Lock the payer before summing the append-only ledger. Concurrent law searches for the same
    // payer then see each other's debit, so only affordable calls can commit.
    const paid = await db.transaction(async (tx) => {
      const [payer] = await tx.select({ id: clipcityAccounts.id }).from(clipcityAccounts)
        .where(and(eq(clipcityAccounts.companyId, companyId), eq(clipcityAccounts.ownerAgentId, requesterAgentId),
          eq(clipcityAccounts.kind, "agent"), isNull(clipcityAccounts.closedAt))).limit(1).for("update");
      if (!payer) throw new Error("law_search requester has no open account");
      const [recipient] = await tx.select({ id: clipcityAccounts.id }).from(clipcityAccounts)
        .where(and(eq(clipcityAccounts.companyId, companyId), eq(clipcityAccounts.ownerAgentId, lawyerAgentId),
          eq(clipcityAccounts.kind, "agent"), isNull(clipcityAccounts.closedAt))).limit(1);
      if (!recipient) throw new Error("law_search lawyer has no open account");

      const [balance] = await tx.select({ coins: sql<string>`coalesce(sum(${clipcityLedger.amountCoins}), 0)` }).from(clipcityLedger)
        .where(and(eq(clipcityLedger.companyId, companyId), eq(clipcityLedger.accountId, payer.id), eq(clipcityLedger.applied, true)));
      const affordable = BigInt(balance?.coins ?? "0") >= BigInt(costCoins);
      const [call] = await tx.insert(clipcityLawyerCalls).values({ companyId, requesterAgentId, question: query,
        costCoins, paid: affordable, proceededAtOwnRisk: !affordable }).returning({ id: clipcityLawyerCalls.id });
      if (!affordable) return false;

      const period = new Date().toISOString().slice(0, 7);
      await tx.insert(clipcityLedger).values([
        { companyId, accountId: payer.id, kind: "lawyer", amountCoins: -costCoins, period,
          sourceRef: `lawyer:${call!.id}:debit`, description: "Law search fee" },
        { companyId, accountId: recipient.id, kind: "lawyer", amountCoins: costCoins, period,
          sourceRef: `lawyer:${call!.id}:credit`, description: "Law search fee" },
      ]);
      return true;
    });
    if (!paid) throw new Error("Insufficient coins for law_search; proceed at your own responsibility");
  };
}
