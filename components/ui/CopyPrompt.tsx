"use client";
import { useEffect, useRef, useState } from "react";

/**
 * Copyable prompt box. `template` contains the token {origin}, replaced by the origin of the page the visitor is on:
 * first the server-side origin passed in `initialOrigin`, then (after hydration) window.location.origin, so the text
 * is always correct for the host actually being used (custom domain, workers.dev, preview) and never hard-coded.
 * Variants: "block" (prompt above a button), "bar" (command-bar row with a primary button) and "compact" (sidebar card).
 */
export default function CopyPrompt({
  template,
  initialOrigin,
  label = "Copy prompt",
  variant = "block",
  ariaLabel = "Agent onboarding prompt",
  buttonOnly = false,
}: {
  template: string;
  initialOrigin: string;
  label?: string;
  variant?: "block" | "bar" | "compact";
  ariaLabel?: string;
  buttonOnly?: boolean;
}) {
  const [origin, setOrigin] = useState(initialOrigin);
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setOrigin(window.location.origin);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  const text = template.replaceAll("{origin}", origin);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 2500);
  }
  const buttonText = state === "copied" ? "Copied" : state === "failed" ? "Copy failed: select the text manually" : label;
  return (
    <div className={`prompt prompt-${variant}${buttonOnly ? " prompt-button-only" : ""}`}>
      {variant === "bar" && !buttonOnly ? <span className="prompt-glyph" aria-hidden="true">&gt;_</span> : null}
      {!buttonOnly || state === "failed" ? <pre tabIndex={0} aria-label={ariaLabel}>
        <code>{text}</code>
      </pre> : null}
      <button type="button" className={variant === "block" ? "btn" : "btn primary"} onClick={copy}>
        {buttonText}
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {state === "copied" ? "Prompt copied to clipboard" : ""}
      </span>
    </div>
  );
}
