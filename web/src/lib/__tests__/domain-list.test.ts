import { describe, expect, it } from "vitest";
import { normalizeDomain, parents, parseList } from "../domain-list";

describe("domain registry", () => {
  it("matches complete DNS labels", () => {
    expect(parents("a.b.example.org")).toEqual(["a.b.example.org","b.example.org","example.org"]);
    expect(parents("badexample.org")).not.toContain("example.org");
    expect(normalizeDomain(" ПРИМЕР.РФ. ")).toBe("xn--e1afmkfd.xn--p1ai");
  });
  it.each(["", "localhost","*.example.org","a..org","a.org..","a.org:80","https://a.org","127.0.0.1","-x.example","[::1]","x.org/path"])("rejects %s", name=>{
    expect(normalizeDomain(name)).toBeNull();
  });
  it("handles UTF-8 split across chunks, comments and line numbers", async () => {
    const stream = new ReadableStream({ start(c) {
      for (const b of new TextEncoder().encode("\ufeff# заголовок\r\n\nпример.рф\r\nERROR\nEXAMPLE.ORG")) c.enqueue(Uint8Array.of(b));
      c.close();
    }});
    const domains: string[] = [];
    const report = await parseList(stream, async rows => { domains.push(...rows); });
    expect(report).toMatchObject({valid:2,invalid:1,lines:5,errors:[4]});
    expect(domains).toEqual(["xn--e1afmkfd.xn--p1ai","example.org"]);
  });
  it("rejects malformed UTF-8", async () => {
    await expect(parseList(new Response(Uint8Array.of(255)).body!, async () => {})).rejects.toThrow("UTF-8");
  });
});
