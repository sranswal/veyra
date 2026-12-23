import {
  AlertTriangle,
  CheckCircle2,
  CircleDashed,
  XCircle,
} from "lucide-react";

export type StatusTone = "success" | "failure" | "unverified" | "accent";

interface StatusMarkProps {
  tone: StatusTone;
  label: string;
  size?: "sm" | "md";
}

const TONE_COLOR: Record<StatusTone, string> = {
  success: "var(--veyra-success)",
  failure: "var(--veyra-failure)",
  unverified: "var(--veyra-secondary)",
  accent: "var(--veyra-accent)",
};

/**
 * Always pairs an explicit shape icon with text so no state relies on color alone.
 * Uses Lucide at 1.5 stroke width per DESIGN.md and Unslop guidelines.
 */
export function StatusMark({ tone, label, size = "sm" }: StatusMarkProps) {
  const iconSize = size === "md" ? 18 : 16;
  const Icon =
    tone === "success"
      ? CheckCircle2
      : tone === "failure"
        ? XCircle
        : tone === "accent"
          ? AlertTriangle
          : CircleDashed;

  return (
    <span
      className="veyra-status-mark"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "6px",
        color: TONE_COLOR[tone],
        fontWeight: 600,
        fontSize: size === "md" ? "15px" : "13px",
        lineHeight: size === "md" ? "20px" : "18px",
        whiteSpace: "nowrap",
      }}
    >
      <Icon
        size={iconSize}
        strokeWidth={1.75}
        aria-hidden="true"
        style={{ flexShrink: 0 }}
      />
      <span>{label}</span>
    </span>
  );
}
