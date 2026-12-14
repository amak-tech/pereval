"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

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
          <label>
            Страна сервера · после покупки изменить нельзя
            <select
              required
              name="location"
              className="input mt-2 w-full"
              defaultValue={locations.find((l) => l.recommended)?.id}
            >
              {locations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                  {l.recommended ? " · рекомендуем" : ""}
                </option>
              ))}
            </select>
          </label>
          <label>
            Ежемесячное списание
            <select name="currency" className="input mt-2 w-full">
              <option value="RUB">1 190 ₽</option>
              <option value="USD">14 $</option>
            </select>
          </label>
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
