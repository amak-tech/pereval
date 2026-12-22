import { createHmac } from "node:crypto";
import { catalog } from "@/lib/catalog";
import { env } from "@/lib/env";

export function isSwitchHost(host: string): boolean {
  const label = host.split(".", 1)[0] ?? "";
  return /^check-s[0-9a-f]{24}-proxy$/.test(label) && host === label + "." + new URL(catalog.meta.origin).hostname;
}

// Only /ping knows which relay opened the upstream connection. Bind the receipt
// to that relay and the short-lived DNS challenge, never to a browser-supplied IP.
export function switchReceipt(tier: "free" | "pro", host: string, ip: string): string {
  return createHmac("sha256", env().AUTH_SECRET).update(`${tier}-switch:v1:${host}:${ip}`).digest("hex");
}
