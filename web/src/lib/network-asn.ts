import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Reader, type AsnResponse } from "mmdb-lib";

let database: Promise<Reader<AsnResponse> | null> | undefined;

export async function detectNetwork(ip: string) {
  database ??= readFile(join(process.cwd(), "node_modules/@ip-location-db/asn-mmdb/asn.mmdb"))
    .then(data => new Reader<AsnResponse>(data))
    .catch(() => {
      console.error("ASN database unavailable");
      return null;
    });
  const row = (await database)?.get(ip);
  if (!row?.autonomous_system_number) return null;
  return {
    asn: String(row.autonomous_system_number),
    provider: (row.autonomous_system_organization ?? "").slice(0, 160),
  };
}
