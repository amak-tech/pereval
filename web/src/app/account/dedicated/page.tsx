import { AccountShell } from "@/components/account/AccountShell";
import { renewableProIds } from "@/lib/family-billing";
import { FamilyForm } from "@/components/dedicated/FamilyForm";
import { sql } from "@/lib/db/client";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { dedicatedAccount } from "@/lib/dedicated-account";
import { family, familySalesOpen } from "@/lib/dedicated-access";
import { Dashboard } from "./Dashboard";

export const metadata = { title: "Dedicated Семья", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function DedicatedPage() {
  const session = await auth();
  if (!session?.user?.id || !session.user.email) redirect("/account/login?product=dedicated");
  const subs =
    await sql()`select id from subscriptions where user_id=${session.user.id} and provider='lava' and plan='dedicated_family' and status in ('active','past_due')`;
  const account = await dedicatedAccount(session.user.id);
  return (
    <AccountShell active="dedicated" email={session.user.email}>
      <h2 className="mb-5 mt-4 text-2xl">Dedicated «Семья»</h2>
      {subs.map((s) => (
        <FamilyForm key={s.id} subscriptionId={s.id} />
      ))}
      {account ? (
        <Dashboard server={account} locations={family.locations} limits={family.limits} />
      ) : (
        <section className="card">
          {subs.length ? <p>Подписка оформлена. Обновите страницу, чтобы проверить статус сервера.</p> :
            familySalesOpen(session.user.email) ? (
              <>
                <p className="mt-0">Персональный сервер с выделенным IP и до {family.limits.max_profiles} профилей. 1 190 ₽ или 14 $ в месяц.</p>
                <p>Выберите страну и валюту оплаты. Когда сервер будет готов, мы сообщим по почте.</p>
                <FamilyForm locations={family.locations} canCancelPro={!!session?.user?.id && (await renewableProIds(session.user.id)).length > 0} />
              </>
            ) : <p>Подключение временно недоступно.</p>}
          <Link className="mt-4 inline-block text-sm" href="/dedicated#family">Подробнее о тарифе</Link>
        </section>
      )}
    </AccountShell>
  );
}
