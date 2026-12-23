import {
  checkReplacement,
  completeReplacement,
  publishReplacement,
  restorePreviousDns,
  Review,
} from "./dedicated-replacement";
import { reinstallPrevious } from "./dedicated-reinstall";
import { connect } from "node:tls";
import { X509Certificate } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { and, eq, sql as expr } from "drizzle-orm";
import { db, schema as s, sql } from "@/lib/db/client";
import { env, isMock } from "@/lib/env";
import { enqueueAdminMail, enqueueMail } from "@/lib/mail";
import { getSetting, setSetting } from "@/lib/settings";
import { generateSecret, hashSecret } from "@/lib/crypto";
import { starterCost, dataCenters, forecast, hostname, NetGrid, type VPS } from "@/lib/netgrid";
import { seal, unseal } from "@/lib/dedicated-access";
import { ChallengeTimeout, Cloudflare, serverHost } from "@/lib/cloudflare";
import { issueCertificate } from "./dedicated-cert";
import { externalAddressAllowed } from "@/lib/dedicated-external";
import { bootstrapExternalSSH, bootstrapSSH, installNode, publicKey } from "./dedicated-install";
import { renewableProIds } from "@/lib/family-billing";
import { getInvoice } from "@/lib/lava";
import { cancelUserSubscription, invoiceStatusByRef } from "@/lib/billing";
import { isPublicIPv4 } from "@/lib/ip";

const op = s.dedicatedOperations,
  instances = s.dedicatedInstances,
  servers = s.dedicatedServers;

type Operation = typeof op.$inferSelect;
type Instance = typeof instances.$inferSelect;
const enabled = () => env().DEDICATED_AUTOMATION === "1" && !isMock();
const provisionPollLimit = 80;
const provisionErrorLimit = 13;
const accountUrl = () => env().PUBLIC_ORIGIN + "/account/dedicated";

export async function monitorNetGrid(provider = new NetGrid()) {
  if (!enabled()) return;
  const [balance, vms, available] = await Promise.all([provider.balance(), provider.list(), provider.locations()]);
  const costs = forecast(vms, balance);
  const existing =
    await sql()`select id,provider_id,provider_hostname,status from dedicated_instances where not external and status not in ('deleted','released')`;
  const drift = existing
    .filter(
      (i) =>
        i.status === "ready" &&
        i.provider_id &&
        !vms.some((v) => v.id === i.provider_id && v.hostname === i.provider_hostname && v.status === "active" && v.auto_renew),
    )
    .map((i) => i.provider_id);
  const ids = new Set(existing.map((r) => r.provider_id));
  const returned = await sql()`select value from settings where key like 'dedicated-released:%'`;
  const released = vms
    .filter((v) => returned.some((r) => r.value.id === v.id && r.value.hostname === v.hostname))
    .map((v) => v.id);
  const orphans = vms
    .filter(
      (v) =>
        (v.hostname.startsWith("pereval-ded-") || /^pv-[a-f0-9]{8}-[a-f0-9]{8}$/.test(v.hostname)) &&
        !ids.has(v.id) &&
        !released.includes(v.id),
    )
    .map((v) => v.id);
  for (const v of vms) {
    const bound = existing.find((i) => i.provider_id === v.id && i.status === "ready" && i.provider_hostname === v.hostname);
    if (bound)
      await sql()`update dedicated_instances set auto_renew=${v.auto_renew},paid_until=${v.paid_until ?? null},last_billing_sync_at=now() where id=${bound.id} and status='ready'`;
  }
  const level = balance < costs.due7 + starterCost ? "critical" : balance < costs.due14 + starterCost ? "warning" : "ok";
  const state = {
    ...costs,
    drift,
    level,
    orphans,
    released,
    available,
    at: Date.now(),
    dedicatedCost: vms.filter((v) => ids.has(v.id)).reduce((n, v) => n + v.monthly_price, 0),
  };
  const previous = await getSetting<typeof state>("netgrid");
  await setSetting("netgrid", state);
  if (drift.length && String(previous?.drift) !== String(drift))
    await enqueueAdminMail("Dedicated · расхождение NetGrid", "Проверьте доступность и автопродление VPS " + drift.join(", "));
  if ((level !== "ok" && previous?.level !== level) || (orphans.length && String(previous?.orphans) !== String(orphans))) {
    await enqueueAdminMail(
      "Dedicated · проверьте NetGrid",
      "Баланс €" +
        (balance / 100).toFixed(2) +
        ", состояние " +
        level +
        ". Непривязанных VPS с префиксом Перевала " +
        orphans.length,
    );
  }
  return state;
}

