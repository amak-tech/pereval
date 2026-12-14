import { it, expect, vi } from "vitest";
import ssh from "ssh2";
import { bootstrapSSH } from "@/jobs/dedicated-install";
import { env } from "../env";
import { NetGrid } from "../netgrid";

it("pins the first host and requires independent key-only sessions for hardening and verification", async () => {
  const e = env(),
    before = e.DEDICATED_SSH_KEY_B64;
  try {
    e.DEDICATED_SSH_KEY_B64 = Buffer.from(ssh.utils.generateKeyPairSync("ed25519").private).toString("base64");
    const pin = vi.fn(async () => {});
    const run = vi.fn<NonNullable<Parameters<typeof bootstrapSSH>[3]>>(async (_ip, verify) => {
      if (typeof verify === "function") await verify("SHA256:demo");
    });
    await bootstrapSSH("1.1.1.1", pin, "temporary", run);
    expect(pin).toHaveBeenCalledWith("SHA256:demo");
    expect(run).toHaveBeenCalledTimes(3);
    const [add, harden, check] = run.mock.calls;
    expect(add![3].toString()).toMatch(/^ssh-ed25519 /);
    expect(add![4]).toBe("temporary");
    for (const call of [harden!, check!]) {
      expect(call[1]).toBe("SHA256:demo");
      expect(call[4]).toBeUndefined();
    }
    expect(harden![2]).toBe("bash -s");
    expect(check![2]).toContain("passwordauthentication no");
    run.mockClear();
    run.mockRejectedValueOnce(Error("failed"));
    await expect(bootstrapSSH("1.1.1.1", "SHA256:demo", "temporary", run)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    e.DEDICATED_SSH_KEY_B64 = before;
  }
});

it("keeps the initial root password out of inventory objects", async () => {
  const e = env(),
    before = { ...e };
  try {
    Object.assign(e, {
      NETGRID_CONTRACT_VERIFIED: "1",
      NETGRID_API_KEY: "test",
      NETGRID_STARTER_ID: "1",
    });
    const provider = new NetGrid(async (url) =>
      Response.json(
        String(url).endsWith("datacenters")
          ? { datacenters: [] }
          : {
              item_id: 10,
              operation_id: 7,
              hostname: "pv-12345678-abcdef01",
              state: "pending",
              expires_at: "2027-01-10",
              new_balance: 40,
              root_password: "temporary",
            },
      ),
    );
    const capture = vi.fn();
    const response = await provider.order("pv-12345678-abcdef01", 1, capture);
    expect(response).toMatchObject({ id: "10", dc_id: 1, status: "ordering", hostname: "pv-12345678-abcdef01" });
    expect(capture).toHaveBeenCalledWith("temporary");
    expect(JSON.stringify(response)).not.toContain("temporary");
  } finally {
    Object.assign(e, before);
  }
});
