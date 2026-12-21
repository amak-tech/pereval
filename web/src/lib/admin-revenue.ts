import { sql } from "@/lib/db/client";

export type Revenue = {
  currency: string;
  total: string;
  payments: number;
  last30: string;
  previous30: string;
  payments30: number;
  average30: string | null;
  mrr: string;
  subscriptions: number;
  missing: number;
};

export async function adminRevenue(now: Date, store = sql()) {
  // Drizzle отключает сериализацию Date у общего клиента postgres.js.
  const until = now.toISOString();
  const since = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const previous = new Date(now.getTime() - 60 * 86_400_000).toISOString();

  // parent_contract_id уникален. Только исходный счёт даёт вклад в MRR,
  // продления и разовые доплаты по той же подписке идут только в выручку.
  // При создании счёта сумма может отсутствовать, а вебхук обновляет только raw.
  return store<Revenue[]>`
    with paid as (
      select coalesce(i.currency, i.raw->>'currency', s.currency, '?') as currency,
             coalesce(nullif(i.amount, ''), i.raw->>'amount')::numeric as amount,
             i.updated_at as paid_at, s.id is not null as recurring
      from invoices i
      left join subscriptions s on s.parent_contract_id = i.id
        and s.provider = 'lava' and s.periodicity = 'MONTHLY'
        and s.status = 'active' and s.cancelled_at is null
        and s.period_end > ${until}
        and i.kind not in ('topup', 'extra_ip_topup')
      where i.status in ('completed', 'subscription-active') and i.updated_at <= ${until}
    )
    select currency, coalesce(sum(amount), 0)::text as total, count(*)::int as payments,
           coalesce(sum(amount) filter (where paid_at > ${since}), 0)::text as "last30",
           coalesce(sum(amount) filter (where paid_at > ${previous} and paid_at <= ${since}), 0)::text as "previous30",
           count(*) filter (where paid_at > ${since})::int as "payments30",
           round(avg(amount) filter (where paid_at > ${since}), 2)::text as "average30",
           coalesce(sum(amount) filter (where recurring), 0)::text as mrr,
           count(*) filter (where recurring)::int as subscriptions,
           count(*) filter (where amount is null)::int as missing
    from paid group by currency order by currency
  `;
}
