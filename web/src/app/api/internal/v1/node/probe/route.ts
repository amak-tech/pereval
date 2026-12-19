import { z } from "zod";
import { assertSameOrigin, handle, HttpError, json, readJson } from "@/lib/http";
import { authenticateNode } from "@/lib/nodes";
import { acknowledgeProbe, nextProbeCommand } from "@/lib/probe-window";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const ack = z.strictObject({ id: z.uuid(), phase: z.enum(["open", "closed"]) });

export function GET(req: Request) {
  return handle(async () => {
    const node = await authenticateNode(req, ["pro_worker"]);
    const active = z.union([z.literal(""), z.uuid()]).parse(new URL(req.url).searchParams.get("active") ?? "");
    return json(await nextProbeCommand(node.id, active));
  });
}

export function POST(req: Request) {
  return handle(async () => {
    assertSameOrigin(req);
    const node = await authenticateNode(req, ["pro_worker"]);
    const { id, phase } = await readJson(req, ack);
    if (!await acknowledgeProbe(node.id, id, phase)) throw new HttpError(409, "Команда устарела.");
    return json({ ok: true });
  });
}