async function saveProvider(i: Instance, v: VPS, encryptedRoot?: string) {
  if (
    v.hostname !== i.providerHostname ||
    v.dc_id !== i.dcId ||
    v.monthly_price !== starterCost ||
    (i.providerId && i.providerId !== v.id)
  )
    throw new Review("Расхождение параметров VPS");
  if (v.ip && !isPublicIPv4(v.ip)) throw new Review("Некорректный IPv4");
  if (i.ip && i.ip.split("/")[0] !== v.ip) throw new Review("Адрес VPS изменился");
  if (i.hostFingerprint && v.ssh_host_key_sha256 && i.hostFingerprint !== v.ssh_host_key_sha256)
    throw new Review("Изменился SSH-ключ VPS");
  await db()
    .update(instances)
    .set({
      ...(i.status === "ordering" ? { status: "booting" } : {}),
      ...(encryptedRoot ? { bootstrapSecret: encryptedRoot } : {}),
      providerId: v.id,
      ip: v.ip || null,
      autoRenew: v.auto_renew,
      paidUntil: v.paid_until ? new Date(v.paid_until) : null,
      nextChargeAt: v.next_charge_at ? new Date(v.next_charge_at) : null,
      lastBillingSyncAt: new Date(),
      hostFingerprint: v.ssh_host_key_sha256,
    })
    .where(eq(instances.id, i.id));
}
async function loadInstance(job: Operation, dc: number) {
  return db().transaction(async (tx) => {
    if (job.instanceId) {
      const [i] = await tx
        .select()
        .from(instances)
        .where(and(eq(instances.id, job.instanceId), eq(instances.serverId, job.serverId)));
      if (!i) throw new Review("Нет инстанса");
      return i;
    }
    if (job.kind !== "create" || !dc) throw new Review("Требуется выбор страны");
    const [existing] = await tx
      .select()
      .from(instances)
      .where(and(eq(instances.serverId, job.serverId), expr`status not in ('deleted','released')`));
    if (existing) throw new Review("У сервера уже есть VPS");
    const [created] = await tx
      .insert(instances)
      .values({ serverId: job.serverId, dcId: dc, monthlyCostCentsEur: starterCost })
      .returning();
    await tx.update(op).set({ instanceId: created!.id }).where(eq(op.id, job.id));
    return created!;
  });
}
export async function checkEndpoint(host: string, ip: string, chain: string, checkDns = true) {
  const expected = new X509Certificate(chain).fingerprint256;
  const names = [host, "aaaaaaaaaaaaaaaaaaaa." + host];
  if (checkDns) {
    for (const name of names) {
      const addresses = await resolve4(name);
      if (addresses.length !== 1 || addresses[0] !== ip) throw Error("DNS ещё не обновился");
    }
  }
  await Promise.all(
    names.map(
      (servername, index) =>
        new Promise<void>((resolve, reject) => {
          const client = connect(
            {
              host: ip, port: index ? 853 : 443, servername,
              ALPNProtocols: index ? undefined : ["h2"],
              rejectUnauthorized: env().DEDICATED_ACME_PRODUCTION === "1",
            },
            () => {
              const correct = client.getPeerCertificate().fingerprint256 === expected;
              const protocol = client.alpnProtocol;
              client.destroy();
              if (!correct) reject(Error("Сертификат ещё не применён"));
              else if (!index && protocol !== "h2") reject(Error("DoH не согласовал HTTP/2"));
              else resolve();
            },
          );
          client.setTimeout(10000, () => client.destroy(Error("TLS timeout")));
          client.once("error", reject);
          client.once("close", () => reject(Error("TLS closed")));
        }),
    ),
  );
}
async function completeServer(job: Operation, i: Instance, email: string) {
  await db().transaction(async (tx) => {
    const [current] =
      await tx.execute(expr`select d.id from dedicated_servers d where d.id=${i.serverId} and d.status='provisioning'
    and exists(select from subscriptions where user_id=d.user_id and plan='dedicated_family' and status in ('active','cancelled') and period_end>now()) for update`);
    if (!current) throw new Review("Изменился статус подписки");
    await tx
      .update(instances)
      .set({ status: "ready", bootstrapSecret: null, ruCheckAt: expr`now()` })
      .where(eq(instances.id, i.id));
    await tx.update(servers).set({ status: "ready", retainUntil: null }).where(eq(servers.id, job.serverId));
    const [done] = await tx
      .update(op)
      .set({ status: "succeeded", leaseUntil: null, lastError: null })
      .where(and(eq(op.id, job.id), eq(op.status, "running")))
      .returning();
    if (done)
      await tx
        .insert(s.mailOutbox)
        .values({ to: email, subject: "Ваш Dedicated готов", text: "Подключите устройства в кабинете " + accountUrl() });
  });
}

