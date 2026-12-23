import { createReadStream, readFileSync } from "node:fs";
import { enrollNodes } from "@/lib/node-enrollment";
import { NetGrid } from "@/lib/netgrid";
import {checkDomain,previewList,publishList,registryOverview} from "@/lib/domain-registry";
import {Readable} from "node:stream";
import {familyOverview,familyAction} from "@/lib/family-admin";
import { manualDedicated } from "@/lib/dedicated-access";
/**
 * Админ-CLI control plane. Запуск: `pnpm admin <команда>` (локально) или
 * `docker compose exec app node dist/admin.mjs <команда>` на сервере.
 * Те же действия доступны в веб-панели /admin (ADMIN_EMAILS); логика общая — src/lib/admin.ts, всё пишется в audit_log.
 *
 *   users                         список пользователей
 *   subs                          подписки
 *   pro-sale <id> <email> [--apply]  сверить прямую покупку за месяц по ID продажи Lava, с --apply выдать доступ и отправить письмо
 *   pro-topup <email> [--apply]  проверить или перенести остаток после повторной покупки Pro
 *   grant <email> <days>          выдать/продлить доступ вручную (без оплаты)
 *   revoke <email>                отключить доступ (expired)
 *   node add <name> <kind> [ip]   зарегистрировать ноду (kind: free_primary | pro_dns | pro_worker | dedicated); печатает секрет один раз
 *   node enroll                  зарегистрировать ноды из JSON в stdin (GitHub Actions)
 *   node list
 *   resend-link <email>           отправить ссылку входа
 *   webhook replay <id>           переиграть сохранённый вебхук
 *   cert names | cert status      имена единого сертификата (для deploy/issue-cert.sh) | что лежит на CP и что отдают хосты
 *   supercell status | check      последний сохранённый отчёт supercellwatch | выполнить проверку апстримов Supercell :9339
 *   blockwatch asn <number> [node]   разовая проверка входов DNS или узла по имени, для Pro-воркера и Dedicated нужна БД CP
 *   blockwatch status | check [ip...]  последний отчёт blockwatch | проверить доступность нод из РФ (или указанные IP)
 *   policy | acl                  показать текущий снапшот
 */
import { desc, eq } from "drizzle-orm";
import { db, schema, sql } from "@/lib/db/client";
import { reconcileDirectPro, repairProTopup } from "@/lib/billing";
import { findUserByEmail } from "@/lib/auth-core";
import { buildPolicySnapshot } from "@/lib/policy";
import { buildAclSnapshot } from "@/lib/acl";
import * as admin from "@/lib/admin";

const CLI: admin.Admin = { id: null, email: `cli:${process.env.USER ?? "root"}` };

