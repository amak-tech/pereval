import { it, expect, vi } from "vitest";
import postgres from "postgres";
import { sql } from "../db/client";
import { checkDomain, previewList, publishList, registryOverview } from "../domain-registry";

vi.mock("../db/client", () => ({ sql: vi.fn() }));

// Run against a migrated, disposable PostgreSQL database. All changes are rolled back.
it.skipIf(!process.env.BLOCKLIST_TEST_DATABASE_URL)("publishes isolated snapshots and rejects stale or unsafe replacements", async () => {
  const db = postgres(process.env.BLOCKLIST_TEST_DATABASE_URL!, { max: 1 });
  const admin = { id: null, email: "test@example.org" };
  const rollback = new Error("test complete");
  try {
    await db.begin(async tx => {
      vi.mocked(sql).mockReturnValue(new Proxy(tx, {
        get(target, key) { return key === "begin" ? tx.savepoint : Reflect.get(target, key); }
      }) as unknown as ReturnType<typeof sql>);
      const preview = (body: string, source: "rkn" | "mininform" | "manual" = "rkn", mode: "append" | "replace" | "remove" = "replace") =>
        previewList(admin, source, mode, new Response(body).body);
      await tx`insert into users (id,email) values ('registry-test','registry@example.org')`;
      await tx`insert into dedicated_servers (id,user_id,slug,location) values ('test','registry-test','registry-test','nl')`;
      await tx`insert into dedicated_custom_services (id,server_id,name) values ('service','test','test')`;
      await tx`insert into dedicated_custom_domains (service_id,domain) values ('service','a.example.org')`;
      const status = async () => (await tx`select status from dedicated_custom_domains where service_id='service'`)[0]?.status;
      const first = await preview("example.org\nExample.org\nпример.рф");
      expect(first).toMatchObject({ duplicates:1, total:2, affected:1 });
      const stale = await preview("other.example");
      await expect(publishList({...admin,email:"other@example.org"},first.id,false)).rejects.toThrow("отчёт");
      await publishList(admin, first.id, false);
      expect(await status()).toBe("restricted");
      await expect(publishList(admin, stale.id, true)).rejects.toThrow("изменился");
      expect((await checkDomain("a.example.org")).ready).toBe(false);
      await publishList(admin, (await preview("example.org","mininform")).id, false);
      expect((await checkDomain("a.example.org")).matches).toHaveLength(2);
      for (const body of ["", "bad\ngood.example"]) {
        const draft = await preview(body);
        await expect(publishList(admin,draft.id,true)).rejects.toThrow("отчёт");
      }
      const replace = await preview("other.example");
      await expect(publishList(admin,replace.id,false)).rejects.toThrow("отчёт");
      await publishList(admin,replace.id,true);
      expect((await checkDomain("a.example.org")).matches).toHaveLength(1);
      expect(await status()).toBe("restricted");
      await publishList(admin,(await preview("another.example","mininform")).id,true);
      expect(await status()).toBe("pending");
      await publishList(admin,(await preview("example.org","mininform","append")).id,false);
      const undo = await previewList(admin,"rkn","rollback",null,first.id);
      await publishList(admin,undo.id,true);
      expect((await checkDomain("пример.рф")).matches).toHaveLength(1);
      await publishList(admin,(await preview("example.org","manual","append")).id,false);
      await publishList(admin,(await preview("example.org","manual","remove")).id,true);
      expect((await checkDomain("example.org")).matches).toHaveLength(2);
      expect((await registryOverview()).find(s => s.key === "manual")?.total).toBe(0);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  } finally { await db.end(); }
});
