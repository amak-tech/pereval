import { z } from "zod";
import { assertSameOrigin, handle, json, readJson } from "@/lib/http";
import { requireUser } from "@/lib/auth";
import { removeBoundIp, updateBoundIpLabel } from "@/lib/account";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const labelSchema = z.object({
  label: z.string().trim().max(60),
});

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    assertSameOrigin(req);
    const user = await requireUser();
    const { id } = await ctx.params;
    const input = await readJson(req, labelSchema);
    const label = await updateBoundIpLabel(user.id, id, input.label);
    return json({ ok: true, label });
  });
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    assertSameOrigin(req);
    const user = await requireUser();
    const { id } = await ctx.params;
    await removeBoundIp(user.id, id);
    return json({ ok: true });
  });
}