// Reserve a one-shot request only while this worker still owns the job.
// A timeout after reservation needs review, never another blind dispatch.
async function dispatchOnce(job: Operation, request: () => Promise<void>, message: string) {
  const [reserved] = await sql()`update dedicated_operations set dispatched_at=now()
    where id=${job.id} and status='running' and attempts=${job.attempts} and dispatched_at is null
    and lease_until>now() returning id`;
  if (!reserved) throw new Review(message);
  try {
    await request();
  } catch {
    throw new Review(message);
  }
}

async function processOperation(job: Operation, provider: NetGrid): Promise<boolean | "dns_published"> {
  const verifyReboot = "Результат перезагрузки неизвестен. Проверьте VPS в NetGrid перед удалением задачи.";
  const verifyCert = "Результат выпуска TLS неизвестен. Проверьте сертификат и запрос ACME перед удалением задачи.";
  if (job.dispatchedAt && job.kind === "reboot") throw new Review(verifyReboot);
  if (job.dispatchedAt && job.kind === "issue_cert") throw new Review(verifyCert);
  if (job.kind === "reinstall") return reinstallPrevious(job, provider);
  if (job.kind === "renew" || job.kind === "retire") return true;
  if (job.kind === "release") {
    const [row] =
      await sql()`select i.provider_id,i.provider_hostname,i.external,host(i.ip) ip,d.slug from dedicated_instances i join dedicated_servers d on d.id=i.server_id
      where i.id=${job.instanceId} and i.server_id=${job.serverId} and i.status='releasing'`;
    if (!row) return true;
    if ((!row.external && !row.provider_id) || !row.ip) throw new Review("Сверьте заказ и адрес VPS в NetGrid");
    await new Cloudflare().sync(serverHost(row.slug), job.serverId, row.ip, true);
    await sql().begin(async (tx) => {
      await tx`update dedicated_instances set status='released' where id=${job.instanceId} and status='releasing'`;
      if (!row.external)
        await tx`insert into settings(key,value) values(${"dedicated-released:" + row.provider_id},${JSON.stringify({ id: row.provider_id, hostname: row.provider_hostname, ip: row.ip })}::text::jsonb) on conflict(key) do update set value=excluded.value,updated_at=now()`;
      await tx`delete from dedicated_certificates where server_id=${job.serverId}`;
    });
    await enqueueAdminMail(
      "Dedicated · VPS освобождён",
      (row.external ? "Внешний VPS" : "NetGrid " + row.provider_id) +
        " · " +
        row.ip +
        ". Проверьте аренду у хостера. Перед повторным использованием переустановите ОС и смените имя VPS.",
    );
    return true;
  }
  const [server] = await sql()`select d.*,u.email, (select max(period_end) from subscriptions where user_id=d.user_id
    and plan='dedicated_family' and status in ('active','cancelled')) as until_at
    from dedicated_servers d join users u on u.id=d.user_id where d.id=${job.serverId}`;
  if (!server) throw new Review("Нет сервера");
  const active = server.until_at && new Date(server.until_at).getTime() > Date.now();
  if (job.kind === "create" && server.status !== "provisioning") throw new Review("Создание уже остановлено");
  if (!active) throw new Review("Нет оплаченного периода");
  const replacing = job.kind === "replace";
  const provisioning = job.kind === "create" || replacing;
  if (replacing && server.status !== "ready") throw new Review("Замена остановлена. Проверьте статус сервера.");
  const previousIp = replacing ? await checkReplacement(job) : null;
  const location = replacing ? job.targetLocation! : server.location;
  const i = await loadInstance(job, dataCenters[location] ?? 0);
  const host = serverHost(server.slug);
  if (["deleted", "released", "releasing"].includes(i.status)) throw new Review("Инстанс удалён");
  let encryptedRoot: string | undefined;
  const capture = (value: string) => {
    encryptedRoot = seal(i.id, "root", value);
  };
  if (!i.external && !i.providerId) {
    if (!provisioning) throw new Review("Нет подтверждённого заказа");
    if (i.orderSentAt && !i.providerHostname) throw new Review("Проверьте имя VPS");
    i.providerHostname ??= hostname(server.user_id, i.id);
    const inventory = await provider.list();
    const matches = inventory.filter((v) => v.hostname === i.providerHostname);
    if (matches.length > 1) throw new Review("Несколько VPS с одним именем");
    let v = matches[0];
    if (v && !i.orderSentAt) throw new Review("Имя VPS уже занято");
    if (!v) {
      if (i.orderSentAt) throw new Review("Заказ уже отправлен, необходима сверка");
      if (dataCenters[location] !== i.dcId || !(await provider.locations()).includes(i.dcId)) {
        if (replacing) throw new Review("Выбранная локация временно недоступна в NetGrid");
        await db().transaction(async (tx) => {
          const [released] = await tx
            .update(instances)
            .set({ status: "deleted" })
            .where(and(eq(instances.id, i.id), expr`order_sent_at is null and provider_id is null`))
            .returning();
          if (!released) throw new Review("Требуется сверка заказа");
          await tx
            .update(servers)
            .set({ status: "pending", location: "", configVersion: expr`config_version+1` })
            .where(eq(servers.id, i.serverId));
          await tx.insert(s.mailOutbox).values({
            to: server.email,
            subject: "Dedicated · выберите другую страну",
            text: "Локация стала недоступна. Выберите другую страну без повторной оплаты " + accountUrl(),
          });
        });
        return true;
      }
      const budget = forecast(inventory, await provider.balance());
      if (budget.balance < budget.due7 + starterCost) throw new Review("Недостаточный баланс");
      publicKey(); // Validate the configured installation key before ordering.
      const [reserved] = await db()
        .update(instances)
        .set({ orderSentAt: new Date(), providerHostname: i.providerHostname })
        .where(and(eq(instances.id, i.id), eq(instances.status, "ordering"), expr`order_sent_at is null and provider_id is null`))
        .returning();
      if (!reserved) throw new Review("Проверьте предыдущий заказ");
      v = await provider.order(i.providerHostname, i.dcId, capture);
    }
    await saveProvider(i, v, encryptedRoot);

    return false;
  }
  let ip: string;
  let nodeName: string;
  let providerPin: string | undefined;
  if (i.external) {
    ip = i.ip?.split("/")[0] ?? "";
    if (!externalAddressAllowed(ip) || ip === previousIp || i.providerId || i.orderSentAt || job.kind === "reboot")
      throw new Review("Проверьте привязку внешнего VPS.");
    nodeName = "external-" + i.id;
    if (i.status === "booting" || i.status === "installing") {
      const origin = new URL(env().PUBLIC_ORIGIN);
      if ((await resolve4(origin.hostname)).includes(ip)) throw new Review("Нельзя устанавливать Dedicated на CP.");
      const [used] = await sql()`select 1 from nodes where enabled and ip=${ip} and id is distinct from ${i.nodeId}
        union all select 1 from dedicated_instances where ip=${ip}::inet and id<>${i.id} and status not in ('released','deleted')`;
      if (used) throw new Review("IP уже используется другим сервером.");
    }
  } else {
    if (!i.providerId) throw new Review("Нет подтверждённого заказа");
    const v = await provider.get(
      i.providerId,
      provisioning && i.status === "booting" && !i.bootstrapSecret ? capture : undefined,
    );
    if (v.hostname !== i.providerHostname || v.dc_id !== i.dcId || v.monthly_price !== starterCost)
      throw new Review("Неверная привязка VPS");
    if (previousIp && previousIp === v.ip) throw new Review("Новый IP совпадает с текущим");
    if (!v.auto_renew && provisioning) {
      await db().update(instances).set({ autoRenew: false }).where(eq(instances.id, i.id));
      throw new Review("Автопродление VPS отключено. Проверьте NetGrid.");
    }
    await saveProvider(i, v);
    if (v.status !== "active" || !v.ip || !v.paid_until) return false;
    ip = v.ip;
    nodeName = v.hostname;
    providerPin = v.ssh_host_key_sha256;
  }
  if (job.kind === "sync_dns" || job.kind === "issue_cert") {
    if (i.status !== "ready") throw new Review("Сервер не готов");
    const dns = new Cloudflare();
    await dns.sync(host, i.serverId, ip);
    if (job.kind === "issue_cert") {
      await dispatchOnce(job, () => issueCertificate(i.serverId, server.slug, dns), verifyCert);
    }
    return true;
  }
  if (job.kind === "reboot") {
    const providerId = i.providerId;
    if (i.status !== "ready" || !providerId) throw new Review("Сервер не готов");
    await dispatchOnce(job, () => provider.reboot(providerId), verifyReboot);
    return true;
  }
  if (i.status === "booting") {
    if (!provisioning || (!i.external && !i.orderSentAt)) throw new Review("Нет подтверждения заказа VPS");
    const stored = i.bootstrapSecret ?? encryptedRoot;
    const pin =
      i.hostFingerprint ??
      providerPin ??
      (async (fingerprint: string) => {
        const [bound] = await db()
          .update(instances)
          .set({ hostFingerprint: fingerprint })
          .where(
            and(
              eq(instances.id, i.id),
              eq(instances.serverId, job.serverId),
              eq(instances.status, "booting"),
              expr`host_fingerprint is null`,
            ),
          )
          .returning({ id: instances.id });
        if (!bound) throw Error("Изменился ключ хоста");
      });
    if (i.external) await bootstrapExternalSSH(ip, pin);
    else await bootstrapSSH(ip, pin, stored ? unseal(i.id, "root", stored) : undefined);
    const secret = generateSecret();
    await db().transaction(async (tx) => {
      const [node] = await tx
        .insert(s.nodes)
        .values({
          kind: "dedicated",
          tenantUserId: server.user_id,
          name: nodeName,
          ip,
          secretHash: hashSecret(secret),
        })
        .returning();
      await tx
        .update(instances)
        .set({ nodeId: node!.id, bootstrapSecret: seal(i.id, "node", secret), status: "installing" })
        .where(eq(instances.id, i.id));
    });
    return false;
  }
  if (i.status === "installing") {
    if (!i.bootstrapSecret || !i.hostFingerprint) throw new Review("Не хватает данных установки");
    const dns = new Cloudflare();
    if (!replacing) await dns.sync(host, i.serverId, ip);
    const [cert] =
      await sql()`select 1 from dedicated_certificates where server_id=${i.serverId} and expires_at>now()+interval '1 day'`;
    if (!cert) await issueCertificate(i.serverId, server.slug, dns);
    await installNode(ip, i.id, unseal(i.id, "node", i.bootstrapSecret), i.hostFingerprint, i.external);
    await db().update(instances).set({ status: "verifying", bootstrapSecret: null }).where(eq(instances.id, i.id));
    return false;
  }
  const [ok] = await sql()`select c.fullchain from nodes n join dedicated_certificates c on c.server_id=${i.serverId}
    where n.id=${i.nodeId} and n.enabled and n.tenant_user_id=${server.user_id}
    and n.last_seen_at>now()-interval '2 minutes' and n.last_health->>'state'='applied'
    and n.last_health->>'instance'=${i.id} and n.last_health->>'configVersion'=${String(server.config_version)}
    and c.applied_at is not null and c.expires_at>now()`;
  if (!ok) return false;
  // Probe TLS by IP with the original SNI before publishing either A record.
  if (replacing && !job.dispatchedAt) {
    await checkEndpoint(host, ip, ok.fullchain, false);
    await publishReplacement(job, host, ip);
    return "dns_published";
  }
  await checkEndpoint(host, ip, ok.fullchain);
  if (replacing) await completeReplacement(job, server.config_version);
  else await completeServer(job, i, server.email);
  return true;
}

