import { z } from "zod";
import { proBackup } from "./node-targets";

const snapshot = z.object({
  domain: z.string(),
  updated_at: z.number().int().positive().max(8_640_000_000_000),
  workers: z.array(z.object({
    ip: z.ipv4(),
    exit_ip: z.ipv4(),
    healthy: z.boolean(),
    latency_ms: z.number().nonnegative(),
    last_error: z.string().max(512).nullable(),
  })),
});

export type MirrorHealth = z.infer<typeof snapshot> & { dnsIp: string };

export async function fetchMirrorHealth(fetcher: typeof fetch): Promise<MirrorHealth | null> {
  if (!proBackup) return null;
  try {
    const res = await fetcher("https://" + proBackup.domain + "/pro-health.json", {
      signal: AbortSignal.timeout(4_000), redirect: "error", cache: "no-store",
    });
    if (!res.ok) return null;
    const data = snapshot.parse(await res.json());
    if (data.domain !== proBackup.domain || new Set(data.workers.map(w => w.ip)).size !== data.workers.length) return null;
    return { ...data, dnsIp: proBackup.dns_ip };
  } catch {
    return null;
  }
}
