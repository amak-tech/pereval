import { FamilyForm } from "@/components/dedicated/FamilyForm";
import { sql } from "@/lib/db/client";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { dedicatedAccount } from "@/lib/dedicated-account";
import { family } from "@/lib/dedicated-access";
import { Dashboard } from "./Dashboard";

export const metadata = { title: "Dedicated Семья", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function DedicatedPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/account/login");
  const subs =
    await sql()`select id from subscriptions where user_id=${session.user.id} and provider='lava' and plan='dedicated_family' and status in ('active','past_due')`;
  const account = await dedicatedAccount(session.user.id);
  return (
    <div className="wrap py-8">
      <Link href="/account" className="text-sm">
        ← Личный кабинет
      </Link>
      <h1 className="mb-5 mt-4 text-3xl">Dedicated Семья</h1>
      {subs.map((s) => (
        <FamilyForm key={s.id} subscriptionId={s.id} />
      ))}
      {account ? (
        <Dashboard server={account} locations={family.locations} limits={family.limits} />
      ) : (
        <section className="card">
          <p>У вас пока нет подписки Dedicated.</p>
          <Link className="btn-primary" href="/dedicated">
            Подробнее о тарифе
          </Link>
        </section>
      )}
    </div>
  );
}