export async function runProvisioner(provider = new NetGrid()) {
  if (!enabled()) return;
  const [job] = await db().transaction(async (tx) => {
    const [next] = await tx
      .select()
      .from(op)
      .where(
        expr`(status in ('queued','retry_wait') and next_attempt_at<=now())
    or (status='running' and lease_until<now())`,
      )
      .orderBy(op.nextAttemptAt)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!next) return [];
    return tx
      .update(op)
      .set({ status: "running", attempts: next.attempts + 1, leaseUntil: new Date(Date.now() + 900000) })
      .where(eq(op.id, next.id))
      .returning();
  });
  if (!job) return;
  const provisioning = job.kind === "create" || job.kind === "replace";
  const preparingVps = provisioning || job.kind === "reinstall";
  let waitMs = 5000;
  let status = "retry_wait",
    error: string | null = null;
  try {
    const result = await processOperation(job, provider);
    if (result === true) status = "succeeded";
    // Keep the previous node serving during the A record TTL.
    else if (result === "dns_published") waitMs = 120_000;
    else if (job.attempts >= (preparingVps ? provisionPollLimit : 60)) throw new Review("Истекло время подготовки");
  } catch (ex) {
    error = ex instanceof Review || ex instanceof ChallengeTimeout ? ex.message : "Не удалось выполнить операцию " + job.kind;
    if (ex instanceof Review || (preparingVps ? job.consecutiveErrors + 1 >= provisionErrorLimit : job.attempts >= 10))
      status = "needs_attention";
    if (job.kind === "reinstall" && job.dispatchedAt && status === "needs_attention")
      error = (error ?? "") + " Проверьте переустановку и вход по ключу на прежнем VPS. Парольный вход мог остаться включён.";
  }
  if (job.kind === "replace" && status === "needs_attention") {
    try {
      await restorePreviousDns(job);
    } catch {
      error = "Не удалось восстановить DNS. Проверьте обе A-записи в Cloudflare и текущий VPS.";
    }
  }
  const updated = await db().transaction(async (tx) => {
    const [current] = await tx
      .update(op)
      .set({
        status,
        lastError: error,
        consecutiveErrors: error ? job.consecutiveErrors + 1 : 0,
        leaseUntil: null,
        nextAttemptAt: new Date(Date.now() + (error ? 60_000 : waitMs)),
      })
      .where(and(eq(op.id, job.id), eq(op.status, "running"), eq(op.attempts, job.attempts)))
      .returning({ id: op.id });
    if (current && job.kind === "reinstall" && job.instanceId && status !== "retry_wait")
      await tx
        .update(instances)
        .set({ bootstrapSecret: null })
        .where(and(eq(instances.id, job.instanceId), eq(instances.serverId, job.serverId), eq(instances.status, "released")));
    if (current && status === "needs_attention" && provisioning) {
      await tx
        .update(instances)
        .set({ bootstrapSecret: null })
        .where(and(eq(instances.serverId, job.serverId), eq(instances.status, "booting")));
      if (job.kind === "create")
        await tx
          .update(servers)
          .set({ status: "error" })
          .where(and(eq(servers.id, job.serverId), eq(servers.status, "provisioning")));
    }
    return current;
  });
  if (updated && status === "needs_attention") {
    await enqueueAdminMail("Dedicated · требуется проверка", job.serverId + " — " + error);
    if (job.kind === "create") {
      const [user] = await sql()`select email from users u join dedicated_servers d on u.id=d.user_id where d.id=${job.serverId}`;
      if (user)
        await enqueueMail({
          to: user.email,
          subject: "Настройка Dedicated задерживается",
          text: "Заказ сохранён. Администратор получил уведомление. " + accountUrl(),
        });
    }
  }
}

