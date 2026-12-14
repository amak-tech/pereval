import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { assertSameOrigin, handle, readJson, json, fail } from "@/lib/http";
import { familyCheckout } from "@/lib/family-billing";
import { allow } from "@/lib/ratelimit";

export function POST(req: Request) {
  return handle(async () => {
    assertSameOrigin(req);
    const user = await requireUser();
    if (!allow("family:" + user.id, 5, 900000)) return fail(429, "Повторите позже.");
    const input = await readJson(
      req,
      z.object({
        currency: z.enum(["RUB", "USD"]),
        consent: z.literal(true),
        location: z.string().max(64),
        cancelPro: z.boolean(),
      }),
    );
    return json({ ok: true, ...(await familyCheckout(user, input)) });
  });
}
