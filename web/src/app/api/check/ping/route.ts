import { catalog } from "@/lib/catalog";
import { sql } from "@/lib/db/client";
import { isSwitchHost, switchReceipt } from "@/lib/free-switch";
import { handle, json } from "@/lib/http";
import { clientIp, isPublicIPv4 } from "@/lib/ip";

export async function GET(req: Request) {
  return handle(async () => {
    const ip = clientIp(req.headers);
    // A pool probe reaches us over a TCP connection opened by the relay.
    // Never echo the visitor's IP when the request came directly.
    for (const tier of ["free", "pro"] as const) {
      if ((tier === "free" && ip === catalog.free.dns_ip) || catalog[tier]?.workers.some(w => w.ip === ip)) {
        const host = req.headers.get("x-probe-host") ?? "";
        const receipt = tier === "free" && isSwitchHost(host) ? switchReceipt(host, ip) : undefined;
        return json({ pereval: true, tier, mode: "proxy", nodeIp: ip, receipt });
      }
    }
    // The Dedicated SNI relay opens the upstream TCP connection from its own IPv4.
    const [node] = isPublicIPv4(ip)
      ? await sql()`select 1 from dedicated_instances i
        join dedicated_servers s on s.id = i.server_id
        join nodes n on n.id = i.node_id and n.tenant_user_id = s.user_id
        where i.ip = ${ip}::inet and i.status = 'ready' and s.status = 'ready'
          and n.enabled and n.kind = 'dedicated'
          and exists (select 1 from subscriptions sub where sub.user_id = s.user_id
            and sub.plan = 'dedicated_family' and sub.status in ('active', 'cancelled')
            and sub.period_end > now())
        limit 1`
      : [];
    return json(node
      ? { pereval: true, tier: "dedicated", mode: "proxy", nodeIp: ip }
      : { pereval: false, tier: "none", mode: "none" });
  });
}
