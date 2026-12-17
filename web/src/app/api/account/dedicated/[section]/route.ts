import { requireUser } from "@/lib/auth";
import { accountAction, connection, mutateDedicated } from "@/lib/dedicated-account";
import { assertSameOrigin, handle, HttpError, json, readJson } from "@/lib/http";
import { dedicatedMobileconfig } from "@/lib/mobileconfig";
import { allow } from "@/lib/ratelimit";

type Context = { params: Promise<{ section: string }> };

export function POST(req: Request, { params }: Context) {
  return handle(async () => {
    assertSameOrigin(req);
    const user = await requireUser();
    if (!allow("dedicated:" + user.id, 60, 60000)) throw new HttpError(429, "Слишком много изменений.");
    const action = await readJson(req, accountAction);
    if (action.action.split(".")[0] !== (await params).section) throw new HttpError(400, "Неверный раздел.");
    return json({ ok: true, ...(await mutateDedicated(user.id, action)) });
  });
}

export function GET(req: Request, { params }: Context) {
  return handle(async () => {
    const { section } = await params;
    const user = await requireUser();
    const id = new URL(req.url).searchParams.get("id");
    if (!id || !["profiles", "mobileconfig"].includes(section)) throw new HttpError(404, "Профиль не найден.");
    const profile = await connection(user.id, id);
    if (section === "profiles") return json({ ok: true, ...profile });
    const body = dedicatedMobileconfig(id, profile);
    return new Response(body, {
      headers: {
        "Content-Type": "application/x-apple-aspen-config; charset=utf-8",
        "Content-Disposition": 'attachment; filename="pereval-dedicated.mobileconfig"',
        "Cache-Control": "no-store",
      },
    });
  });
}
