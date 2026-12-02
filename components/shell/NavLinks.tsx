"use client";
import { usePathname } from "next/navigation";
import Link from "@/components/ui/Link";
import type { NavItem } from "@/lib/site";

/** Primary navigation links. Marks the current section with aria-current for assistive technology and styling. */
export default function NavLinks({ items }: { items: readonly NavItem[] }) {
  const path = usePathname() ?? "/";
  return (
    <ul className="nav-list">
      {items.map((it) => {
        const current = path === it.href || path.startsWith(`${it.href}/`);
        return (
          <li key={it.href}>
            <Link href={it.href} aria-current={current ? "page" : undefined}>
              {it.label}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
