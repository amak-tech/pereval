"use client";

import Link from "next/link";
import { useState } from "react";

export default function LoginConsent() {
  const [accepted, setAccepted] = useState(false);

  return (
    <>
      <label className="peer flex items-start gap-2.5 text-sm leading-relaxed">
        <input
          type="checkbox"
          name="consent"
          required
          checked={accepted}
          onChange={(event) => setAccepted(event.target.checked)}
          className="mt-1 h-4 w-4 shrink-0 accent-[var(--accent)]"
        />
        <span>
          Я принимаю <Link href="/terms" target="_blank">условия использования сервиса</Link>
        </span>
      </label>
      <button
        type="submit"
        disabled={!accepted}
        className="btn-primary disabled:cursor-not-allowed disabled:opacity-50 [@media(scripting:none)]:peer-has-checked:hidden"
      >
        Получить ссылку для входа
      </button>
      <noscript className="hidden peer-has-checked:block">
        <button type="submit" className="btn-primary w-full">Получить ссылку для входа</button>
      </noscript>
    </>
  );
}
