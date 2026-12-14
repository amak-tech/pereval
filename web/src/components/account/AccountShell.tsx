import Link from "next/link";
import { signOut } from "@/lib/auth";
import { isAdminEmail } from "@/lib/admin";
import type { ReactNode } from "react";

export function AccountShell({ email, active, children }: {
  email: string;
  active: "dedicated" | "pro";
  children: ReactNode;
}) {
  return (
    <div className="wrap py-10">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="eyebrow m-0 mb-1">Личный кабинет</p>
          <h1 className="m-0 text-[clamp(24px,5vw,32px)] font-semibold tracking-tight">Мои подписки</h1>
          <p className="m-0 mt-1 text-sm text-mute">
            {email}
            {isAdminEmail(email) ? (
              <>
                {" · "}
                <Link href="/admin">админ-панель</Link>
              </>
            ) : null}
          </p>
        </div>
        <form
          action={async () => {
            "use server";
            await signOut({ redirectTo: "/" });
          }}
        >
          <button type="submit" className="btn-secondary !px-3 !py-1.5 !text-sm">
            Выйти
          </button>
        </form>
      </div>
      <nav aria-label="Тарифы" className="my-6 flex gap-1 rounded-xl border border-line bg-panel p-1 sm:w-fit">
        {(["dedicated", "pro"] as const).map((tab) => (
          <Link
            key={tab}
            href={tab === "dedicated" ? "/account/dedicated" : "/account?tab=pro"}
            aria-current={active === tab ? "page" : undefined}
            className={`flex-1 rounded-lg px-5 py-2.5 text-center text-sm font-semibold sm:min-w-32 ${active === tab
              ? "bg-accent-soft text-accent" : "text-mute hover:text-ink"}`}
          >
            {tab === "dedicated" ? "Dedicated" : "Pro"}
          </Link>
        ))}
      </nav>
      {children}
    </div>
  );
}