export async function finishOrders() {
  if (!enabled()) return;
  const rows = await sql()`select o.*,u.email,d.user_id from dedicated_orders o join dedicated_servers d on d.id=o.server_id
 join users u on u.id=d.user_id join subscriptions sub on sub.id=o.subscription_id
 where o.ready_at is null and d.status='ready' and sub.status in ('active','cancelled') and sub.period_end>now()`;
  for (const row of rows) {
    const renewable = new Set(row.cancel_after_ready.length ? await renewableProIds(row.user_id) : []);
    for (const id of row.cancel_after_ready) {
      if (!renewable.has(id)) continue;
      try {
        await cancelUserSubscription(row.user_id, row.email, id);
      } catch {
        await enqueueAdminMail("Dedicated · ошибка отмены Pro", row.user_id + " / " + id);
        await enqueueMail({
          to: row.email,
          subject: "Проверьте автопродление Pro",
          text: "Не удалось отключить автопродление. Проверьте подписки в кабинете " + env().PUBLIC_ORIGIN + "/account",
        });
      }
    }
    await sql()`update dedicated_orders set ready_at=now() where invoice_id=${row.invoice_id}`;
  }
}

export async function lifecycle() {
  if (!enabled()) return;
  await sql().begin(async (tx) => {
    await tx`update subscriptions set status='expired',updated_at=now() where plan='dedicated_family' and status in ('active','cancelled') and period_end<=now()`;
    const rows = await tx`select d.*,u.email,i.id as vm,i.status as phase,i.node_id,i.order_sent_at,i.provider_id,i.external,
 (select max(period_end) from subscriptions where user_id=d.user_id and plan='dedicated_family' and status in ('active','cancelled') and period_end>now()) as until_at
 from dedicated_servers d join users u on u.id=d.user_id left join dedicated_instances i on i.server_id=d.id and i.status not in ('deleted','released')
 for update of d`;
    for (const r of rows) {
      const id = r.id;
      async function mail(key: string, subject: string, text: string) {
        await tx`insert into mail_outbox(id,"to",subject,text) values(${id + ":" + key},${r.email},${subject},${text + " " + accountUrl()}) on conflict do nothing`;
      }
      async function queueRelease() {
        await tx`insert into dedicated_operations(id,server_id,instance_id,idempotency_key,kind)
 values(${crypto.randomUUID()},${id},${r.vm},${"release:" + r.vm},'release') on conflict do nothing`;
      }
      if (r.until_at) {
        const end = new Date(r.until_at).getTime();
        if (end - Date.now() <= 3 * 86400000)
          await mail(
            "soon:" + end,
            "Dedicated · до конца периода меньше трёх дней",
            "Проверьте продление. Если не продлеваете подписку, заранее удалите DNS-профиль с устройств.",
          );
        if (r.phase === "releasing") continue;
        if (r.status === "expired") {
          const next = r.vm ? (r.phase === "ready" ? "ready" : "error") : "pending";
          await tx`update dedicated_servers set status=${next},retain_until=null,config_version=config_version+1 where id=${id}`;
          if (next === "pending")
            await mail(
              "restore:" + end,
              "Dedicated · выберите страну",
              "Настройки сохранены. Запросите новый сервер в кабинете.",
            );
        }
        continue;
      }
      if (r.status !== "expired") {
        await tx`update dedicated_orders set cancel_after_ready='{}' where server_id=${id} and ready_at is null`;
        await tx`update dedicated_servers set status='expired',retain_until=now()+interval '30 days',config_version=config_version+1 where id=${id}`;
        await mail(
          "end:" + r.config_version,
          "Dedicated · подписка закончилась",
          "Удалите DNS-профиль. Доступ к серверу завершён. Настройки сохраняются 30 дней.",
        );
      }
      if (r.vm && r.phase !== "releasing") {
        if (
          (await tx`select id from dedicated_operations where server_id=${id} and status='running' and lease_until>now()`).length
        )
          continue;
        await tx`update dedicated_operations set status='succeeded',last_error='Подписка завершена' where server_id=${id} and kind not in ('release','reinstall') and status not in ('succeeded','cancelled')`;
        if (r.node_id)
          await tx`update nodes set enabled=false,tenant_user_id=null,last_health=null where id=${r.node_id} and kind='dedicated'`;
        const ordered = !!(r.external || r.provider_id || r.order_sent_at);
        await tx`update dedicated_instances set status=${ordered ? "releasing" : "deleted"},bootstrap_secret=null where id=${r.vm}`;
        if (ordered) await queueRelease();
      }
      if (!r.vm && r.retain_until && new Date(r.retain_until).getTime() <= Date.now()) {
        if (
          (
            await tx`select 1 from dedicated_operations where server_id=${id} and kind='reinstall' and status not in ('succeeded','cancelled')`
          ).length
        )
          continue;
        await tx`delete from dedicated_profiles where server_id=${id}`;
        await tx`delete from dedicated_ip_bindings where server_id=${id}`;
        await tx`delete from dedicated_custom_services where server_id=${id}`;
        await tx`delete from dedicated_exclusions where server_id=${id}`;
        await tx`delete from dedicated_certificates where server_id=${id}`;
        await tx`delete from dedicated_operations where server_id=${id}`;
        await tx`delete from dedicated_instances where server_id=${id}`;
        await tx`delete from dedicated_orders where server_id=${id}`;
        await tx`delete from dedicated_servers where id=${id}`;
      }
    }
  });
}

