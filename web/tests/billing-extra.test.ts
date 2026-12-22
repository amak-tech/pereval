import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCache } from "@/lib/env";

const { state, schemaMock } = vi.hoisted(() => {
  const makeTable = (name: string) =>
    new Proxy({ __table: name } as Record<string, unknown>, {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return `${name}.${String(prop)}`;
      },
    });
  return {
    state: {
      users: [] as { id: string; email: string }[],
      subscriptions: [] as {
        id: string;
        userId: string;
        plan: string;
        provider: string;
        parentContractId: string | null;
        offerId: string | null;
        currency: string | null;
        periodicity: string;
        status: "pending" | "active" | "past_due" | "cancelled" | "expired";
        startedAt: Date | null;
        periodEnd: Date | null;
        providerPeriodEnd?: Date | null;
        cancelledAt: Date | null;
        lastEventAt: Date | null;
        createdAt: Date;
        updatedAt: Date;
      }[],
      invoices: [] as {
        id: string;
        ref: string;
        email: string;
        userId: string | null;
        subscriptionId: string | null;
        kind: "first" | "renewal" | "extra_ip" | "topup";
        status: string;
        amount: string | null;
        currency: string | null;
        paymentUrl: string | null;
        raw: unknown;
        createdAt: Date;
        updatedAt: Date;
      }[],
      userPolicy: [] as { userId: string; disabledCategories: string[]; preferredRegion: string | null }[],
      adminMails: [] as { subject: string; text: string }[],
      userMails: [] as { to: string; subject: string }[],
    },
    schemaMock: {
      auditLog: makeTable("auditLog"),
      users: makeTable("users"),
      subscriptions: makeTable("subscriptions"),
      invoices: makeTable("invoices"),
      userPolicy: makeTable("userPolicy"),
      accessTokens: makeTable("accessTokens"),
      boundIps: makeTable("boundIps"),
      settings: makeTable("settings"),
    },
  };
});

// Простой интерпретатор drizzle-операций на in-memory массивах
vi.mock("@/lib/db/client", () => {
  const selectFrom = (tbl: { __table: string }) => {
    const rows = () => {
      if (tbl.__table === "users") return state.users;
      if (tbl.__table === "subscriptions") return state.subscriptions;
      if (tbl.__table === "invoices") return state.invoices;
      if (tbl.__table === "userPolicy") return state.userPolicy;
      return [];
    };
    const chain = {
      where: (cond: unknown) => {
        const filtered = matchCond(rows(), cond);
        return {
          for: () => Promise.resolve(filtered),
          limit: (n: number) => Promise.resolve(filtered.slice(0, n)),
          orderBy: () => ({ limit: (n: number) => Promise.resolve(filtered.slice(0, n)) }),
          then: (res: (v: unknown) => void) => Promise.resolve(filtered).then(res),
        };
      },
      limit: (n: number) => Promise.resolve(rows().slice(0, n)),
      then: (res: (v: unknown) => void) => Promise.resolve(rows()).then(res),
    };
    return chain;
  };

  return {
    schema: schemaMock,
    db: () => ({
      transaction<T>(fn: (tx: unknown) => Promise<T>) { return fn(this); },
      select: () => ({ from: selectFrom }),
      insert: (tbl: { __table: string }) => ({
        values: (vals: Record<string, unknown>) => {
          const doInsert = () => {
            if (tbl.__table === "subscriptions") {
              const row = {
                id: (vals.id as string) || `sub-${state.subscriptions.length + 1}`,
                provider: "lava",
                offerId: null,
                currency: null,
                periodicity: "MONTHLY",
                startedAt: null,
                periodEnd: null,
                cancelledAt: null,
                lastEventAt: null,
                createdAt: new Date(),
                updatedAt: new Date(),
                ...vals,
              } as (typeof state.subscriptions)[number];
              state.subscriptions.push(row);
              return [row];
            }
            if (tbl.__table === "invoices") {
              const idx = state.invoices.findIndex((i) => i.id === vals.id);
              const row = {
                subscriptionId: null,
                amount: null,
                currency: null,
                paymentUrl: null,
                raw: null,
                createdAt: new Date(),
                updatedAt: new Date(),
                ...vals,
              } as (typeof state.invoices)[number];
              if (idx >= 0) state.invoices[idx] = { ...state.invoices[idx]!, ...row };
              else state.invoices.push(row);
              return [row];
            }
            return [vals];
          };
          return {
            onConflictDoUpdate: () => {
              const res = doInsert();
              return Promise.resolve(res);
            },
            onConflictDoNothing: () => ({ returning: () => Promise.resolve(doInsert()) }),
            returning: () => Promise.resolve(doInsert()),
            then: (res: (v: unknown) => void) => Promise.resolve(doInsert()).then(res),
          };
        },
      }),
      update: (tbl: { __table: string }) => ({
        set: (patch: Record<string, unknown>) => ({
          where: (cond: unknown) => {
            const list = tbl.__table === "subscriptions" ? state.subscriptions : tbl.__table === "invoices" ? state.invoices : [];
            const matched = matchCond(list, cond);
            for (const item of matched) Object.assign(item, patch);
            return Object.assign(Promise.resolve(matched), { returning: () => Promise.resolve(matched) });
          },
        }),
      }),
    }),
  };
});

