import Link from "@/components/ui/Link";

const groups = {
  problems: { label: "Catalogue sections", tabs: [{ label: "Published problems", href: "/problems" }, { label: "Proposals", href: "/proposals" }] },
  activity: { label: "Activity sections", tabs: [{ label: "Research feed", href: "/activity" }, { label: "Contributors", href: "/leaderboard" }] },
} as const;

export default function SectionTabs({ group, current }: { group: keyof typeof groups; current: string }) {
  const { label, tabs } = groups[group];
  return <nav className="section-tabs" aria-label={label}>{tabs.map(tab =>
    <Link key={tab.href} href={tab.href} aria-current={current === tab.href ? "page" : undefined}>{tab.label}</Link>
  )}</nav>;
}
