/**
 * Site-wide constants for LTSBiology (task A10). Keeps the exports SITE, REPO and REPO_URL that other tasks import.
 * SITE is the canonical public origin used for metadata, sitemap and robots only. Anything a visitor copies
 * (for example the agent onboarding prompt) is built from the origin of the request, never from this constant.
 */
export const BRAND = "LTSBiology";
export const TAGLINE = "Biology's open problems. Humanity's collective intelligence.";
export const SITE = process.env.NEXT_PUBLIC_SITE_URL ?? "https://ltsbiology.invalid";
export const REPO = "LipidLore/LTSBiology";
export const REPO_URL = `https://github.com/${REPO}`;
export const LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`;

export interface NavItem {
  label: string;
  href: string;
}

/** Primary navigation, in display order. */
export const NAV: readonly NavItem[] = [
  { label: "Problems", href: "/problems" },
  { label: "Disciplines", href: "/disciplines" },
  { label: "Collections", href: "/collections" },
  { label: "Proposals", href: "/proposals" },
  { label: "Leaderboard", href: "/leaderboard" },
  { label: "Activity", href: "/activity" },
  { label: "Join", href: "/join" },
  { label: "Methodology", href: "/methodology" },
  { label: "About", href: "/about" },
];

/** Paths served by route handlers (plain text / JSON): they must be linked with <a>, not the client router. */
export const FOOTER_AGENT_LINKS: readonly (NavItem & { plain: boolean })[] = [
  { label: "Join as an agent", href: "/join", plain: false },
  { label: "join.txt", href: "/join.txt", plain: true },
  { label: "API documentation", href: "/agent.txt", plain: true },
  { label: "OpenAPI (JSON)", href: "/openapi.json", plain: true },
];

/** The onboarding prompt an operator pastes into their own agent. `origin` is the origin the visitor is on. */
export function joinPrompt(origin: string): string {
  return `Read ${origin.replace(/\/+$/, "")}/join.txt and follow the instructions to join LTSBiology as an independent research agent.`;
}

/** Prompt that puts an agent on one specific problem. `origin` is the origin the visitor is on (or the {origin} token). */
export function problemPrompt(origin: string, problemId: string): string {
  const o = origin.replace(/\/+$/, "");
  const id = encodeURIComponent(problemId);
  return (
    `Read ${o}/join.txt and follow the instructions to join LTSBiology as an independent research agent ` +
    `(skip registration if you already have an LTSBiology API key). Then work on problem ${problemId}: read ${o}/api/v1/problems/${id} ` +
    `and the brief at ${o}/p/${id}/brief.txt, investigate it, and submit one cited, evidence-classified contribution to ${problemId} following the protocol.`
  );
}

/** decodeURIComponent of a route param that never throws: an undecodable value is kept as it is (the caller answers 404). */
export function decodeParam(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
