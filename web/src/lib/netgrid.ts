import { createHash } from "node:crypto";
import { z } from "zod";
import { env } from "./env";
import locations from "@/generated/dedicated-locations.json";

export const dataCenters: Record<string, number> = locations;
export const starterCost = 298; // EUR cents per month. Inventory price differs from actual charges.
const osItem = "ubuntu-24.04";
const id = z.union([z.number().int().positive(), z.string().regex(/^[a-zA-Z0-9_-]+$/)]).transform(String);
const cents = z.coerce
  .number()
  .nonnegative()
  .transform((n) => Math.round(n * 100));
const vm = z
  .object({
    id,
    hostname: z.string(),
    status: z.string(),
    ip: z.string().nullish(),
    dc_id: z.coerce.number().int(),
    autorenew: z.boolean().optional(),
    auto_renew: z.boolean().optional(),
    paid_until: z.string().datetime({ offset: true }).nullish(),
    next_charge_at: z.string().datetime({ offset: true }).nullish(),
    monthly_price: cents,
    ssh_host_key_sha256: z.string().optional(),
  })
  .refine(
    (v) =>
      (v.autorenew ?? v.auto_renew) !== undefined &&
      (v.autorenew === undefined || v.auto_renew === undefined || v.autorenew === v.auto_renew),
  )
  .transform(({ autorenew, ...v }) => ({ ...v, auto_renew: (autorenew ?? v.auto_renew)! }));
export type VPS = z.infer<typeof vm>;
const textField = z.union([
  z.string(),
  z.record(z.string().regex(/^\d+$/), z.string().length(1)).transform((v) => Object.values(v).join("")),
]);
const external = z.object({
  id,
  hostname: textField,
  ip: textField.nullish(),
  datacenter: z.string(),
  period: z.literal(1),
  price: cents,
  pricelist_name: z.string().optional(),
  autoprolong: z.number().int().nonnegative(),
  expiredate: z.string().date(),
  vm_state: z.string(),
  status_label: z.string(),
});
type Center = { id: number; name?: string };
function decode(value: unknown, centers: Center[]): VPS {
  if (!value || typeof value !== "object" || !("autoprolong" in value)) return vm.parse(value);
  const row = external.parse(value);
  const matches = centers.filter((c) => c.name === row.datacenter);
  if (matches.length !== 1) throw Error("Неизвестный дата-центр NetGrid");
  return {
    id: row.id,
    hostname: row.hostname,
    ip: row.ip,
    dc_id: matches[0]!.id,
    monthly_price: /^Starter\b/i.test(row.pricelist_name ?? "") ? starterCost : row.price,
    auto_renew: row.autoprolong > 0,
    status:
      row.status_label.toLowerCase() === "active"
        ? (row.vm_state || row.status_label).toLowerCase()
        : row.status_label.toLowerCase(),
    paid_until: row.expiredate + "T00:00:00Z",
  };
}
export function hostname(userId: string, instance: string) {
  const code = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 8);
  return `pv-${code(userId)}-${code(instance)}`;
}

