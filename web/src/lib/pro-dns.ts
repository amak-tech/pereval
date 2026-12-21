import { catalog } from "@/lib/catalog";
import { env } from "@/lib/env";

export function proDns(token: string | null, backup: boolean) {
  const endpoint = backup ? catalog.pro?.backup : catalog.pro;
  if (backup && !endpoint) return null;
  const proDomain = endpoint?.domain ?? env().PRO_DOMAIN;
  return {
    proDomain,
    dnsIp: endpoint?.dns_ip ?? env().PRO_DNS_IP,
    dohUrl: token ? `https://${proDomain}/dns/${token}` : null,
    dotHost: token ? `${token}.${proDomain}` : null,
  };
}
