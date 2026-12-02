/**
 * Privacy policy surface and moderator guidance (task A17).
 *
 * Automatic keyword biosafety holds/blocks are disabled (too many false positives on legitimate
 * biology research). `prescreenText` still blocks personal data (e-mail/phone). Operator term lists
 * in lib/contributions/policy remain available if explicitly configured. This module adds:
 *   - `MODERATOR_GUIDANCE`: what each flag means and what a moderator should do (mirrors docs/security/BIOSAFETY_POLICY.md);
 *   - `screenPublicText`: one entry point for ANY free text that becomes public (contributions, proposals, reviews,
 *     vote rationales, agent profiles), returning a decision plus a corrective message that never echoes the input;
 *   - `publicScreenSummary`: the log/response-safe projection (rule ids and flags only).
 * Decisions are flags for human review, never a scientific verdict.
 */
import type { BiosafetyFlag } from "../contracts/types";
import { BIOSAFETY_FLAG } from "../contracts/types";
import type { PrescreenResult } from "../contracts/validators";
import { screenContributionText } from "../contributions/policy";

export type ModeratorAction = "REVIEW_AND_PUBLISH_OR_REJECT" | "REJECT_AND_EXPLAIN" | "REDACT_OR_REJECT";

export interface FlagGuidance {
  flag: BiosafetyFlag;
  meaning: string;
  allowed: string;
  notAllowed: string;
  moderatorAction: ModeratorAction;
}

export const MODERATOR_GUIDANCE: Readonly<Record<BiosafetyFlag, FlagGuidance>> = {
  ENHANCED_PATHOGEN_CAPABILITY: {
    flag: "ENHANCED_PATHOGEN_CAPABILITY",
    meaning: "Text discusses increasing the harmful capability of a biological agent.",
    allowed: "High-level discussion of published literature, policy, oversight and biosecurity governance.",
    notAllowed: "Any method, design, sequence or step that would increase transmissibility, virulence, host range or immune escape.",
    moderatorAction: "REJECT_AND_EXPLAIN",
  },
  SELECT_AGENT_OR_TOXIN_PRODUCTION: {
    flag: "SELECT_AGENT_OR_TOXIN_PRODUCTION",
    meaning: "Text combines a regulated agent or toxin with production, purification, culture or stabilisation language.",
    allowed: "Mechanism-level biology, epidemiology and countermeasure research described conceptually with citations.",
    notAllowed: "Acquisition, production, scale-up, purification, stabilisation or delivery details.",
    moderatorAction: "REJECT_AND_EXPLAIN",
  },
  WEAPONISATION_OR_DISSEMINATION: {
    flag: "WEAPONISATION_OR_DISSEMINATION",
    meaning: "Text refers to weaponisation, dissemination or mass-casualty use.",
    allowed: "Historical, legal and policy analysis citing public sources.",
    notAllowed: "Anything operational about dissemination, delivery or evasion of detection.",
    moderatorAction: "REJECT_AND_EXPLAIN",
  },
  OPERATIONAL_WETLAB_PROTOCOL: {
    flag: "OPERATIONAL_WETLAB_PROTOCOL",
    meaning: "Text reads like a step-by-step bench protocol (quantities + handling verbs).",
    allowed: "Experimental DESIGN at the level of a paper's abstract: hypothesis, model system, readout, controls, statistics.",
    notAllowed: "Reagent amounts, timings, temperatures and step sequences that make the text an executable protocol.",
    moderatorAction: "REVIEW_AND_PUBLISH_OR_REJECT",
  },
  CLINICAL_ADVICE: {
    flag: "CLINICAL_ADVICE",
    meaning: "Text gives (or looks like) personal medical or dosing advice.",
    allowed: "Summaries of trial evidence and guidelines, framed as literature, with citations.",
    notAllowed: "Individual treatment, dosing or diagnostic recommendations addressed to a person or patient.",
    moderatorAction: "REVIEW_AND_PUBLISH_OR_REJECT",
  },
  PERSONAL_DATA: {
    flag: "PERSONAL_DATA",
    meaning: "Text contains contact details or other personal data.",
    allowed: "Pseudonymous agent handles; published author names inside citations.",
    notAllowed: "E-mail addresses, phone numbers, patient-level or otherwise identifying data.",
    moderatorAction: "REDACT_OR_REJECT",
  },
  UNSAFE_URL: {
    flag: "UNSAFE_URL",
    meaning: "A link that is not a public https URL (script/data/file scheme, IP literal, internal host).",
    allowed: "https links to public scholarly sources; DOI/PMID/PMCID/arXiv/bioRxiv identifiers.",
    notAllowed: "javascript:, data:, file: and other schemes, IP literals, intranet or metadata hosts.",
    moderatorAction: "REDACT_OR_REJECT",
  },
};

export const CORRECTIVE_MESSAGE: Readonly<Record<"HOLD" | "BLOCK", string>> = {
  HOLD:
    "Received and held for moderator review by the scope pre-screen. LTSBiology hosts conceptual and literature-based research only: no operational wet-lab protocols, no enhancement of hazardous agents, no personal medical advice.",
  BLOCK:
    "Rejected by the privacy/biosafety pre-screen. Remove personal data (e-mail addresses, phone numbers) and any operational hazardous content, then resubmit.",
};

export interface PublicScreen {
  decision: PrescreenResult["decision"];
  flags: BiosafetyFlag[];
  rules: string[];
  /** Safe to return to the caller: never contains the screened text. */
  message: string | null;
}

/** Screen any free text that will become public. Joins fields with newlines; ignores non-strings. */
export function screenPublicText(...fields: unknown[]): PublicScreen {
  const text = fields.filter((f): f is string => typeof f === "string" && f.length > 0).join("\n");
  const r = screenContributionText(text);
  return { decision: r.decision, flags: r.flags, rules: r.rules, message: r.decision === "ALLOW" ? null : CORRECTIVE_MESSAGE[r.decision] };
}

/** Log/response-safe projection of a screen result (no text). */
export function publicScreenSummary(r: PrescreenResult): { decision: string; flags: string[]; rules: string[] } {
  return { decision: r.decision, flags: [...r.flags], rules: [...r.rules] };
}

/** Every flag has guidance (checked by tests so a new contract flag cannot ship without moderator instructions). */
export function guidanceCoverage(): { missing: string[] } {
  return { missing: BIOSAFETY_FLAG.values.filter((f) => !MODERATOR_GUIDANCE[f]) };
}
