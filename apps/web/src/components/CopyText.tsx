import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";

export function CopyText({ text, label }: { text: string; label: string }) {
  const [feedback, setFeedback] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (feedback === "idle") return;
    const timeout = window.setTimeout(() => setFeedback("idle"), 1800);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("copied");
    } catch {
      setFeedback("failed");
    }
  };

  return (
    <span className="inline-flex shrink-0 items-center">
      <button type="button" className="cw-icon-button size-7" onClick={copy} aria-label={label} title={label}>
        {feedback === "copied" ? <Check size={14} /> : <Copy size={14} />}
      </button>
      <span role="status" className={feedback === "failed" ? "text-xs text-rose-300" : "sr-only"}>
        {feedback === "copied" ? "Copied" : feedback === "failed" ? "Copy failed" : ""}
      </span>
    </span>
  );
}
