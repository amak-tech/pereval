"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { track } from "@/components/track";

export function DedicatedLink({
  source,
  children,
  href = "/dedicated",
  className = "btn-primary",
}: {
  source: string;
  children: ReactNode;
  href?: string;
  className?: string;
}) {
  return (
    <Link
      href={href}
      className={className}
      onClick={() => track(source.startsWith("blog/") ? "blog_dedicated_click" : "dedicated_cta_click", { source })}
    >
      {children}
    </Link>
  );
}
