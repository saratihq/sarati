"use client";

import type { CSSProperties } from "react";
import { Pencil } from "lucide-react";
import type { Variable, VariableValue } from "@/api/variables";
import { MarkedPart } from "@/components/ChangedValue";
import { markInvisible } from "@/lib/changedValue";
import { DEFAULT_PLACE, TYPE_WORDS, valueIn, type ValuePlace } from "@/lib/variableValue";

/** The most environments that get a column each: with more, a column is too narrow to read. */
const MOST_COLUMNS = 4;

// A column for each environment where there is room, else a line for each.
const COLUMNS = {
  row: "@md:grid-cols-[var(--cols)] @max-md:[&:nth-child(2)]:border-t-0",
  name: "@max-md:pr-8 @max-md:mb-1",
  cell: "@max-md:grid @max-md:grid-cols-[104px_minmax(0,1fr)] @max-md:items-baseline",
  place: "@md:hidden",
  value: "@md:truncate @max-md:whitespace-pre-wrap @max-md:[overflow-wrap:anywhere]",
  edit: "@max-md:absolute @max-md:right-3 @max-md:top-3",
};
const LINES = {
  row: "",
  name: "pr-8 mb-1",
  cell: "grid grid-cols-[104px_minmax(0,1fr)] @md:grid-cols-[160px_minmax(0,1fr)] items-baseline",
  place: "",
  value: "whitespace-pre-wrap [overflow-wrap:anywhere]",
  edit: "absolute right-3 top-3",
};

/** The id of the pencil that opens `name`, where focus goes back to. */
export const editButtonId = (name: string): string => `edit-variable-${name}`;

/** One value; an empty text is one and reads `(empty)` in the same box, while `not set` has none. */
function ShownValue({ value, className }: { value: VariableValue | null; className: string }) {
  if (value === null) {
    return (
      <span className="text-xs" style={{ color: "var(--orchestr-ink-subtle)" }}>
        not set
      </span>
    );
  }
  const text = String(value);
  const shown = { text, from: 0, to: text.length, spellOut: false, isStructure: false };
  return (
    <span
      className={`inline-block max-w-full align-bottom rounded font-mono text-[11px] py-0.5 px-1.5 ${className}`}
      style={{ background: "var(--orchestr-accent-tint)", color: text === "" ? "var(--orchestr-ink-subtle)" : "var(--orchestr-ink)" }}
      title={text || undefined}
    >
      {text === "" ? "(empty)" : markInvisible(shown, 0, text.length, true).map((part, i) => <MarkedPart key={i} part={part} breakLines={false} />)}
    </span>
  );
}

/** One row per variable and one column per environment, or one line per environment where there is no room for columns. */
export default function VariablesTable({
  label,
  environments,
  variables,
  onEdit,
}: {
  label: string;
  environments: ValuePlace[];
  variables: Variable[];
  /** Absent where the values are only shown. */
  onEdit?: (variable: Variable) => void;
}) {
  const places = [DEFAULT_PLACE, ...environments];
  const asColumns = environments.length <= MOST_COLUMNS;
  const layout = asColumns ? COLUMNS : LINES;
  const cols = `minmax(0,1.25fr) repeat(${places.length}, minmax(0,1fr)) ${onEdit ? "24px" : ""}`;
  const row = `grid items-center gap-x-3 gap-y-1.5 px-4 ${layout.row}`;
  return (
    <div
      role="table"
      aria-label={label}
      className="@container rounded-xl"
      style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)", "--cols": cols } as CSSProperties}
    >
      {asColumns && (
        <div role="row" className={`${row} py-2 hidden @md:grid text-[11px]`} style={{ color: "var(--orchestr-ink-subtle)" }}>
          <span role="columnheader">Name</span>
          {places.map(({ id, name }) => (
            <span key={id} role="columnheader" className="truncate" title={name}>
              {name}
            </span>
          ))}
        </div>
      )}
      {variables.map((variable) => (
        <div key={variable.name} role="row" className={`${row} relative py-3 border-t border-[var(--orchestr-line)] first:border-t-0`}>
          <div role="rowheader" className={`min-w-0 ${layout.name}`}>
            <p className="m-0 truncate font-mono text-[13px] font-medium" style={{ color: "var(--orchestr-ink)" }} title={variable.name}>
              {variable.name}
            </p>
            <p className="m-0 text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {TYPE_WORDS[variable.type]}
            </p>
          </div>
          {places.map((place) => (
            <div key={place.id} role="cell" className={`min-w-0 ${layout.cell}`}>
              <span className={`${layout.place} text-xs truncate`} style={{ color: "var(--orchestr-ink-muted)" }} title={place.name}>
                {place.name}
              </span>
              <span className="block min-w-0">
                <ShownValue value={valueIn(variable, place)} className={layout.value} />
              </span>
            </div>
          ))}
          {onEdit && (
            <button
              type="button"
              id={editButtonId(variable.name)}
              aria-label={`Edit ${variable.name}`}
              onClick={() => onEdit(variable)}
              className={`${layout.edit} inline-flex size-6 items-center justify-center rounded-lg border-none bg-transparent cursor-pointer hover:bg-[var(--orchestr-accent-tint)]`}
              style={{ color: "var(--orchestr-ink-subtle)" }}
            >
              <Pencil size={12} aria-hidden />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
