"use client";
import { track } from "@/components/track";
import { useState, type SelectHTMLAttributes } from "react";
import { ChevronDown } from "lucide-react";
import { useRouter } from "next/navigation";
import Link from "next/link";

function PlanSelect({ label, hint, ...props }: SelectHTMLAttributes<HTMLSelectElement> & {
  label: string;
  hint?: string;
}) {
  return (
    <label className="grid min-w-0 gap-1.5">
      <span className="text-sm font-semibold">{label}</span>
      <span className="relative block min-w-0">
        <select
          {...props}
          className="min-h-12 w-full cursor-pointer appearance-none rounded-xl border border-line-strong bg-panel-elevated py-3 pl-4 pr-14 text-base font-medium text-ink transition-colors hover:border-accent focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/30"
        />
        <span className="pointer-events-none absolute inset-y-2 right-0 grid w-12 place-items-center border-l border-line-strong text-accent">
          <ChevronDown aria-hidden className="h-5 w-5" />
        </span>
      </span>
      {hint && <span className="text-sm text-mute">{hint}</span>}
    </label>
  );
}

export function FamilyForm({
  locations = [],
  canCancelPro = false,
  subscriptionId,
}: {
  locations?: { id: string; name: string; recommended?: boolean }[];
  subscriptionId?: string;
  canCancelPro?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  return (
    <form
      className="grid max-w-xl gap-4"
      onSubmit={async (event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        if (subscriptionId && !confirm("Отключить автопродление Dedicated? Доступ сохранится до конца оплаченного периода."))
          return;
        if (!subscriptionId) track("dedicated_checkout_start", { source: window.location.pathname === "/dedicated" ? "dedicated" : "account" });
        setBusy(true);
        setMessage("");
        try {
          const res = await fetch(subscriptionId ? "/api/account/subscription/cancel" : "/api/billing/dedicated", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
              subscriptionId
                ? { subscriptionId }
                : {
                    currency: form.get("currency"),
                    location: form.get("location"),
                    cancelPro: form.has("cancel"),
                    consent: form.has("consent"),
                  },
            ),
          });
          if (res.status === 401) {
            router.push("/account/login?product=dedicated");
            return;
          }
          const data = await res.json();
          if (!data.ok) {
            setMessage(data.message || "Операция недоступна.");
            return;
          }
          if (subscriptionId) window.location.reload();
          else window.location.assign(data.paymentUrl);
        } catch {
          setMessage("Не удалось связаться с сервером. Проверьте статус в кабинете.");
        } finally {
          setBusy(false);
        }
      }}
    >
      {!subscriptionId && (
        <>
          <PlanSelect
            label="Страна сервера"
            hint="После покупки изменить страну нельзя."
            required
            name="location"
            defaultValue={locations.find((l) => l.recommended)?.id}
          >
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
                {l.recommended ? " · рекомендуем" : ""}
              </option>
            ))}
          </PlanSelect>
          <PlanSelect label="Валюта оплаты" name="currency">
            <option value="RUB">1 190 ₽ в месяц · RUB</option>
            <option value="USD">14 $ в месяц · USD</option>
          </PlanSelect>
          {canCancelPro && (
            <label>
              <input type="checkbox" name="cancel" /> Когда сервер будет готов, отключить автопродление Pro и дополнительных IP.
              Доступ сохранится до конца оплаченного срока. Если оставить поле пустым, подписки будут продлеваться отдельно.
            </label>
          )}
          <label>
            <input type="checkbox" name="consent" required /> Принимаю <Link href="/terms">условия</Link> и{" "}
            <Link href="/privacy">политику конфиденциальности</Link>, согласен на ежемесячное автопродление.
          </label>
        </>
      )}
      <button disabled={busy} className={subscriptionId ? "btn-secondary" : "btn-primary"}>
        {busy ? "Подождите…" : subscriptionId ? "Отключить автопродление Dedicated" : "Перейти к оплате"}
      </button>
      {message && <p role="alert">{message}</p>}
    </form>
  );
}
