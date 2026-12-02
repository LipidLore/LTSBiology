import { DISCLOSURE } from "@/lib/labels";

/** Slim, always-visible scientific disclosure (not dismissable: it must be true on every page). */
export default function DisclosureBanner() {
  return (
    <div className="banner" role="note" aria-label="Scientific disclosure">
      <div className="wrap">{DISCLOSURE}</div>
    </div>
  );
}
