import { domainToASCII } from "node:url";
import { isIP } from "node:net";
import { createHash } from "node:crypto";
import { HttpError } from "./http";

export const MAX_BYTES = 50 * 1024 * 1024;
export function normalizeDomain(raw: string) {
  const value = raw.trim().replace(/[。．｡]/gu, ".").replace(/\.$/, "");
  if (!value || /[\s\p{Cc}:/\\?#@%]/u.test(value)) return null;
  const ascii = domainToASCII(value).toLowerCase();
  if (ascii.length > 253 || isIP(ascii) || !ascii.includes(".")) return null;
  return ascii.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ? ascii : null;
}

export function parents(domain: string) {
  const labels = domain.split(".");
  return labels.slice(0, -1).map((_, i) => labels.slice(i).join("."));
}

// Batches are deduplicated by the import's composite primary key in PostgreSQL.
export async function parseList(stream: ReadableStream<Uint8Array>, save: (rows: string[]) => Promise<void>) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const hash = createHash("sha256");
  let bytes = 0, lines = 0, valid = 0, invalid = 0, tail = "";
  const errors: number[] = [];
  let batch: string[] = [];
  function line(raw: string) {
    lines++;
    if (!raw.trim() || raw.trimStart().startsWith("#")) return;
    const name = normalizeDomain(raw);
    if (!name) {
      invalid++;
      if (errors.length < 100) errors.push(lines);
    } else {
      valid++;
      batch.push(name);
    }
  }
  function decode(chunk?: Uint8Array) {
    try { return decoder.decode(chunk, { stream: !!chunk }); }
    catch { throw new HttpError(400, "Ожидается файл в UTF-8."); }
  }
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw new HttpError(413, "Файл больше 50 МБ.");
      hash.update(value);
      const parts = (tail + decode(value)).split("\n");
      tail = parts.pop()!;
      if (tail.length > 65536) throw new HttpError(400, "Слишком длинная строка.");
      for (const part of parts) {
        line(part);
        if (batch.length >= 5000) { await save(batch); batch = []; }
      }
    }
    tail += decode();
    if (tail) line(tail);
    if (batch.length) await save(batch);
    return { lines, valid, invalid, errors, digest: hash.digest("hex") };
  } finally { reader.releaseLock(); }
}
