import { z } from "zod";
import { catalog } from "@/lib/catalog";
import { safeEqual } from "@/lib/crypto";
import { isSwitchHost, switchReceipt } from "@/lib/proxy-switch";
import { checkProAccess } from "@/lib/check-pro-access";
import { assertSameOrigin, handle, HttpError, json, readJson } from "@/lib/http";
import { clientIp, isPublicIPv4 } from "@/lib/ip";
import { allow } from "@/lib/ratelimit";

const fields = {
  pool: z.string().min(1).max(64),
  target: z.enum(["free", "pro", "pro-backup"]).default("free"),
};
const host = z.string().max(253).refine(isSwitchHost);
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("prepare"), ...fields }),
  z.strictObject({ action: z.literal("reset"), ...fields }),
  z.strictObject({ action: z.literal("apply"), ...fields, host, receipt: z.string().regex(/^[0-9a-f]{64}$/) }),
]);

export async function POST(req: Request) {
  return handle(async () => {
    if (!req.headers.get("origin")) throw new HttpError(403, "Требуется Origin.");
    assertSameOrigin(req);
    const ip = clientIp(req.headers);
    const data = await readJson(req, request);
    const { action, pool, target } = data;
    const tier = target === "free" ? "free" : "pro";
    const cluster = catalog[tier];
    const domain = target === "pro-backup" ? catalog.pro?.backup?.domain : cluster?.domain;
    if (!cluster || !domain || !Object.hasOwn(cluster.pools, pool)) {
      throw new HttpError(400, "Неизвестный пул или DNS.");
    }
    let identity: { ip: string } | { user_id: string };
    if (tier === "free") {
      if (!isPublicIPv4(ip)) throw new HttpError(400, "Для переключения нужен внешний IPv4.");
      if (!allow("free-switch:" + ip, 15, 60_000)) throw new HttpError(429, "Повторите через минуту.");
      identity = { ip };
    } else {
      const { requireUser } = await import("@/lib/auth");
      const user = await requireUser();
      if (!allow("pro-switch:" + user.id, 15, 60_000)) throw new HttpError(429, "Повторите через минуту.");
      if ((await checkProAccess(user.id)).mode !== "proxy") {
        throw new HttpError(403, "Для смены сервера нужна действующая подписка Pro.");
      }
      identity = { user_id: user.id };
    }
    let worker: string | undefined;
    if (data.action === "apply") {
      worker = cluster.workers.find(w => w.pools.includes(pool)
        && safeEqual(switchReceipt(tier, data.host, w.ip), data.receipt))?.ip;
      if (!worker) throw new HttpError(409, "Не удалось подтвердить ответ узла. Запустите проверку снова.");
    }

    let response: Response;
    try {
      response = await fetch(`https://${domain}/check-switch`, {
        method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...identity, pool, worker, host: data.action === "apply" ? data.host : undefined }),
      });
    } catch {
      throw new HttpError(503, "Нет ответа от DNS Перевала. Повторите диагностику.");
    }
    if (response.status === 409) {
      const reason = await response.json().catch(() => null);
      if (reason?.error === "region") {
        throw new HttpError(409, "В выбранном регионе нет другого свободного сервера для этого пула. Можно выбрать другой регион в кабинете.");
      }
      throw new HttpError(409, action === "prepare"
        ? "В этом пуле сейчас нет другого свободного сервера."
        : "Маршрут изменился или проверка устарела. Повторите диагностику.");
    }
    if (response.status === 429) throw new HttpError(429, "Можно менять сервер раз в минуту и до пяти раз в час.");
    const result = response.ok ? await response.json().catch(() => null) : null;
    const parsed = action === "prepare"
      ? z.object({ hosts: z.array(host).min(1).max(10) }).safeParse(result)
      : z.object({
          route: z.string().refine(isPublicIPv4).nullable(),
          until: tier === "free" && action === "apply" ? z.number() : z.null(),
          pinned: tier === "pro" && action === "apply" ? z.literal(worker!) : z.null().optional(),
          ttl: z.number(),
        }).safeParse(result);
    if (!parsed.success) throw new HttpError(503, "Переключение временно недоступно. Повторите диагностику позже.");
    return json(parsed.data);
  });
}
