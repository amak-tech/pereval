import { catalog } from "./catalog";
import { isPublicIPv4 } from "./ip";
import { env } from "./env";

export const externalLocation = "external";

// The same SSH identities can administer the whole cluster. Never bootstrap a cluster address.
export function externalAddressAllowed(ip: string) {
  if (!isPublicIPv4(ip) || /^(192\.0\.(0|2)|198\.(18|19)\.\d+|198\.51\.100|203\.0\.113|192\.88\.99)\./.test(ip)) return false;
  return ![
    env().FREE_DNS_IP,
    env().PRO_DNS_IP,
    catalog.free.dns_ip,
    catalog.pro?.dns_ip,
    ...catalog.free.workers.map((w) => w.ip),
    ...(catalog.pro?.workers ?? []).map((w) => w.ip),
  ].includes(ip);
}
