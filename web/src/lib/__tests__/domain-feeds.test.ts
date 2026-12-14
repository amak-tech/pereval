import {describe,expect,it} from "vitest";
import {cleanRussia,documentUrl,extractSites} from "@/jobs/domain-feeds";

describe("daily registry sources",()=>{
  it("accepts only the ministry's own unambiguous DOC link",()=>{
    const link = '<a href="/uploads/extrim/current.doc">DOC</a>';
    expect(documentUrl(link)).toBe("https://mininform.gov.by/uploads/extrim/current.doc");
    for(const html of [link.replace('/uploads','https://other.org/uploads'),link.replace('.doc','.docx'),link+link.replace('current','old'),""]) {
      expect(()=>documentUrl(html)).toThrow();
    }
  });
  it("keeps site names, excluding email, page URLs and shared platforms",()=>{
    const {sites}=extractSites('Сайт example.org; (https://EXAMPLE.org/); https://пример.рф/\n'+
      'https://vk.com/ https://www.youtube.com/ https://t.me/channel https://site.by/page https://example.net/?q=1 hello@test.by 1.2.3.4');
    expect(sites).toEqual(["example.org","xn--e1afmkfd.xn--p1ai"]);
  });
  it("rejects truncated or non-UTF8 Russian downloads",()=>{
    expect(()=>cleanRussia(Buffer.from("example.org\n"))).toThrow();
    expect(()=>cleanRussia(Buffer.from([255]))).toThrow();
  });
});
