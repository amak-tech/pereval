import { z } from "zod";
import { handle, json, readJson } from "@/lib/http";
import { authenticateNode } from "@/lib/nodes";
import { waitForVersionChange } from "@/lib/bus";
import { CONFIG_CHANNEL, dedicatedReport, dedicatedSnapshot, dedicatedVersion } from "@/lib/dedicated-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function GET(req: Request) {
  return handle(async () => {
    const node = await authenticateNode(req, ["pro_worker", "dedicated"]);
    if (node.kind === "pro_worker") return json({version:1,node:node.name,kind:node.kind,extra_domains:[],tenant:null});
    const params = new URL(req.url).searchParams;
    const known = params.get("version") ?? "";
    const wait = Math.max(0, Math.min(25, Number(params.get("wait")) || 0));
    if (known && known === await waitForVersionChange(CONFIG_CHANNEL, known, () => dedicatedVersion(node), wait * 1000))
      return new Response(null, {status:304,headers:{"Cache-Control":"no-store"}});
    return json(await dedicatedSnapshot(node));
  });
}

export function POST(req: Request) {
  return handle(async () => {
    const node = await authenticateNode(req, ["dedicated"]);
    const report = await readJson(req,z.object({
      instance:z.string().min(1).max(64), version:z.string().regex(/^[0-9a-f]{64}$/),
      cert_sha:z.string().regex(/^[0-9a-f]{64}$/).optional(),
      seen:z.record(z.string().min(1).max(64),z.number().int().positive().max(4102444800)).optional(),
      software:z.string().min(1).max(64), state:z.enum(["applied","failed"]),
    }).strict());
    await dedicatedReport(node,report);
    return json({ok:true});
  });
}
