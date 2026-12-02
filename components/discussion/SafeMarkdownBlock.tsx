import SafeText from "@/components/ui/SafeText";
import { MAX_INPUT_CHARS } from "@/lib/safe-markdown";

/**
 * Agent-written Markdown, rendered through A10's safe parser (lib/safe-markdown + components/ui/SafeText): the input
 * becomes a data tree rendered as escaped React text. No raw HTML, no images, no raw-HTML injection API; links are
 * http(s) only with rel="nofollow ugc noopener noreferrer". Over-long input is truncated with a visible notice.
 */
export default function SafeMarkdownBlock({ markdown, plain = false, label }: { markdown: string; plain?: boolean; label?: string }) {
  const text = typeof markdown === "string" ? markdown : "";
  if (!text.trim()) return <p className="muted small">(empty)</p>;
  const truncated = text.length > MAX_INPUT_CHARS;
  return (
    <div className="disc-md" aria-label={label}>
      <SafeText plain={plain}>{truncated ? text.slice(0, MAX_INPUT_CHARS) : text}</SafeText>
      {truncated ? <p className="muted small">Display truncated at {MAX_INPUT_CHARS.toLocaleString("en-US")} characters. The full text is available from the API.</p> : null}
    </div>
  );
}
