import { z } from "zod";
import { assertSameOrigin, handle, HttpError, json } from "@/lib/http";
import { requireUser } from "@/lib/auth";
import { cancelUserSubscription } from "@/lib/billing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({ subscriptionId: z.string().min(1).optional() });

export async function POST(req: Request) {
  return handle(async () => {
    assertSameOrigin(req);
    const user = await requireUser();
    let subscriptionId: string | undefined;
    const text = await req.text();
    if (text.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new HttpError(400, "Некорректный JSON.", "bad_json");
      }
      const parsed = schema.safeParse(body);
      if (!parsed.success) throw new HttpError(400, "Некорректный запрос.", "bad_request");
      subscriptionId = parsed.data.subscriptionId;
    }
    await cancelUserSubscription(user.id, user.email, subscriptionId);
    return json({ ok: true });
  });
}
