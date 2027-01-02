import { useState } from "react";
import { markInvisible, showChange, visibleRange, type TextPart, type ValueKind } from "@/lib/changedValue";

const SIDES = {
  before: { sign: "−", color: "var(--orchestr-danger)", background: "var(--orchestr-danger-tint)" },
  after: { sign: "+", color: "var(--orchestr-success)", background: "var(--orchestr-success-tint)" },
} as const;

const QUIET = { color: "var(--orchestr-ink-subtle)" } as const;

/** A run of a value's text as it is, or the mark that stands for a character that would not show. */
export function MarkedPart({ part, breakLines }: { part: TextPart; breakLines: boolean }) {
  if (typeof part === "string") return part;
  return (
    <>
      <span role="img" aria-label={part.name} title={part.name} className="opacity-75">
        {part.mark}
      </span>
      {breakLines && part.name === "line break" && "\n"}
    </>
  );
}

/** One side of the change from `before` to `after`: what differs stands out, and what would not show has a mark. */
export default function ChangedValue({
  before,
  after,
  side,
  kind = "field",
  block = false,
}: {
  before: unknown;
  after: unknown;
  side: keyof typeof SIDES;
  kind?: ValueKind;
  /** On a line of its own, behind a minus or plus sign. */
  block?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const atFirst = showChange(before, after, false, kind)[side];
  const visible = visibleRange(atFirst);
  const isLong = visible.end - visible.start < atFirst.text.length;
  const shown = expanded ? showChange(before, after, true, kind)[side] : atFirst;
  const { text, from, to } = shown;
  const { start, end } = expanded ? { start: 0, end: text.length } : visible;
  const { sign, color, background } = SIDES[side];

  const parts = (a: number, b: number, isChange: boolean) =>
    markInvisible(shown, Math.max(a, start), Math.max(Math.min(b, end), a, start), isChange).map((part, i) => (
      <MarkedPart key={i} part={part} breakLines={expanded} />
    ));
  const change = parts(from, to, true);
  const hasMore = !expanded && before != null && after != null && to > end;
  const isPartly = change.length > 0 && (from > 0 || to < text.length);

  return (
    <span
      className={`rounded font-mono whitespace-pre-wrap [overflow-wrap:anywhere] ${
        block ? "block text-[11px] leading-relaxed px-2 py-1" : "inline-block max-w-full text-[10px] py-0.5 px-1.5"
      } ${expanded ? "align-top" : ""}`}
      style={{ background, color }}
    >
      {block && (
        <span className="mr-1.5" style={QUIET}>
          {sign}
        </span>
      )}
      <span style={{ textDecoration: side === "before" && !block ? "line-through" : undefined }}>
        {start > 0 && "…"}
        {parts(0, from, false)}
        {isPartly ? (
          <strong className="font-bold" style={{ boxShadow: "inset 0 -1.5px currentColor" }}>
            {change}
          </strong>
        ) : (
          change
        )}
        {parts(to, text.length, false)}
        {end < text.length && "…"}
      </span>
      {hasMore && (
        <span className="ml-1.5" style={QUIET}>
          more changes further on
        </span>
      )}
      {isLong && (
        <button type="button" className="ml-1.5 underline" style={QUIET} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "show less" : "show full"}
        </button>
      )}
    </span>
  );
}
