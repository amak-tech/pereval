import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { expect, it } from "vitest";
import { adminRevenue } from "../admin-revenue";

it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL)("считает выручку по валютам и MRR один раз на действующий контракт", async () => {
  const store = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1, prepare: false });
  // Как в db/client.ts, Drizzle и SQL-запросы используют один клиент.
  drizzle(store);
  const now = new Date("2026-12-01T00:00:00Z");
  try {
    await store`create temp table invoices (like public.invoices including defaults)`;
    await store`create temp table subscriptions (like public.subscriptions including defaults)`;
    expect(await adminRevenue(now, store)).toHaveLength(0);
    await store`
      insert into subscriptions (id, user_id, parent_contract_id, plan, status, period_end) values
        ('pro', 'u', 'first', 'pro', 'active', '2027-01-01'),
        ('ip', 'u', 'extra', 'extra_ip', 'active', '2027-01-01'),
        ('family', 'v', 'family', 'dedicated_family', 'active', '2027-01-01'),
        ('old', 'w', 'old', 'pro', 'active', ${now.toISOString()}),
        ('due', 'x', 'due', 'pro', 'past_due', '2027-01-01'),
        ('cancel', 'y', 'cancel', 'pro', 'cancelled', '2027-01-01')
    `;
    await store`
      insert into invoices (id, ref, email, subscription_id, kind, status, currency, amount, updated_at)
      select id, id, 'test@example.org', sub, kind, status, currency, amount, ${now.toISOString()}::timestamptz - age * interval '24 hours'
      from (values
        ('first', 'pro', 'first', 'completed', 'RUB', '300', 65),
        ('renewal', 'pro', 'renewal', 'completed', 'RUB', '300', 30),
        ('topup', 'pro', 'topup', 'completed', 'RUB', '300', 10),
        ('extra', 'ip', 'extra_ip', 'subscription-active', 'RUB', '199', 1),
        ('family', 'family', 'dedicated_family', 'completed', null, null, 45),
        ('old', 'old', 'first', 'completed', 'USD', '3.99', 60),
        ('due', 'due', 'first', 'completed', 'USD', '3.99', 50),
        ('cancel', 'cancel', 'first', 'completed', 'USD', '3.99', 40),
        ('failed', 'pro', 'renewal', 'failed', 'RUB', '300', 1),
        ('refund', null, 'first', 'refunded', 'USD', '14', 1),
        ('missing', null, 'first', 'completed', 'RUB', null, 0)
      ) as payments(id, sub, kind, status, currency, amount, age)
    `;
    await store`update invoices set raw = '{"amount":14,"currency":"USD"}' where id = 'family'`;

    expect(await adminRevenue(now, store)).toEqual([
      {
        currency: "RUB", total: "1099", payments: 5, mrr: "499", subscriptions: 2,
        last30: "499", previous30: "300", payments30: 3, average30: "249.50", missing: 1,
      },
      {
        currency: "USD", total: "25.97", payments: 4, mrr: "14", subscriptions: 1,
        last30: "0", previous30: "21.98", payments30: 0, average30: null, missing: 0,
      },
    ]);
  } finally {
    await store.end();
  }
});
