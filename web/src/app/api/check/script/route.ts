import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { catalog, proMirrors } from "@/lib/catalog";
import { beaconQuery } from "@/lib/check-doh";
import { beacon, nodes, resolvers, targets } from "@/lib/diagnostic-report";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const os = new URL(req.url).searchParams.get("os");
  if (os !== "windows" && os !== "macos" && os !== "linux") {
    return new Response("Unsupported OS", { status: 400 });
  }
  const origin = new URL(catalog.meta.origin).origin;
  const wire = Buffer.from(beaconQuery(beacon, randomBytes(2).readUInt16BE())).toString("hex");
  const config = [
    ...resolvers.map(r => ["dns", ...r]),
    ...nodes.map(n => ["node", ...n]),
    ...proMirrors().map(m => ["pair", m.ip, m.exit.ip]),
    ...targets.map(t => ["https", ...t]),
  ];
  // Values become literal script data. Never interpolate request headers, tokens or arbitrary URLs.
  if (!/^https:\/\/[a-z0-9.-]+$/.test(origin) || config.flat().some(v => !v || !/^[a-zA-Z0-9._-]+$/.test(v))) {
    throw new Error("Invalid diagnostic configuration");
  }
  const template = os === "windows"
    ? await readFile(join(process.cwd(), "scripts/pereval-check.ps1"), "utf8")
    : await readFile(join(process.cwd(), "scripts/pereval-check.sh"), "utf8");
  const source = template.replace("@CONFIG@", config.map(r => r.join(" ")).join("\n"))
    .replace("@ORIGIN@", origin).replace("@WIRE@", wire).replace("@OS@", os);
  const filename = "pereval-" + os + (os === "windows" ? ".ps1" : ".sh");
  // Windows PowerShell 5.1 needs a BOM to recognize UTF-8.
  const script = os === "windows" ? "\uFEFF" + source.replace(/\r?\n/g, "\r\n") : source;
  return new Response(script, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="' + filename + '"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
