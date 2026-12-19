import { randomBytes } from "node:crypto";
import { db, schema } from "@/lib/db/client";
import { diagnosticReport } from "@/lib/diagnostic-report";
import { assertSameOrigin, handle, HttpError } from "@/lib/http";
import { clientIp } from "@/lib/ip";
import { detectNetwork } from "@/lib/network-asn";
import { allow } from "@/lib/ratelimit";

export async function POST(req: Request) {
  return handle(async () => {
    if (!req.headers.has("origin")) throw new HttpError(403, "Требуется Origin.");
    assertSameOrigin(req);
    const ip = clientIp(req.headers);
    if (!allow("diagnostic:" + ip, 10, 600_000)) throw new HttpError(429, "Повторите позже.");
    if (req.headers.get("content-type")?.split(";")[0] !== "text/plain") {
      throw new HttpError(415, "Ожидается текстовый отчёт.");
    }
    const size = Number(req.headers.get("content-length"));
    if (!Number.isInteger(size) || size <= 0 || size > 8192) throw new HttpError(413, "Недопустимый размер.");
    const report = diagnosticReport.parse(await req.text());
    const network = await detectNetwork(ip);
    const id = "PV-" + randomBytes(8).toString("hex").toUpperCase();
    await db().insert(schema.diagnosticReports).values({ id, report, ...network });
    // Simple two-line receipt for Bash without depending on a JSON parser.
    const label = network ? ("AS" + network.asn + " " + network.provider).replace(/[^\p{L}\p{N} .,&()'/-]/gu, "") : "";
    return new Response(id + "\n" + label + "\n", {
      status: 201, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  });
}
