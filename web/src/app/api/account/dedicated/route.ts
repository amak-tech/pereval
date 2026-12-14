import { requireUser } from "@/lib/auth";
import { dedicatedAccount } from "@/lib/dedicated-account";
import { handle, json } from "@/lib/http";

export function GET() {
  return handle(async () => json({ ok: true, server: await dedicatedAccount((await requireUser()).id) }));
}
