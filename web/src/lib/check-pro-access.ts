import { and, desc, eq } from "drizzle-orm";
import { db, schema } from "@/lib/db/client";
import { env } from "@/lib/env";
import { dnsMode } from "@/lib/subscription";

export async function checkProAccess(userId: string, now = new Date()) {
  const subs = await db()
    .select()
    .from(schema.subscriptions)
    .where(and(eq(schema.subscriptions.userId, userId), eq(schema.subscriptions.plan, "pro")))
    .orderBy(desc(schema.subscriptions.updatedAt));
  const rank: Record<string, number> = { active: 5, past_due: 4, cancelled: 3, pending: 2, expired: 1 };
  const sub = subs.sort((a, b) => (rank[b.status] ?? 0) - (rank[a.status] ?? 0))[0] ?? null;
  const mode = dnsMode(sub?.status ?? null, sub?.periodEnd ?? null, env().GRACE_DAYS, now);
  return { mode, subscriptionStatus: sub?.status ?? null };
}