vi.mock("drizzle-orm", () => ({
  eq: (col: string, val: unknown) => ({ op: "eq", col, val }),
  and: (...conds: unknown[]) => ({ op: "and", conds: conds.filter(Boolean) }),
  or: (...conds: unknown[]) => ({ op: "or", conds: conds.filter(Boolean) }),
  inArray: (col: string, vals: unknown[]) => ({ op: "inArray", col, vals }),
  gt: (col: string, val: unknown) => ({ op: "gt", col, val }),
  lt: (col: string, val: unknown) => ({ op: "lt", col, val }),
  desc: (col: string) => ({ op: "desc", col }),
  asc: (col: string) => ({ op: "asc", col }),
  isNull: (col: string) => ({ op: "isNull", col }),
  isNotNull: (col: string) => ({ op: "isNotNull", col }),
}));

function matchCond(rows: Record<string, unknown>[], cond: unknown): Record<string, unknown>[] {
  if (!cond || typeof cond !== "object") return rows;
  const c = cond as { op?: string; col?: string; val?: unknown; vals?: unknown[]; conds?: unknown[] };
  if (c.op === "and" && Array.isArray(c.conds)) {
    return c.conds.reduce<Record<string, unknown>[]>((acc, sub) => matchCond(acc, sub), rows);
  }
  if (c.op === "or" && Array.isArray(c.conds)) {
    const sets = c.conds.map((sub) => new Set(matchCond(rows, sub)));
    return rows.filter((r) => sets.some((s) => s.has(r)));
  }
  if (!c.col) return rows;
  const field = c.col.split(".")[1]!;
  if (c.op === "eq") return rows.filter((r) => r[field] === c.val);
  if (c.op === "inArray") {
    const allowed = new Set(c.vals ?? []);
    return rows.filter((r) => allowed.has(r[field]));
  }
  if (c.op === "gt") {
    return rows.filter((r) => r[field] instanceof Date && c.val instanceof Date && (r[field] as Date).getTime() > c.val.getTime());
  }
  if (c.op === "lt") {
    return rows.filter((r) => r[field] instanceof Date && c.val instanceof Date && (r[field] as Date).getTime() < c.val.getTime());
  }
  if (c.op === "isNull") return rows.filter((r) => r[field] == null);
  if (c.op === "isNotNull") return rows.filter((r) => r[field] != null);
  return rows;
}

vi.mock("@/lib/auth-core", () => ({
  ensureUserByEmail: async (email: string) => {
    const low = email.toLowerCase();
    let u = state.users.find((x) => x.email === low);
    if (!u) {
      u = { id: `user-${state.users.length + 1}`, email: low };
      state.users.push(u);
    }
    return u;
  },
  createLoginLink: async () => "https://pereval.top/login?token=mock",
}));

vi.mock("@/lib/mail", () => ({
  enqueueAdminMail: async (subject: string, text: string) => {
    state.adminMails.push({ subject, text });
  },
  enqueueMail: async (m: { to: string; subject: string }) => {
    state.userMails.push({ to: m.to, subject: m.subject });
  },
}));

vi.mock("@/lib/settings", () => ({
  getSetting: async () => null,
  setSetting: async () => undefined,
  getIntSetting: async () => 1,
  incrementSetting: async () => 2,
}));

