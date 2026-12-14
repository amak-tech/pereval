import { z } from "zod";
import { requireAdmin } from "@/lib/admin-auth";
import { assertSameOrigin, handle, json, HttpError } from "@/lib/http";
import { previewList } from "@/lib/domain-registry";
import { MAX_BYTES } from "@/lib/domain-list";

export const maxDuration = 300;
export function POST(req: Request) {
  return handle(async () => {
    assertSameOrigin(req);
    const admin = await requireAdmin();
    if (Number(req.headers.get("content-length")) > MAX_BYTES) throw new HttpError(413, "Файл больше 50 МБ.");
    const params = new URL(req.url).searchParams;
    const source = z.enum(["rkn", "mininform", "manual"]).parse(params.get("source"));
    const mode = z.enum(["append", "replace", "rollback", "remove"]).parse(params.get("mode"));
    return json({ ok: true, report: await previewList(admin, source, mode, req.body, params.get("revision") ?? undefined) });
  });
}
