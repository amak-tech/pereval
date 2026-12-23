import { runLavaMail } from "./lava-mail";
import { refreshDomains } from "@/jobs/domain-feeds";
import { runProvisioner, monitorNetGrid, reconcileFamily, lifecycle, finishOrders } from "./dedicated";
import { checkIssuedDedicated } from "./dedicated-ru-check";
import { renewCertificates } from "@/jobs/dedicated-cert";
/**
 * Фоновый процесс `jobs` (отдельный контейнер из того же образа):
 * outbox почты, истечение ACL, DDNS, сверка подписок, слежение за сертификатом,
 * ежедневный дайджест. Один экземпляр; интервалы — ниже.
 */
import { sendPendingMail } from "@/lib/mail";
import { expireDynamicAcl } from "@/lib/acl";
import { refreshDedicatedHosts, refreshDdnsHosts } from "@/lib/ddns";
import { reconcileSubscriptions } from "@/lib/billing";
import { checkCertificate } from "@/jobs/certwatch";
import { checkNodesLoad } from "@/jobs/nodewatch";
import { scheduledBlockwatch } from "@/jobs/blockwatch";
import { checkSupercellUpstreams } from "@/jobs/supercellwatch";
import { sendDailyDigest } from "@/jobs/digest";
import { watchDomains } from "@/jobs/domain-watch";
import { cleanupRetention } from "@/jobs/retention";

export type Job = {
  name: string;
  everyMs: number;
  run: () => Promise<unknown>;
  last: number;
  running: boolean;
  timeoutMs?: number;
};

export async function withTimeout<T>(promise: Promise<T>, ms: number, jobName: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`[jobs] задача ${jobName} превысила таймаут ${ms}ms`)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export const jobs: Job[] = [
  { name: "lava-mail", everyMs: 60_000, timeoutMs: 120_000, run: runLavaMail, last: 0, running: false },
  { name: "outbox", everyMs: 15_000, timeoutMs: 30_000, run: () => sendPendingMail(20), last: 0, running: false },
  { name: "acl-expire", everyMs: 30_000, timeoutMs: 25_000, run: () => expireDynamicAcl(), last: 0, running: false },
  { name: "dedicated-billing", everyMs: 900000, timeoutMs: 750000, run: reconcileFamily, last: 0, running: false },
  { name: "dedicated-provider", everyMs: 900000, timeoutMs: 120000, run: monitorNetGrid, last: 0, running: false },
  { name: "dedicated-queue", everyMs: 5000, timeoutMs: 840000, run: runProvisioner, last: 0, running: false },
  { name: "dedicated-ru-check", everyMs: 15_000, timeoutMs: 300_000, run: checkIssuedDedicated, last: 0, running: false },
  { name: "dedicated-lifecycle", everyMs: 60000, timeoutMs: 55000, run: lifecycle, last: 0, running: false },
  { name: "dedicated-orders", everyMs: 60000, timeoutMs: 55000, run: finishOrders, last: 0, running: false },
  { name: "dedicated-ddns", everyMs: 60_000, timeoutMs: 45_000, run: refreshDedicatedHosts, last: 0, running: false },
  { name: "ddns", everyMs: 60_000, timeoutMs: 45_000, run: () => refreshDdnsHosts(), last: 0, running: false },
  { name: "nodewatch", everyMs: 60_000, timeoutMs: 45_000, run: () => checkNodesLoad(), last: 0, running: false },
  { name: "blockwatch", everyMs: 60_000, timeoutMs: 180_000, run: () => scheduledBlockwatch(), last: 0, running: false },
  { name: "reconcile", everyMs: 6 * 3_600_000, timeoutMs: 120_000, run: () => reconcileSubscriptions(), last: 0, running: false },
  { name: "dedicated-cert", everyMs: 6 * 3600000, timeoutMs: 1800000, run: renewCertificates, last: 0, running: false },
  { name: "certwatch", everyMs: 12 * 3_600_000, timeoutMs: 60_000, run: () => checkCertificate(), last: 0, running: false },
  {
    name: "supercellwatch",
    everyMs: 12 * 3_600_000,
    timeoutMs: 60_000,
    run: () => checkSupercellUpstreams(),
    last: 0,
    running: false,
  },
  { name: "digest", everyMs: 3_600_000, timeoutMs: 60_000, run: () => sendDailyDigest(), last: 0, running: false },
  { name: "domain-feeds", everyMs: 3600000, timeoutMs: 1800000, run: refreshDomains, last: 0, running: false },
  { name: "domain-watch", everyMs: 24 * 3_600_000, timeoutMs: 300_000, run: watchDomains, last: 0, running: false },
  { name: "retention", everyMs: 24 * 3_600_000, timeoutMs: 180_000, run: () => cleanupRetention(), last: 0, running: false },
];

let stopping = false;

async function tick(): Promise<void> {
  const now = Date.now();
  for (const job of jobs) {
    if (job.running || now - job.last < job.everyMs) continue;
    job.running = true;
    job.last = now;
    const timeout = job.timeoutMs ?? Math.min(Math.max(job.everyMs * 2, 30_000), 300_000);
    withTimeout(job.run(), timeout, job.name)
      .then((res) => {
        if (res && typeof res === "object") console.log(`[jobs] ${job.name}: ${JSON.stringify(res)}`);
        else if (typeof res === "number" && res > 0) console.log(`[jobs] ${job.name}: ${res}`);
      })
      .catch((err) => console.error(`[jobs] ${job.name} failed:`, err))
      .finally(() => {
        job.running = false;
      });
  }
}

async function main(): Promise<void> {
  console.log(`[jobs] старт, ${jobs.length} задач`);
  const timer = setInterval(() => {
    if (!stopping) void tick();
  }, 5_000);
  void tick();
  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    console.log("[jobs] остановка");
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
  void main();
}
