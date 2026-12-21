import { eq, or } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/lib/db/client";

const registration = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  kind: z.enum(["free_primary", "pro_dns", "pro_worker"]),
  ip: z.ipv4(),
  secretHash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict().refine(({ name, kind }) => {
  if (kind === "free_primary") return name === "primary";
  if (kind === "pro_dns") return name === "pro-dns" || name === "pro-dns-ru";
  return name !== "primary" && name !== "pro-dns" && name !== "pro-dns-ru";
});

/** Только admin CLI по SSH. Повторный деплой не меняет чужой ключ и не включает отключённую ноду. */
export async function enrollNodes(input: unknown, admin: string) {
  const parsed = z.array(registration).min(1).safeParse(input);
  if (!parsed.success) throw new Error("Некорректный список нод для регистрации");
  const n = schema.nodes;
  return db().transaction(async (tx) => {
    const created: string[] = [];
    const disabled: string[] = [];
    for (const entry of parsed.data) {
      const { name, kind, ip, secretHash } = entry;
      const matches = await tx.select().from(n).where(or(eq(n.name, name), eq(n.ip, ip), eq(n.secretHash, secretHash))).for("update");
      if (matches.length) {
        const node = matches[0]!;
        if (matches.length !== 1 || node.name !== name || node.kind !== kind || node.ip !== ip ||
            node.secretHash !== secretHash || node.tenantUserId !== null) {
          throw new Error(`Конфликт регистрации ${name} (${ip}). Проверьте имя, IP и секрет ноды. Ключи не заменены.`);
        }
        if (!node.enabled) disabled.push(name);
        continue;
      }
      const [row] = await tx.insert(n).values(entry).returning({ id: n.id });
      await tx.insert(schema.auditLog).values({
        action: "admin.node_enroll", details: { admin, nodeId: row!.id, name, kind, ip },
      });
      created.push(name);
    }
    return { created, disabled };
  });
}
