import { z } from "zod";
import { catalog } from "@/lib/catalog";
import { safeEqual } from "@/lib/crypto";
import { isSwitchHost, switchReceipt } from "@/lib/free-switch";
import { assertSameOrigin, handle, HttpError, json, readJson } from "@/lib/http";
import { clientIp, isPublicIPv4 } from "@/lib/ip";
import { allow } from "@/lib/ratelimit";

const pool = z.string().refine(p => Object.hasOwn(catalog.free.pools, p));
const host = z.string().max(253).refine(isSwitchHost);
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("prepare"), pool }),
  z.strictObject({ action: z.literal("reset"), pool }),
  z.strictObject({ action: z.literal("apply"), pool, host, receipt: z.string().regex(/^[0-9a-f]{64}$/) }),
]);

export async function POST(req: Request) {
  return handle(async () => {
    if (!req.headers.get("origin")) throw new HttpError(403, "Требуется Origin.");
    assertSameOrigin(req);
    const ip = clientIp(req.headers);
    if (!isPublicIPv4(ip)) throw new HttpError(400, "Для переключения нужен внешний IPv4.");
    if (!allow("free-switch:" + ip, 15, 60_000)) throw new HttpError(429, "Повторите через минуту.");
    const data = await readJson(req, request);
    const { action, pool } = data;
    let worker: string | undefined;
    if (data.action === "apply") {
      worker = catalog.free.workers.find(w => w.pools.includes(pool)
        && safeEqual(switchReceipt(data.host, w.ip), data.receipt))?.ip;
      if (!worker) throw new HttpError(409, "Не удалось подтвердить ответ узла. Запустите проверку снова.");
    }

    let response: Response;
    try {
      response = await fetch(`https://${catalog.free.domain}/check-switch`, {
        method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ip, pool, worker, host: data.action === "apply" ? data.host : undefined }),
      });
    } catch {
      throw new HttpError(503, "Нет ответа от Free DNS. Повторите диагностику.");
    }
    if (response.status === 409) throw new HttpError(409, action === "prepare"
      ? "В этом пуле сейчас нет другого свободного сервера."
      : "Маршрут или IP изменился. Повторите диагностику.");
    if (response.status === 429) throw new HttpError(429, "Можно менять сервер раз в минуту и до пяти раз в час.");
    const result = response.ok ? await response.json().catch(() => null) : null;
    const parsed = action === "prepare"
      ? z.object({ hosts: z.array(host).min(1).max(10) }).safeParse(result)
      : z.object({ route: z.string().refine(isPublicIPv4).nullable(), until: z.number().nullable(), ttl: z.number() }).safeParse(result);
    if (!parsed.success) throw new HttpError(503, "Переключение временно недоступно. Повторите диагностику позже.");
    return json(parsed.data);
  });
}
