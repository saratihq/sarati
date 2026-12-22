import type { NodeTypeSupport } from "@/api/client";

/** The badge of a catalog app/action that takes more than a click to use; the ready tiers render nothing. */
export default function SupportBadge({ support }: { support?: NodeTypeSupport }) {
  if (support?.tier !== "limited" && support?.tier !== "needs_setup") return null;
  const limited = support.tier === "limited";
  return (
    <span
      className="text-[9px] py-[1px] px-1.5 rounded font-medium shrink-0"
      title={support.reason}
      style={
        limited
          ? { background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }
          : { background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }
      }
    >
      {limited ? "Limited" : "Needs setup"}
    </span>
  );
}
