import { moneyEntries, moneyEntrySales } from "@/db/schema";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { blockedSalesMessage } from "../lib/guard";

/**
 * Throws PRECONDITION_FAILED if any of these sales is in an active Money info entry. Otherwise removes the
 * inactive (reverted) links to them, so the caller can delete the sales (the FK is ON DELETE RESTRICT).
 * Reverted entries keep revertedAmount for display. Call it in the same transaction as the delete.
 */
export async function assertSalesNotInMoneyInfo(tx: any, saleEventIds: string[]) {
    if (saleEventIds.length === 0) return;
    const links = await tx
        .select({ entryId: moneyEntries.id, entryDate: moneyEntries.entryDate })
        .from(moneyEntrySales)
        .innerJoin(moneyEntries, eq(moneyEntries.id, moneyEntrySales.entryId))
        .where(and(inArray(moneyEntrySales.saleEventId, saleEventIds), eq(moneyEntrySales.active, true)));
    const msg = blockedSalesMessage(links);
    if (msg) throw new TRPCError({ code: "PRECONDITION_FAILED", message: msg });
    await tx.delete(moneyEntrySales)
        .where(and(inArray(moneyEntrySales.saleEventId, saleEventIds), eq(moneyEntrySales.active, false)));
}
