import { expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { db, schema } from "../db/client";
import { hashSecret } from "../crypto";
import { enrollNodes } from "../node-enrollment";
import { authenticateNode } from "../nodes";

vi.mock("../db/client", async original => ({ ...(await original<typeof import("../db/client")>()), db: vi.fn() }));

const worker = { name: "test-eu-1", ip: "192.0.2.41", kind: "pro_worker", secretHash: hashSecret("only-this-worker") };

it("rejects Dedicated, malformed hashes and reserved DNS names before any database access", async () => {
  for (const patch of [{ kind: "dedicated" }, { secretHash: "raw" }, { name: "pro-dns" }, { kind: "free_primary" }]) {
    await expect(enrollNodes([{ ...worker, ...patch }], "test")).rejects.toThrow("Некорректный список");
  }
});

it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL)("enrolls each worker once, preserves disabled nodes and rolls back conflicts", async () => {
  const client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1 });
  const done = new Error("rollback");
  try {
    await client.begin(async tx => {
      const adapter = Object.assign(tx, { begin: tx.savepoint, options: client.options }) as unknown as typeof client;
      vi.mocked(db).mockReturnValue(drizzle(adapter, { schema }) as unknown as ReturnType<typeof db>);
      const second = { ...worker, name: "test-eu-2", ip: "192.0.2.42", secretHash: hashSecret("second") };
      expect((await enrollNodes([worker, second], "ci")).created).toEqual([worker.name, second.name]);
      expect((await enrollNodes([worker, second], "ci")).created).toEqual([]);
      const req = new Request("https://example.org", { headers: { authorization: "Bearer only-this-worker" } });
      expect((await authenticateNode(req, ["pro_worker"])).name).toBe(worker.name);
      await expect(authenticateNode(req, ["pro_dns"])).rejects.toMatchObject({ status: 403 });
      await tx`update nodes set enabled=false where name=${worker.name}`;
      expect((await enrollNodes([worker], "ci")).disabled).toEqual([worker.name]);
      await expect(authenticateNode(req)).rejects.toMatchObject({ status: 401 });
      const third = { ...worker, name: "test-eu-3", ip: "192.0.2.43", secretHash: hashSecret("third") };
      for (const patch of [{ name: worker.name }, { ip: worker.ip }, { secretHash: worker.secretHash }]) {
        await expect(enrollNodes([third, { ...second, ...patch }], "ci")).rejects.toThrow("Конфликт");
      }
      expect(await tx`select id from nodes where name=${third.name}`).toHaveLength(0);
      const events = await tx`select details from audit_log where action='admin.node_enroll'`;
      expect(events).toHaveLength(2);
      expect(JSON.stringify(events)).not.toContain(worker.secretHash);
      throw done;
    });
  } catch (error) {
    if (error !== done) throw error;
  } finally {
    await client.end();
  }
});