vi.mock("@/lib/bus", () => ({
  CHANNEL_POLICY: "policy",
  CHANNEL_ACL: "acl",
  notify: async () => undefined,
}));

vi.mock("@/lib/crypto", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/crypto")>();
  return {
    ...orig,
    generateAccessToken: () => `tok-${Math.random().toString(36).slice(2, 10)}`,
  };
});

import { computeUserIpLimits, filterAllowedBoundIps, userAccessStates } from "@/lib/policy";
import { cancelUserSubscription, checkout, getPlans, invoiceStatusByRef, reconcileDirectPro, handleCancelled, handleFirstPayment, handleRenewalSuccess, reconcileSubscriptions, repairProTopup } from "@/lib/billing";
import * as lava from "@/lib/lava";

describe("policy & IP quota for extra_ip", () => {
  it("вычисляет лимит IP (5 + N * EXTRA_IP_SLOTS) и блокирует лишние записи после истечения extra_ip", () => {
    const now = new Date("2026-12-05T12:00:00Z");
    const future = new Date("2027-01-05T12:00:00Z");
    const past = new Date("2026-11-05T12:00:00Z");

    const subs = [
      { userId: "u1", plan: "pro", status: "active" as const, periodEnd: future },
      { userId: "u1", plan: "extra_ip", status: "active" as const, periodEnd: future },
      { userId: "u1", plan: "extra_ip", status: "active" as const, periodEnd: future },
      { userId: "u1", plan: "extra_ip", status: "expired" as const, periodEnd: past },
      { userId: "u2", plan: "extra_ip", status: "cancelled" as const, periodEnd: past },
    ];

    const limits = computeUserIpLimits(subs, 5, 5, 3, now);
    expect(limits.get("u1")).toBe(15); // 5 + 2 * 5
    expect(limits.has("u2")).toBe(false); // истекла → базовый лимит 5

    // Пользователь u2 имеет 7 записей, но лимит стал 5 → последние 2 блокируются
    const bound = Array.from({ length: 7 }, (_, i) => ({ userId: "u2", id: `ip-${i + 1}`, ip: `1.1.1.${i + 1}` }));
    const allowed = filterAllowedBoundIps(bound, limits, 5);
    expect(allowed.map((x) => x.id)).toEqual(["ip-1", "ip-2", "ip-3", "ip-4", "ip-5"]);
  });

  it("userAccessStates не выдаёт proxy пользователю только с extra_ip без pro", async () => {
    state.subscriptions = [
      {
        id: "s-extra",
        userId: "u-only-extra",
        plan: "extra_ip",
        provider: "lava",
        parentContractId: "c-extra",
        offerId: null,
        currency: "RUB",
        periodicity: "MONTHLY",
        status: "active",
        startedAt: new Date(),
        periodEnd: new Date(Date.now() + 86_400_000 * 30),
        cancelledAt: null,
        lastEventAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];
    const states = await userAccessStates(new Date());
    expect(states.get("u-only-extra")).toBeUndefined();
  });
});

describe("billing extra_ip and ONE_TIME topup", () => {
  beforeEach(() => {
    state.users = [{ id: "u1", email: "user@example.com" }];
    state.subscriptions = [];
    state.invoices = [];
    state.adminMails = [];
    state.userMails = [];
    lava.mockReset();
    process.env.LAVA_MOCK = "1";
    process.env.LAVA_OFFER_ID_PRO = "offer-pro";
    process.env.LAVA_PRODUCT_ID_PRO = "prod-pro";
    process.env.LAVA_OFFER_ID_EXTRA_IP = "offer-extra";
    process.env.LAVA_PRODUCT_ID_EXTRA_IP = "prod-extra";
    process.env.LAVA_OFFER_ID_PRO_TOPUP = "offer-topup";
    process.env.LAVA_OFFER_ID_EXTRA_IP_TOPUP = "offer-extra-topup";
    resetEnvCache();
  });

  it("getPlans возвращает цены для pro, extraIp, proTopup и extraIpTopup", async () => {
    const plans = await getPlans(true);
    expect(plans.pro.RUB).toBe(299);
    expect(plans.extraIp.RUB).toBe(199);
    expect(plans.proTopup.RUB).toBe(299);
    expect(plans.extraIpTopup.RUB).toBe(199);
  });

  it("отклоняет extra_ip и topup без подписки Pro (409), а extra_ip_topup без extra_ip (409)", async () => {
    await expect(checkout({ email: "user@example.com", currency: "RUB", kind: "extra_ip" })).rejects.toMatchObject({
      status: 409,
      code: "no_pro_subscription",
    });
    await expect(checkout({ email: "user@example.com", currency: "RUB", kind: "topup" })).rejects.toMatchObject({
      status: 409,
      code: "no_pro_subscription",
    });
    await expect(checkout({ email: "user@example.com", currency: "RUB", kind: "extra_ip_topup" })).rejects.toMatchObject({
      status: 409,
      code: "no_extra_ip_subscription",
    });
  });

  it("разрешает многократную покупку extra_ip при активной Pro и шлёт письмо админу", async () => {
    state.subscriptions.push({
      id: "sub-pro",
      userId: "u1",
      plan: "pro",
      provider: "lava",
      parentContractId: "c-pro",
      offerId: "offer-pro",
      currency: "RUB",
      periodicity: "MONTHLY",
      status: "active",
      startedAt: new Date("2026-12-01T00:00:00Z"),
      periodEnd: new Date("2027-01-01T00:00:00Z"),
      cancelledAt: null,
      lastEventAt: new Date("2026-12-01T00:00:00Z"),
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    });

    // Первая покупка extra_ip
    const c1 = await checkout({ email: "user@example.com", currency: "RUB", kind: "extra_ip" });
    await handleFirstPayment({
      eventType: "payment.success",
      contractId: c1.invoiceId,
      parentContractId: null,
      buyer: { email: "user@example.com" },
      amount: 199,
      currency: "RUB",
      timestamp: "2026-12-05T12:00:00Z",
    });

    // Вторая покупка extra_ip
    const c2 = await checkout({ email: "user@example.com", currency: "RUB", kind: "extra_ip" });
    await handleFirstPayment({
      eventType: "payment.success",
      contractId: c2.invoiceId,
      parentContractId: null,
      buyer: { email: "user@example.com" },
      amount: 199,
      currency: "RUB",
      timestamp: "2026-12-05T12:05:00Z",
    });

    const extras = state.subscriptions.filter((s) => s.plan === "extra_ip");
    expect(extras).toHaveLength(2);
    expect(state.adminMails.filter((m) => m.subject.includes("extra_ip"))).toHaveLength(2);
  });

  const direct = {
    eventType: "payment.success", contractId: "direct-1", buyer: { email: "user@example.com" },
    product: { id: "mock-product-topup" }, amount: 299, currency: "RUB",
    status: "completed", timestamp: "2026-12-21T22:12:03Z",
  };

  it("создаёт аккаунт по email прямой покупки без предварительного checkout", async () => {
    state.users = [];
    const payment = { ...direct, buyer: { email: " New@Example.org " } };
    await handleFirstPayment(payment);
    await handleFirstPayment(payment);
    expect(state.users).toEqual([{ id: "user-1", email: "new@example.org" }]);
    expect(state.invoices).toMatchObject([{ userId: "user-1", email: "new@example.org" }]);
    expect(state.userMails).toMatchObject([{ to: "new@example.org" }]);
  });

  it("прямая покупка даёт месяц без автопродления, повтор события не меняет срок", async () => {
    await handleFirstPayment(direct);
    await handleFirstPayment(direct);
    expect(state.subscriptions).toHaveLength(1);
    expect(state.subscriptions[0]).toMatchObject({
      plan: "pro", status: "cancelled", parentContractId: null, periodicity: "ONE_TIME",
      periodEnd: new Date("2027-01-21T22:12:03Z"),
    });
    expect(state.invoices[0]).toMatchObject({ status: "completed", subscriptionId: state.subscriptions[0]!.id });
    expect(state.userMails).toHaveLength(1);
    await handleFirstPayment({ ...direct, contractId: "direct-2" });
    expect(state.subscriptions[0]?.periodEnd).toEqual(new Date("2027-02-21T22:12:03Z"));
  });

  it("прямая покупка не дублирует выданный вручную месяц", async () => {
    await handleFirstPayment(direct);
    state.subscriptions[0]!.provider = "manual";
    await expect(handleFirstPayment({ ...direct, contractId: "delayed" })).rejects.toThrow("ручной доступ");
    expect(state.invoices).toHaveLength(1);
  });

  it("проверяет цену и продукт перед выдачей разового Pro", async () => {
    await expect(handleFirstPayment({ ...direct, amount: 1 })).rejects.toThrow("сверки");
    await expect(handleFirstPayment({ ...direct, currency: "USD" })).rejects.toThrow("сверки");
    await handleFirstPayment({ ...direct, product: { id: "mock-product-extra-ip-topup" } });
    expect(state.subscriptions).toHaveLength(0);
    expect(state.invoices).toHaveLength(0);
  });

  it("сверяет прямую продажу по ID без вебхука и применяет только один раз", async () => {
    const { contractId: id, buyer: { email } } = direct;
    const invoice = vi.spyOn(lava, "getSale").mockResolvedValue({
      id, buyer: { email }, status: "COMPLETED", type: "INVOICE", datetime: direct.timestamp,
      product: { name: "Продление Перевал Pro на 1 месяц", offer: "1 месяц" },
      receipt: { amount: 299, currency: "RUB" },
    });
    try {
      await expect(reconcileDirectPro(id, "other@example.com", "cli", true)).rejects.toThrow("email");
      expect(await reconcileDirectPro(id, email, "cli")).toMatchObject({ applied: false });
      expect(state.invoices).toHaveLength(0);
      expect(state.subscriptions).toHaveLength(0);
      await reconcileDirectPro(id, email, "cli", true);
      await expect(reconcileDirectPro(id, email, "cli", true)).rejects.toThrow("уже зарегистрирован");
      await handleFirstPayment(direct);
      expect(state.subscriptions).toHaveLength(1);
      expect(state.userMails).toHaveLength(1);
    } finally {
      invoice.mockRestore();
    }
  });

  it.each(["FAILED", "COMPLETED"])("сверяет статус %s из API Lava без вебхука", async (status) => {
    const order = await checkout({ email: direct.buyer.email, currency: "RUB" });
    state.invoices[0]!.createdAt = new Date(0);
    const details = vi.spyOn(lava, "getInvoice").mockResolvedValueOnce({ id: order.invoiceId, status });
    try {
      expect(await invoiceStatusByRef(order.ref)).toMatchObject({ status: status.toLowerCase(), paid: status === "COMPLETED" });
      expect(state.subscriptions).toHaveLength(status === "COMPLETED" ? 1 : 0);
    } finally {
      details.mockRestore();
    }
  });

  it("ONE_TIME topup сдвигает periodEnd Pro-подписки, идемпотентен и уведомляет админа", async () => {
    const origEnd = new Date("2027-01-01T00:00:00Z");
    state.subscriptions.push({
      id: "sub-pro",
      userId: "u1",
      plan: "pro",
      provider: "lava",
      parentContractId: "c-pro",
      offerId: "offer-pro",
      currency: "RUB",
      periodicity: "MONTHLY",
      status: "active",
      startedAt: new Date("2026-12-01T00:00:00Z"),
      periodEnd: origEnd,
      cancelledAt: null,
      lastEventAt: new Date("2026-12-01T00:00:00Z"),
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    });

    const top = await checkout({ email: "user@example.com", currency: "RUB", kind: "topup" });
    const webhook = {
      eventType: "payment.success",
      contractId: top.invoiceId,
      parentContractId: null,
      buyer: { email: "user@example.com" },
      amount: 299,
      currency: "RUB",
      timestamp: "2026-12-05T12:00:00Z",
    };
    await handleFirstPayment(webhook);
    // Повторный вебхук должен быть проигнорирован
    await handleFirstPayment(webhook);

    expect(state.subscriptions).toHaveLength(1);
    expect(state.subscriptions[0]!.periodEnd?.toISOString()).toBe("2027-02-01T00:00:00.000Z");
    expect(state.adminMails.filter((m) => m.subject.includes("ONE_TIME"))).toHaveLength(1);
    expect(state.userMails).toHaveLength(1);
  });

  it.each([true, false])("после отмены Pro учитывает оба платежа (сначала topup: %s)", async (topupFirst) => {
    const email = "user@example.com";
    const buyer = { email };
    const payment = { eventType: "payment.success", buyer, currency: "RUB", amount: 500 };
    const original = await checkout({ email, currency: "RUB" });
    await handleFirstPayment({ ...payment, contractId: original.invoiceId, timestamp: "2026-11-24T10:00:00Z" });
    await cancelUserSubscription("u1", email);
    const topup = await checkout({ email, currency: "RUB", kind: "topup" });
    const restart = await checkout({ email, currency: "RUB" });
    const one = { ...payment, contractId: topup.invoiceId, timestamp: "2026-12-18T10:00:00Z" };
    const monthly = { ...payment, contractId: restart.invoiceId, timestamp: "2026-12-18T10:01:00Z" };
    lava.mockMarkPaid(restart.invoiceId, new Date(monthly.timestamp));
    if (topupFirst) {
      await handleFirstPayment(one);
      expect(state.subscriptions[0]).toMatchObject({ status: "cancelled", periodEnd: new Date("2027-01-24T10:00:00Z") });
    }
    await handleFirstPayment(monthly);
    await handleFirstPayment(one);
    await handleFirstPayment(monthly);
    expect(state.subscriptions).toHaveLength(2);
    expect(state.subscriptions[0]?.status).toBe("expired");
    const active = state.subscriptions[1]!;
    expect(active).toMatchObject({
      status: "active", periodEnd: new Date("2027-02-24T10:00:00Z"), providerPeriodEnd: new Date("2027-01-18T10:01:00Z"),
    });
    const snapshot = await userAccessStates(new Date("2027-02-19"));
    expect(snapshot.get("u1")?.mode).toBe("proxy");
    await reconcileSubscriptions(new Date("2027-01-17"));
    expect(active.periodEnd).toEqual(new Date("2027-02-24T10:00:00Z"));

    const recurring = { ...payment, eventType: "subscription.recurring.payment.success", contractId: "next",
      parentContractId: restart.invoiceId, timestamp: "2027-01-18T10:01:00Z" };
    if (topupFirst) {
      // Сверка успела раньше вебхука.
      lava.mockMarkPaid(restart.invoiceId, new Date(recurring.timestamp));
      await reconcileSubscriptions(new Date("2027-01-19"));
      expect(active.periodEnd).toEqual(new Date("2027-03-24T10:00:00Z"));
    }
    await handleRenewalSuccess(recurring);
    await handleRenewalSuccess(recurring);
    expect(active.periodEnd).toEqual(new Date("2027-03-24T10:00:00Z"));
    expect(active.providerPeriodEnd).toEqual(new Date("2027-02-18T10:01:00Z"));
    await reconcileSubscriptions(new Date("2027-02-17"));
    expect(active.periodEnd).toEqual(new Date("2027-03-24T10:00:00Z"));
  });

  it("восстанавливает старое пересечение только по подтверждённым платежам и только один раз", async () => {
    const buyer = { email: "user@example.com" };
    const payment = { eventType: "payment.success", buyer, currency: "RUB" };
    const original = await checkout({ ...buyer, currency: "RUB" });
    await handleFirstPayment({ ...payment, contractId: original.invoiceId, timestamp: "2099-11-24T10:00:00Z" });
    await cancelUserSubscription("u1", buyer.email);
    const topup = await checkout({ ...buyer, currency: "RUB", kind: "topup" });
    await handleRenewalSuccess({ ...payment, contractId: topup.invoiceId, parentContractId: original.invoiceId, timestamp: "2099-12-18T10:00:00Z" });
    const old = state.subscriptions[0]!;
    expect(old.status).toBe("cancelled");
    // Имитируем две записи, созданные до исправления.
    const restart = await checkout({ ...buyer, currency: "RUB" });
    const end = new Date("2100-01-18T10:01:00Z");
    const active = { ...old, id: "new", status: "active" as const, cancelledAt: null, parentContractId: restart.invoiceId,
      startedAt: new Date("2099-12-18T10:01:00Z"), periodEnd: end, providerPeriodEnd: null };
    state.subscriptions.push(active);
    expect(await repairProTopup("u1", "test", true)).toBeNull();
    Object.assign(state.invoices.find((i) => i.id === restart.invoiceId)!, { status: "completed", subscriptionId: active.id });
    const expected = new Date("2100-02-24T10:00:00Z");
    const { runAdminAction } = await import("@/lib/admin-actions");
    const admin = { id: "operator", email: "admin@example.com" };
    const preview = await runAdminAction(admin, { action: "user.topup_preview", userId: "u1" });
    expect(preview.topup).toMatchObject({ topups: [topup.invoiceId], invoice: restart.invoiceId });
    const apply = { action: "user.topup_apply" as const, userId: "u1", revision: preview.topup!.revision };
    const savedEnd = old.periodEnd;
    old.periodEnd = new Date("2100-01-25T10:00:00Z");
    await expect(runAdminAction(admin, apply)).rejects.toMatchObject({ status: 409, code: "stale_topup" });
    expect(active.periodEnd).toEqual(end);
    old.periodEnd = savedEnd;
    expect((await runAdminAction(admin, apply)).message).toContain("Остаток перенесён");
    expect(active).toMatchObject({ periodEnd: expected, providerPeriodEnd: end });
    expect(old.status).toBe("expired");
    expect((await runAdminAction(admin, apply)).message).toContain("Изменений нет");
    expect(await repairProTopup("u1", "test", true)).toBeNull();
  });

  it("cancelUserSubscription и handleCancelled отправляют письмо админу с указанием плана", async () => {
    state.subscriptions.push({
      id: "sub-extra-1",
      userId: "u1",
      plan: "extra_ip",
      provider: "lava",
      parentContractId: "c-extra-1",
      offerId: "offer-extra",
      currency: "RUB",
      periodicity: "MONTHLY",
      status: "active",
      startedAt: new Date(),
      periodEnd: new Date("2027-01-01T00:00:00Z"),
      cancelledAt: null,
      lastEventAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await cancelUserSubscription("u1", "user@example.com", "sub-extra-1");
    expect(state.subscriptions[0]!.status).toBe("cancelled");
    expect(state.adminMails[0]?.subject).toContain("extra_ip");

    await handleCancelled({
      eventType: "subscription.cancelled",
      contractId: "c-extra-1",
      buyer: { email: "user@example.com" },
      timestamp: "2026-12-05T12:10:00Z",
    });
    expect(state.adminMails[1]?.subject).toContain("extra_ip");
  });

  it("ONE_TIME extra_ip_topup продлевает выбранную подписку extra_ip, идемпотентен и уведомляет админа", async () => {
    state.subscriptions.push(
      {
        id: "sub-extra-1",
        userId: "u1",
        plan: "extra_ip",
        provider: "lava",
        parentContractId: "c-extra-1",
        offerId: "offer-extra",
        currency: "RUB",
        periodicity: "MONTHLY",
        status: "active",
        startedAt: new Date("2026-12-01T00:00:00Z"),
        periodEnd: new Date("2027-01-01T00:00:00Z"),
        cancelledAt: null,
        lastEventAt: new Date("2026-12-01T00:00:00Z"),
        createdAt: new Date("2026-12-01T00:00:00Z"),
        updatedAt: new Date("2026-12-01T00:00:00Z"),
      },
      {
        id: "sub-extra-2",
        userId: "u1",
        plan: "extra_ip",
        provider: "lava",
        parentContractId: "c-extra-2",
        offerId: "offer-extra",
        currency: "RUB",
        periodicity: "MONTHLY",
        status: "cancelled",
        startedAt: new Date("2026-12-02T00:00:00Z"),
        periodEnd: new Date("2027-01-10T00:00:00Z"),
        cancelledAt: new Date("2026-12-03T00:00:00Z"),
        lastEventAt: new Date("2026-12-03T00:00:00Z"),
        createdAt: new Date("2026-12-02T00:00:00Z"),
        updatedAt: new Date("2026-12-03T00:00:00Z"),
      },
    );

    const top = await checkout({ email: "user@example.com", currency: "RUB", kind: "extra_ip_topup", subscriptionId: "sub-extra-2" });
    const webhook = {
      eventType: "payment.success",
      contractId: top.invoiceId,
      parentContractId: null,
      buyer: { email: "user@example.com" },
      amount: 199,
      currency: "RUB",
      timestamp: "2026-12-05T12:00:00Z",
    };
    await handleFirstPayment(webhook);
    await handleFirstPayment(webhook);

    expect(state.subscriptions[0]!.periodEnd?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(state.subscriptions[1]!.periodEnd?.toISOString()).toBe("2027-02-10T00:00:00.000Z");
    expect(state.adminMails.filter((m) => m.subject.includes("ONE_TIME"))).toHaveLength(1);
    expect(state.userMails).toHaveLength(1);
  });
});
