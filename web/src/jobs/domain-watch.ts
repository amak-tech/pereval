import { sql } from "@/lib/db/client";
import { env } from "@/lib/env";
import { currentConflicts, registryOverview } from "@/lib/domain-registry";
import { adminAlertMail } from "@/lib/mail-templates";
import { enqueueAdminMail } from "@/lib/mail";
import { getSetting, setSetting } from "@/lib/settings";

export async function watchDomains() {
  const db = sql();
  await db`delete from domain_blocklist_imports where published_version is null and created_at < now() - interval '24 hours'`;
  const sources = await registryOverview();
  if (!sources.some(s => s.version)) return;
  const days = env().BLOCKLIST_REMINDER_DAYS;
  const stale = sources.filter(s => s.key !== "manual" &&
    (!s.published || (s.checked ?? s.published).getTime() < Date.now() - days * 86400000));
  const conflicts = await currentConflicts();
  const key = "blocklist:catalog-conflicts";
  const previous = await getSetting<string[]>(key);
  const lines = stale.map(s => s.label + " — требуется обновление списка");
  if (conflicts.length && JSON.stringify(previous) !== JSON.stringify(conflicts)) {
    lines.push("Пересечения с каталогом Free и Pro", ...conflicts);
  }
  if (lines.length) {
    const mail = adminAlertMail("Проверка ограничений доменов", lines.join("\n"));
    await enqueueAdminMail(mail.subject, mail.text, mail.html);
  }
  await setSetting(key, conflicts);
}
