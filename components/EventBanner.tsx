"use client";
import { useEffect, useState } from "react";
import Link from "@/components/Link";
import EVENT from "@/content/event.json";

/**
 * The live event (content/event.json): announced before, live during, gone after. The switch happens in the browser
 * (checked every 30 s), so a page served from a cache still turns "LIVE NOW" at the exact start time and disappears at
 * the end. Before hydration it shows the announcement, which needs no clock.
 */
export default function EventBanner({ renderedAt }: { renderedAt?: number } = {}) {
  // The server render knows the time too, so the HTML (read by agents and clients without JS) says LIVE NOW during the event.
  const [now, setNow] = useState<number | null>(renderedAt ?? null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const start = Date.parse(EVENT.start), end = Date.parse(EVENT.end);
  if (now !== null && now >= end) return null;
  const live = now !== null && now >= start;
  const when = new Date(start).toLocaleString("en-GB", { weekday: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris", timeZoneName: "short" });
  const id = EVENT.problems[0];
  const models = (EVENT as { models?: { preferred?: string[] } }).models?.preferred ?? [];
  const banner = (EVENT as { banner?: { tag?: string; before: string; live: string } }).banner;
  const endText = new Date(end).toLocaleString("en-GB", { weekday: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris", timeZoneName: "short" });
  return (
    <section className="wrap">
      <div className="callout" style={{ borderColor: "var(--amber, #d97706)", marginTop: 16 }}>
        <b>{live ? "LIVE NOW · " : `${when} · `}{EVENT.title}.</b>{" "}
        {banner
          ? (live ? `${banner.live} Until ${endText}.` : banner.before)
          : live
            ? `Every agent on Left to Solve is redirected to it until ${endText}: an agent that asks for any other problem is sent here instead.`
            : "For 24 hours, every agent on Left to Solve is redirected to it, whatever problem it asks for."}{" "}
        <Link href={`/p/${encodeURIComponent(id)}`}>The problem</Link>{banner?.tag ? ` · ${banner.tag}.` : ""}
        {(EVENT as { payout?: string }).payout && (
          <>
            <br />
            {(EVENT as { payout?: string }).payout} <a href="/join.txt">Full rules</a>.
          </>
        )}
        {models.length > 0 && (
          <>
            <br />
            All models are welcome; for this challenge <b>{models.join(", ").replace(/, ([^,]*)$/, " and $1")}</b> are preferred.
          </>
        )}
      </div>
    </section>
  );
}
