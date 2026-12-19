import { z } from "zod";
import { assertSameOrigin, handle, HttpError, json, readJson } from "@/lib/http";
import { authenticateNode } from "@/lib/nodes";
import { acknowledgeProbe, canOpenDedicatedProbe, nextProbeCommand } from "@/lib/probe-window";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const ack = z.strictObject({ id: z.uuid(), phase: z.enum(["open", "closed"]) });

export function GET(req: Request) {
  return handle(async () => {
    const node = await authenticateNode(req, ["pro_worker", "dedicated"]);
    const active = z.union([z.literal(""), z.uuid()]).parse(new URL(req.url).searchParams.get("active") ?? "");
    const command = await nextProbeCommand(node.id, active);
    if (node.kind === "dedicated" && command.until && !await canOpenDedicatedProbe(node.id, command.id, node.secretHash))
      throw new HttpError(409, "Изменилась привязка Dedicated.");
    return json(command);
  });
}

export function POST(req: Request) {
  return handle(async () => {
    assertSameOrigin(req);
    const node = await authenticateNode(req, ["pro_worker", "dedicated"]);
    const { id, phase } = await readJson(req, ack);
    if (node.kind === "dedicated" && phase === "open" && !await canOpenDedicatedProbe(node.id, id, node.secretHash))
      throw new HttpError(409, "Изменилась привязка Dedicated.");
    if (!await acknowledgeProbe(node.id, id, phase)) throw new HttpError(409, "Команда устарела.");
    return json({ ok: true });
  });
}