// Recover missed initial webhooks. A change to expiredAt alone is insufficient
// proof of a recurring charge and must never trigger a paid VPS renewal.
export async function reconcileFamily() {
  if (!enabled()) return;
  const pending = await sql()`select ref from invoices where kind='dedicated_family' and status='new' and subscription_id is null
   and created_at between now()-interval '1 day' and now()-interval '2 minutes' order by updated_at limit 20`;
  for (const row of pending) {
    await invoiceStatusByRef(row.ref);
    await sql()`update invoices set updated_at=now() where ref=${row.ref} and status='new'`;
  }
  const rows = await sql()`select id,parent_contract_id,period_end,status from subscriptions where plan='dedicated_family'
   and provider='lava' and parent_contract_id is not null and status in ('active','expired')
   and period_end between now()-interval '2 days' and now()+interval '3 days' order by updated_at limit 20`;
  for (const row of rows) {
    try {
      const invoice = await getInvoice(row.parent_contract_id);
      if (invoice.id !== row.parent_contract_id) throw Error("Неверный договор");
      const end = Date.parse(invoice.subscriptionDetails?.expiredAt ?? "");
      if (invoice.subscriptionStatus === "CANCELLED" && row.status === "active") {
        await sql()`update subscriptions set status='cancelled',cancelled_at=now(),updated_at=now() where id=${row.id} and status='active'`;
      } else if (invoice.subscriptionStatus === "ACTIVE" && end > new Date(row.period_end).getTime() + 86400000) {
        const key = "family-check:" + row.id + ":" + end;
        if (!(await getSetting(key))) {
          await enqueueAdminMail(
            "Dedicated · сверьте продление",
            "Проверьте вебхук продления и оплату договора " + row.parent_contract_id,
          );
          await setSetting(key, true);
        }
      }
    } catch {
      console.warn("[dedicated] не удалось сверить подписку", row.id);
    }
    await sql()`update subscriptions set updated_at=now() where id=${row.id}`;
  }
}
