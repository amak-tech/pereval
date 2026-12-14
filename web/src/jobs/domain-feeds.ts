import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "tldts";
import { MAX_BYTES, normalizeDomain } from "@/lib/domain-list";
import { previewList, publishList } from "@/lib/domain-registry";
import { sql } from "@/lib/db/client";
import { getSetting, setSetting } from "@/lib/settings";
import { enqueueAdminMail } from "@/lib/mail";

const page = "https://mininform.gov.by/ru/respublikanskiy-spisok-ekstremistskikh-materialov-ru/";
const ru = "https://antifilter.download/list/domains.lst";
const actor = { id: null, email: "domain-feeds@jobs.invalid" };
type Feed = "rkn" | "mininform";
export type FeedStatus = { checked: number; digest: string; url: string; skipped: number; version: number };

async function download(url: string, limit = MAX_BYTES) {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120000) });
  if (!res.ok || !res.body) throw Error("HTTP " + res.status);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = res.body.getReader();
  for (;;) {
    const {done,value} = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > limit) { await reader.cancel(); throw Error("Превышен размер файла"); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function documentUrl(html: string) {
  const links = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*?\shref\s*=\s*["']([^"']+)["']/gi)) {
    if (!/\.docx?(?:[?#]|$)/i.test(m[1]!)) continue;
    const url = new URL(m[1]!, page);
    if (url.origin === new URL(page).origin && !url.username && !url.password && url.pathname.startsWith("/uploads/extrim/"))
      links.add(url.href);
  }
  const [link] = links;
  if (!link || links.size !== 1 || !new URL(link).pathname.endsWith(".doc")) throw Error("Проверьте формат документа Мининформа");
  return link;
}

async function docText(data: Buffer) {
  if (data.subarray(0,8).toString("hex") !== "d0cf11e0a1b11ae1") throw Error("Ожидался DOC");
  const dir = await mkdtemp(join(tmpdir(),"mininform-"));
  try {
    const file = join(dir,"list.doc");
    await writeFile(file,data,{mode:0o600});
    return (await promisify(execFile)("antiword",["-m","UTF-8.txt","-w","0",file],
      {timeout:60000,maxBuffer:MAX_BYTES,env:{NODE_ENV:"production",PATH:"/usr/bin:/bin"}})).stdout;
  } finally { await rm(dir,{recursive:true,force:true}); }
}

// Указание аккаунта или публикации не распространяем на общую платформу.
const shared = new Set(("t.me telegram.me telegram.org telegra.ph vk.com vk.ru ok.ru youtube.com youtu.be instagram.com facebook.com twitter.com x.com tiktok.com threads.net reddit.com linkedin.com google.com google.by yandex.ru yandex.by dzen.ru rutube.ru viber.com whatsapp.com discord.gg discord.com soundcloud.com spotify.com apple.com twitch.tv linktr.ee bit.ly tinyurl.com goo.gl fb.com fb.me vk.cc mail.ru odnoklassniki.ru medium.com github.com patreon.com change.org").split(" "));
export function extractSites(text: string) {
  const sites = new Set<string>();
  let skipped = 0;
  for (const m of text.matchAll(/(?:^|[\s|«("'“,:;])((?:https?:\/\/)?[\p{L}\d_-]+(?:\.[\p{L}\d_-]+)+)(\/?)(?=[\s|»)"'”,;]|\.(?:\s|$)|$)/giu)) {
    const domain = normalizeDomain(m[1]!.replace(/^https?:\/\//i,""));
    if (!domain) continue;
    const info = parse(domain,{allowPrivateDomains:true});
    if (!info.domain || (!info.isIcann && !info.isPrivate) || shared.has(info.domain) ||
      (!/^https?:/i.test(m[1]!) && !/^(www\.)/i.test(domain) &&
       !/(?:сайт[а-я]*|доменное имя|адресу|url)[:\s«"“(]*$/iu.test(text.slice(Math.max(0,m.index-50),m.index+1)))) {
      skipped++; continue;
    }
    sites.add(domain);
  }
  return {sites:[...sites].sort(),skipped};
}

export function cleanRussia(data: Buffer) {
  const text = new TextDecoder("utf-8",{fatal:true}).decode(data);
  const result = Buffer.alloc(MAX_BYTES);
  let used = 0, skipped = 0, count = 0;
  for (const [line] of text.matchAll(/[^\n]+/g)) {
    const name = normalizeDomain(line);
    if (!name) { skipped++; continue; }
    if (used + name.length + 1 > MAX_BYTES) throw Error("Список слишком велик");
    used += result.write(name,used);
    result[used++] = 10;
    count++;
  }
  if (count < 1000000 || skipped > count * 0.01) throw Error("Некорректная выгрузка Antifilter");
  return {body: result.subarray(0,used),skipped};
}

export async function refreshFeed(source: Feed) {
  const key = "domain-feed:"+source;
  const last = await getSetting<FeedStatus>(key);
  const failed = await getSetting<number>("domain-feed-error:"+source);
  if (failed && failed > (last?.checked ?? 0) && Date.now()-failed < 6*3600000) return;
  if (last && Date.now()-last.checked < 86400000) return;
  const url = source === "rkn" ? ru : documentUrl((await download(page,2000000)).toString());
  const data = await download(url);
  const digest = createHash("sha256").update(data).digest("hex");
  const db = sql();
  const [current] = await db`select s.version,i.report from domain_blocklist_sources s join domain_blocklist_imports i
    on i.source_id=s.id and i.published_version=s.version where s.id=${source}`;
  if (last && last.digest === digest && current?.version === last.version) {
    await setSetting(key,{...last,url,checked:Date.now()}); return;
  }
  const {body,skipped} = source === "rkn" ? cleanRussia(data) : await (async()=>{
    const {sites,skipped} = extractSites(await docText(data));
    if (sites.length < 50) throw Error("Слишком мало доменов Мининформа");
    return {body:Buffer.from(sites.join("\n")+"\n"),skipped};
  })();
  const stream = new ReadableStream<Uint8Array>({start(controller) {
    for(let i=0;i<body.length;i+=65536) controller.enqueue(body.subarray(i,i+65536));
    controller.close();
  }});
  const report = await previewList(actor,source,"replace",stream);
  const prior = current?.report.total ?? 0;
  if (report.blocked || report.large || report.total < (source==="rkn"?1000000:50) ||
      (prior && report.added > prior * 0.25)) {
    await db`delete from domain_blocklist_imports where id=${report.id} and published_version is null`;
    throw Error("Проверьте изменение списка: +"+report.added+" −"+report.removed);
  }
  const changed = !!(report.added || report.removed);
  if (changed) await publishList(actor,report.id,false);
  else await db`delete from domain_blocklist_imports where id=${report.id} and published_version is null`;
  const version = (current?.version ?? 0) + Number(changed);
  await setSetting(key,{url,digest,skipped,version,checked:Date.now()});
  // Храним три последние автоматические версии. Ручные загрузки не удаляем.
  await db`delete from domain_blocklist_imports where source_id=${source} and author=${actor.email}
    and published_version <= ${version-3}`;
}

export async function refreshDomains() {
  for (const source of ["mininform","rkn"] as const) {
    try { await refreshFeed(source); }
    catch (err) {
      console.error("[domain-feeds]",source,err);
      const key = "domain-feed-error:"+source;
      const alerted = key+":alerted";
      await setSetting(key,Date.now());
      if (Date.now()-(await getSetting<number>(alerted) ?? 0)>86400000) {
        await enqueueAdminMail("Ошибка обновления ограничений: "+source,
          "Проверьте /admin/domains и журнал jobs. "+(err instanceof Error ? err.message.slice(0,180) : ""));
        await setSetting(alerted,Date.now());
      }
    }
  }
}
