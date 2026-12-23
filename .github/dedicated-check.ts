import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "@/lib/db/client";
import { queueDedicatedCheck } from "@/lib/family-admin";

// Pin the owner and current IP without putting either in public Actions inputs.
async function check() {
  const targets = await sql()`select i.id, i.server_id, now()::text as started
    from dedicated_instances i join dedicated_servers d on i.server_id=d.id
    where i.status='ready' and i.software_version in ('dedicated-6','dedicated-7','dedicated-8')
      and encode(sha256(convert_to(d.user_id || ':' || host(i.ip),'UTF8')),'hex')=${process.argv[2]}`;
  if (targets.length !== 1) throw Error();
  const target = targets[0]!;
  await queueDedicatedCheck({ id: null, email: "cli:github-actions" }, target.server_id, target.id);
  console.log("Dedicated check queued");
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(5000);
    const [result] = await sql()`select s.value->>'report' as report from dedicated_instances i
      join settings s on s.key='dedicated-ru:' || i.id and s.value->>'ip'=host(i.ip)
      where i.id=${target.id} and i.status='ready' and i.ru_check_at is null
        and s.updated_at>=${target.started}::timestamptz`;
    if (!result) continue;
    // Allow only measurements, never customer data, raw responses or Globalping URLs.
    for (const line of result.report.split("\n")) {
      if (/^(UDP|TCP|HTTP|HTTPS)\/(53|853|443|80) · (повтор · )?\d\/\d( · без подтверждения \d)?$/.test(line) ||
          /^  [А-Яа-яёЁA-Za-z.]+ AS\d+, [А-Яа-яёЁ-]+ — [А-Яа-яёЁA-Za-z0-9 ,]+$/.test(line))
        console.log("Measurement " + line);
    }
    console.log("Dedicated check complete");
    return;
  }
  throw Error();
}

try {
  await check();
} catch {
  console.error("Could not queue or confirm the Dedicated check. Inspect the admin panel.");
  process.exitCode = 1;
} finally {
  await sql().end({ timeout: 2 });
}
