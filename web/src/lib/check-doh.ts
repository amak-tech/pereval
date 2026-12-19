// The Pereval beacon has a single synthesized IN A record, no CNAME or EDNS.
export function beaconQuery(name: string, id: number) {
  const labels = name.split(".").flatMap(label => [label.length, ...new TextEncoder().encode(label)]);
  return new Uint8Array([id >> 8, id & 255, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, 1, 0, 1]);
}

export function inspectAnswer(query: Uint8Array, data: Uint8Array, ip: string): string | null {
  const invalid = "Некорректный DNS-ответ";
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const same = (at: number, ref: Uint8Array) => ref.every((v, i) => data[at + i] === v);
  if (data.length < query.length || !same(0, query.subarray(0, 2)) ||
    (data[2]! & 0xfa) !== 0x80 || view.getUint16(4) !== 1 || !same(12, query.subarray(12))) return invalid;
  const code = data[3]! & 15;
  if (code) return "DNS RCODE " + code;
  if (view.getUint16(6) !== 1) return "Ожидалась одна A-запись";
  let offset = query.length;
  const name = query.subarray(12, -4);
  if (data[offset] === 192 && data[offset + 1] === 12) offset += 2;
  else if (same(offset, name)) offset += name.length;
  else return invalid;
  if (offset + 14 !== data.length || view.getUint32(offset) !== 0x00010001 || view.getUint16(offset + 8) !== 4) return invalid;
  return data.subarray(offset + 10).join(".") === ip ? null : "Другой адрес маячка";
}

export async function checkDoh(url: string, name: string, ip: string, timeout: number) {
  const start = performance.now();
  const result = (error: string | null) => ({ ok: !error, error, ms: Math.round(performance.now() - start) });
  try {
    const query = beaconQuery(name, crypto.getRandomValues(new Uint16Array(1))[0]!);
    const res = await fetch(url, {
      method: "POST", body: query, credentials: "omit", redirect: "error", cache: "no-store",
      headers: { "Content-Type": "application/dns-message", Accept: "application/dns-message" },
      signal: AbortSignal.timeout(timeout), referrerPolicy: "no-referrer",
    });
    if (res.status !== 200) return result("HTTP " + res.status);
    if (res.headers.get("content-type")?.split(";")[0]?.trim() !== "application/dns-message")
      return result("Другой тип ответа");
    return result(inspectAnswer(query, new Uint8Array(await res.arrayBuffer()), ip));
  } catch (e) {
    return result(e instanceof Error && e.name === "TimeoutError" ? "Таймаут" : "Сеть, TLS или ограничение браузера");
  }
}
