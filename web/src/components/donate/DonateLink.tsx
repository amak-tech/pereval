"use client";

import { ExternalLink, Heart } from "lucide-react";
import { track } from "@/components/track";

/** Кнопка перехода на страницу доната Lava.top с отправкой события аналитики. */
export function DonateLink({ href, source, label = "Задонатить на серверы Free" }: { href: string; source: string; label?: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() => track("donate_external_click", { source })}
      className="btn-primary text-[16px]"
    >
      <Heart className="h-4 w-4" aria-hidden />
      <span>{label}</span>
      <ExternalLink className="h-4 w-4 opacity-80" aria-hidden />
    </a>
  );
}
