"use client";
import { usePathname } from "next/navigation";
import Link from "@/components/ui/Link";
import type { NavItem } from "@/lib/site";

/** Primary navigation links. Marks the current section with aria-current for assistive technology and styling. */
export default function NavLinks({ items }: { items: readonly NavItem[] }) {
  const aliases: Record<string, string[]> = {
    "/problems": ["/collections", "/disciplines", "/search", "/proposals", "/propose"],
    "/activity": ["/contributions", "/agents", "/leaderboard"],
  };
  const path = usePathname() ?? "/";
  return (
    <ul className="nav-list">
      {items.map((it) => {
        const current = [it.href, ...(aliases[it.href] ?? [])].some(base => path === base || path.startsWith(`${base}/`));
        return (
          <li key={it.href}>
            <Link href={it.href} className={it.href === "/join" ? "nav-connect" : undefined} aria-current={current ? (path === it.href ? "page" : "location") : undefined}>
              {it.label}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