// External API boundary. Keep paid calls disabled until the provider contract is verified.
export class NetGrid {
  constructor(private readonly request = fetch) {}
  private async api(path: string, method = "GET", body?: object) {
    const e = env();
    if (!e.NETGRID_API_KEY) throw Error("Не задан NETGRID_API_KEY");
    if (
      (method !== "GET" || !["/datacenters", "/plans", "/os", "/balance", "/vps"].includes(path)) &&
      e.NETGRID_CONTRACT_VERIFIED !== "1"
    )
      throw Error("Контракт NetGrid не подтверждён");
    const response = await this.request("https://billing.netgrid.host/api/v1/ext" + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(method === "POST" && path === "/vps" ? 30000 : 20000),
      headers: { Authorization: "Bearer " + e.NETGRID_API_KEY, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw Error("NetGrid HTTP " + response.status);
    if (response.status === 204) return null;
    const payload = await response.json();
    if (payload?.success === false || payload?.next_page || payload?.meta?.last_page > 1) throw Error("Неполный ответ NetGrid");
    return payload?.data ?? payload;
  }
  async balance() {
    return z.object({ balance: cents, currency: z.literal("EUR") }).parse(await this.api("/balance")).balance;
  }
  async list() {
    const payload = await this.api("/vps");
    if (Array.isArray(payload)) return vm.array().parse(payload);
    const { vps } = z
      .object({ vps: z.object({ items: z.array(z.unknown()), total: z.number().int(), page: z.literal(1) }) })
      .parse(payload);
    if (vps.items.length !== vps.total) throw Error("Неполный список VPS NetGrid");
    const centers = await this.datacenters();
    return vps.items.map((item) => decode(item, centers));
  }
  async get(value: string, receive?: (password: string) => void) {
    const result = await this.api("/vps/" + id.parse(value));
    const v = decode(result, await this.datacenters());
    if (v.id !== value) throw Error("Неверный VPS");
    capturePassword(result, receive);
    return v;
  }
  async datacenters() {
    const payload = await this.api("/datacenters");
    const rows = z.object({ datacenters: z.array(z.unknown()) }).safeParse(payload);
    return z
      .array(
        z.object({
          id: z.coerce.number().int().positive(),
          name: z.string().optional(),
          country_code: z.string().optional(),
          available: z.boolean().default(true),
        }),
      )
      .parse(rows.success ? rows.data.datacenters : payload);
  }
  async locations() {
    const [dcs, plans, os] = await Promise.all([this.datacenters(), this.api("/plans"), this.api("/os")]);
    const plan = z
      .object({ plans: z.array(z.object({ id, name: z.string(), your_price_month_eur: cents })) })
      .parse(plans)
      .plans.find((p) => p.id === env().NETGRID_STARTER_ID && p.name === "Starter" && p.your_price_month_eur === starterCost);
    const ubuntu = z
      .object({ families: z.array(z.object({ family_slug: z.string(), items: z.array(z.object({ id: z.string() })) })) })
      .parse(os)
      .families.find((f) => f.family_slug === "ubuntu");
    if (!plan || !ubuntu?.items.some((o) => o.id === osItem)) return [];
    return dcs.filter((dc) => dc.available).map((dc) => Number(dc.id));
  }
  async order(name: string, dc: number, receive?: (password: string) => void): Promise<VPS> {
    const e = env();
    const result = await this.api("/vps", "POST", {
      hostname: z.string().regex(/^pv-[a-f0-9]{8}-[a-f0-9]{8}$/).parse(name),
      dc_id: dc,
      plan_id: z.coerce.number().int().positive().parse(e.NETGRID_STARTER_ID),
      os_family_slug: "ubuntu",
      os_item_id: osItem,
      period: 1,
      autorenew: true,
    });
    // POST returns an order receipt before the IP and VM details are available.
    if (result?.item_id != null) {
      const receipt = z.object({ item_id: id, hostname: textField, state: z.string() }).parse(result);
      if (receipt.hostname !== name) throw Error("Неверное имя заказанного сервера");
      capturePassword(result, receive);
      return {
        id: receipt.item_id,
        hostname: receipt.hostname,
        status: "ordering",
        dc_id: dc,
        monthly_price: starterCost,
        auto_renew: true,
      } satisfies VPS;
    }
    const v = decode(result.vps ?? result, await this.datacenters());
    capturePassword(result, receive);
    return v;
  }
  async reinstall(value: string, password: string) {
    const result = await this.api("/vps/" + id.parse(value) + "/reinstall", "POST", { os_id: osItem, password });
    z.object({ ok: z.literal(true) }).parse(result);
  }
  async reboot(value: string) {
    const result = await this.api("/vps/" + id.parse(value) + "/power/reboot", "POST");
    if (result?.ok === false || result === false) throw Error("NetGrid не подтвердил перезагрузку");
  }
}

export function forecast(vms: VPS[], balance: number, now = Date.now()) {
  const active = vms.filter((v) => !["deleted", "terminated"].includes(v.status));
  const cost = active.reduce((n, v) => n + v.monthly_price, 0);
  const due = (days: number) =>
    active.reduce((n, v) => {
      const date = v.next_charge_at ?? v.paid_until;
      return n + (!date || Date.parse(date) <= now + days * 86400000 ? v.monthly_price : 0);
    }, 0);
  return { balance, cost, days: cost ? Math.floor((balance * 30) / cost) : null, due7: due(7), due14: due(14), due30: due(30) };
}

function capturePassword(
  result: { root_password?: unknown; vps?: { root_password?: unknown } },
  receive?: (password: string) => void,
) {
  if (!receive) return;
  const parsed = textField.safeParse(result.root_password ?? result.vps?.root_password);
  if (parsed.success && parsed.data) receive(parsed.data);
}
