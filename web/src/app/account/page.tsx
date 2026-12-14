import { sql } from "@/lib/db/client";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { AccountShell } from "@/components/account/AccountShell";
import { AccountDashboard } from "@/components/account/AccountDashboard";

export const metadata: Metadata = {
  title: "Личный кабинет",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default async function AccountPage({ searchParams }: {
  searchParams: Promise<{ tab?: string }>;
}) {
  const session = await auth();
  if (!session?.user?.id || !session.user.email) redirect("/account/login");
  if ((await searchParams).tab !== "pro") {
    const [server] = await sql()`select 1 from dedicated_servers
      where user_id=${session.user.id} and status <> 'expired' limit 1`;
    if (server) redirect("/account/dedicated");
  }
  return (
    <AccountShell active="pro" email={session.user.email}>
      <AccountDashboard />
    </AccountShell>
  );
}