async function userIdByEmail(email: string): Promise<string> {
  const user = await findUserByEmail(email);
  if (!user) throw new Error("пользователь не найден");
  return user.id;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "users": {
      const rows = await db().select().from(schema.users).orderBy(desc(schema.users.id)).limit(200);
      for (const u of rows) console.log(`${u.id}\t${u.email}\t${u.emailVerified ? "verified" : ""}`);
      return 0;
    }
    case "subs": {
      const rows = await db()
        .select({ s: schema.subscriptions, email: schema.users.email })
        .from(schema.subscriptions)
        .leftJoin(schema.users, eq(schema.users.id, schema.subscriptions.userId))
        .orderBy(desc(schema.subscriptions.updatedAt))
        .limit(200);
      for (const { s, email } of rows) console.log(`${email}\t${s.status}\tperiod_end=${s.periodEnd?.toISOString() ?? "-"}\tcontract=${s.parentContractId ?? "-"}`);
      return 0;
    }
    case "blocklist": {
      const [action,arg,path]=rest;
      if(action==="status")console.log(await registryOverview());
      else if(action==="check"&&arg)console.log(await checkDomain(arg));
      else if(action==="preview"&&path&&(arg==="manual"||arg==="rkn"||arg==="mininform"))console.log(await previewList(CLI,arg,"replace",Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>));
      else if(action==="publish"&&arg)await publishList(CLI,arg,rest.includes("--confirm-large"));
      else throw Error("blocklist status | check <domain> | preview <source> <file> | publish <id> [--confirm-large]");
      return 0;
    }
    case "dedicated": {
      if (rest[0] === "status" || rest[0] === "upgrade-8" || rest[0] === "upgrade-8-one") {
        const single = rest[0] === "upgrade-8-one";
        if (single ? rest.length !== 2 || !/^[a-f0-9]{64}$/.test(rest[1]!) : rest.length !== 1)
          throw Error("dedicated status | upgrade-8 | upgrade-8-one <sha256(slug:IPv4)>");
        const { maintainDedicated } = await import("@/jobs/dedicated-upgrade");
        await maintainDedicated(rest[0] !== "status", single ? rest[1] : undefined);
        return 0;
      }
      if(rest[0]==="datacenters"){console.table(await new NetGrid().datacenters());return 0;}
      const [command,email,days,location] = rest;
      if(command==="list"){console.log(JSON.stringify(await familyOverview(),null,2));return 0;}
      if(email&&(command==="retry"||command==="resync"||command==="reboot"||command==="sync_dns"||command==="issue_cert")){await familyAction(CLI,email,command);return 0;}
      if (!email || !["grant","revoke"].includes(command ?? "")) throw new Error("dedicated grant <email> <days> [location] | dedicated revoke <email>");
      const end=await manualDedicated(CLI,await userIdByEmail(email),command==="grant"?Number(days):null,location,rest.includes("--provision"));
      console.log("Dedicated",command,end.toISOString());
      return 0;
    }
    case "pro-topup": {
      const [email, flag] = rest;
      if (!email || (flag && flag !== "--apply") || rest.length > 2) throw Error("pro-topup <email> [--apply]");
      const report = await repairProTopup(await userIdByEmail(email), CLI.email, flag === "--apply");
      console.log(report ? JSON.stringify(report, null, 2) : "Однозначного переноса не найдено. Изменений нет.");
      return 0;
    }
    case "grant": {
      const [email, daysRaw] = rest;
      const days = Number(daysRaw ?? "30");
      if (!email || !Number.isFinite(days)) throw new Error("grant <email> <days>");
      const r = await admin.grantAccessByEmail(CLI, email, days);
      console.log(`ok: ${r.email} active до ${r.periodEnd.toISOString()}, токен ${r.token}`);
      return 0;
    }
    case "revoke": {
      const [email] = rest;
      if (!email) throw new Error("revoke <email>");
      await admin.revokeAccess(CLI, await userIdByEmail(email));
      console.log("ok");
      return 0;
    }
    case "node": {
      const [sub, name, kind, ip] = rest;
      if (sub === "enroll") {
        const input = readFileSync(0, "utf8");
        let manifest: unknown;
        try {
          manifest = JSON.parse(input);
        } catch {
          throw new Error("node enroll ожидает JSON в stdin");
        }
        const { created, disabled } = await enrollNodes(manifest, CLI.email);
        console.log("Новые ноды:", created.join(", ") || "нет");
        if (disabled.length) console.warn("Остались отключены:", disabled.join(", "));
        return 0;
      }
      if (sub === "list") {
        for (const n of await admin.listNodes()) console.log(`${n.name}\t${n.kind}\t${n.ip ?? "-"}\t${n.enabled ? "on" : "off"}\tlast_seen=${n.lastSeenAt?.toISOString() ?? "-"}`);
        return 0;
      }
      if (sub !== "add" || !name || !kind) throw new Error(`node add <name> <${admin.NODE_KINDS.join("|")}> [ip]`);
      const { secret } = await admin.addNode(CLI, name, kind, ip ?? null);
      console.log(`Нода ${name} создана. Секрет (показывается один раз):\n${secret}\n\nЗапишите его в /etc/pereval/node.env как NODE_SECRET.`);
      return 0;
    }
    case "resend-link": {
      const [email] = rest;
      if (!email) throw new Error("resend-link <email>");
      const { ensureUserByEmail } = await import("@/lib/auth-core");
      const user = await ensureUserByEmail(email);
      const r = await admin.issueLoginLink(CLI, user.id);
      console.log(`ссылка поставлена в очередь; для ручной выдачи: ${r.url}`);
      return 0;
    }
    case "cert": {
      const [sub] = rest;
      const cw = await import("@/jobs/certwatch");
      if (sub === "names") {
        console.log(cw.certNames().join(" "));
        return 0;
      }
      if (sub !== "status") throw new Error("cert names | cert status");
      const st = await cw.certStatus();
      console.log(`эталон: ${st.source ?? "нет"}; до ${st.notAfter?.toISOString().slice(0, 10) ?? "?"} (${st.daysLeft ?? "?"} дн.); имена: ${st.names.join(", ") || "?"}`);
      for (const h of st.hosts) console.log(cw.formatHostLine(h));
      console.log(`TXT при продлении: ${cw.acmeTxtRecords().join("; ")}`);
      return 0;
    }
    case "supercell": {
      const [sub] = rest;
      const sw = await import("@/jobs/supercellwatch");
      if (sub === "check") {
        const res = await sw.checkSupercellUpstreams();
        console.log(`проверено: ${res.checked}, ошибок: ${res.failed}, коллизий: ${res.collisions}, письмо: ${res.notified ? "да" : "нет"}`);
        if (res.changes.length) for (const c of res.changes) console.log(`  — ${c}`);
      } else if (sub !== "status") {
        throw new Error("supercell status | supercell check");
      }
      const st = await sw.getSupercellWatchStatus();
      if (!st) {
        console.log("supercellwatch ещё не запускался (выполните: pnpm admin supercell check)");
        return 0;
      }
      console.log(`проверка: ${st.checkedAt}${st.collisions.length ? `; коллизии: ${st.collisions.join("; ")}` : ""}`);
      for (const u of st.upstreams) console.log(sw.formatSupercellUpstreamLine(u));
      return 0;
    }
    case "blockwatch": {
      const [sub, ...ips] = rest;
      const bw = await import("@/jobs/blockwatch");
      if (sub === "asn") {
        const [number, node] = ips;
        const asn = Number(number);
        if (!number || !/^\d+$/.test(number) || asn < 1 || asn >= 2 ** 32 || ips.length > 2)
          throw Error("blockwatch asn <number> [node]");
        const nodes = node && !bw.collectBlockWatchTargets().some(t => t.name === node)
          ? await db().select().from(schema.nodes) : undefined;
        const targets = bw.collectBlockWatchTargets(nodes).filter(t => node ? t.name === node : t.kind === "dns");
        if (!targets.length) throw Error("Нет такого активного узла");
        const entries = await bw.probeAdhocIps(targets.map(t => t.ip), { asn }, nodes);
        for (const e of entries) {
          console.log(bw.formatBlockWatchLine(e), e.reason);
          for (const [label, result] of Object.entries({ [e.method!]: e.ruProbe, ...e.dns })) {
            if (result?.error) console.log(label, result.error);
            for (const point of result?.nodes ?? [])
              console.log(label, point.node, point.error ?? point.answer ?? (point.ok ? "OK" : "нет данных"));
          }
        }
        return entries.every(e => e.status === "ok") ? 0 : 2;
      }
      if (sub === "check" && ips.length > 0) {
        const entries = await bw.probeAdhocIps(ips);
        for (const e of entries) console.log(bw.formatBlockWatchLine(e));
        const hasProblem = entries.some((e) => e.status === "blocked" || e.status === "degraded" || e.status === "down");
        return hasProblem ? 2 : 0;
      }
      if (sub === "check") {
        const res = await bw.checkNodesBlocking();
        console.log(
          `проверено: ${res.checked}, blocked: ${res.blocked}, degraded: ${res.degraded}, skewed: ${res.skewed}, down: ${res.down}, алерты: ${res.alerted.join(", ") || "нет"}`,
        );
      } else if (sub !== "status") {
        throw new Error("blockwatch status | blockwatch check [ip...]");
      }
      const st = await bw.getBlockWatchStatus();
      if (!st) {
        console.log("blockwatch ещё не запускался (выполните: pnpm admin blockwatch check)");
        return 0;
      }
      console.log(`проверка: ${st.checkedAt}; RU-узлы: ${st.ruNodes.join(", ")}`);
      for (const n of st.nodes) console.log(bw.formatBlockWatchLine(n));
      return 0;
    }
    case "pro-sale": {
      const [id, email, flag] = rest;
      if (!id || !email || (flag && flag !== "--apply") || rest.length > 3) throw new Error("pro-sale <id> <email> [--apply]");
      console.log(await reconcileDirectPro(id, email, CLI.email, flag === "--apply"));
      return 0;
    }
    case "webhook": {
      const [sub, id] = rest;
      if (sub !== "replay" || !id) throw new Error("webhook replay <id>");
      const r = await admin.replayWebhookEvent(CLI, id);
      console.log(`ok: ${r.type}`);
      return 0;
    }
    case "policy":
      console.log(JSON.stringify(await buildPolicySnapshot(), null, 2));
      return 0;
    case "acl":
      console.log(JSON.stringify(await buildAclSnapshot(), null, 2));
      return 0;
    default:
      console.log("команды: dedicated grant <email> <days> [location] [--provision] | dedicated revoke <email> | users | subs | grant <email> <days> | revoke <email> | node add <name> <kind> [ip] | node enroll | node list | resend-link <email> | pro-sale <id> <email> [--apply] | webhook replay <id> | cert names|status | supercell status|check | blockwatch status|check [ip...]|asn <number> [node] | policy | acl");
      return cmd ? 1 : 0;
  }
}

main(process.argv.slice(2))
  .then(async (code) => {
    await sql().end({ timeout: 2 }).catch(() => undefined);
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(String((err as Error)?.message ?? err));
    await sql().end({ timeout: 2 }).catch(() => undefined);
    process.exit(1);
  });
