"use client";

import Link from "next/link";
import type { Variable } from "@/api/variables";
import { VARIABLES_PAGE } from "@/lib/settingsRoutes";
import { defaultInWords, variableRef, VARS_ROOT } from "@/lib/variableRefs";
import { FieldNote } from "./StepField";

// The most the list of a field shows at once: its search goes through all of them.
const MOST_ROWS = 60;
const MOST_IN_CODE = 20;

function ToVariables({ children }: { children: string }) {
  return (
    <Link href={VARIABLES_PAGE} target="_blank" className="underline underline-offset-2" style={{ color: "inherit" }}>
      {children}
    </Link>
  );
}

/** The workspace's variables in the list of a field, each with the value a run from the editor is given. */
export function VariableRows({ variables, onPick }: { variables: Variable[]; onPick: (reference: string) => void }) {
  return (
    <>
      <div className="px-3 pt-1.5 pb-0.5 flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium" style={{ color: "var(--orchestr-ink)" }}>
          Variables
        </span>
        <span className="text-[10px] shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          value in Default
        </span>
      </div>
      {variables.slice(0, MOST_ROWS).map((variable) => (
        <button
          key={variable.name}
          type="button"
          role="menuitem"
          data-menu-item
          data-label={variable.name}
          onClick={() => onPick(variableRef(variable.name))}
          className="w-full text-left pl-5 pr-3 py-1 flex items-baseline justify-between gap-2 cursor-pointer hover:bg-[color:var(--orchestr-accent-tint)]"
          style={{ color: "var(--orchestr-ink)" }}
        >
          <span className="text-[11px] font-mono truncate" title={variable.name}>
            {variable.name}
          </span>
          <span className="text-[10px] font-mono shrink-0 truncate max-w-[130px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {defaultInWords(variable)}
          </span>
        </button>
      ))}
      {variables.length > MOST_ROWS && (
        <p className="px-3 pb-1.5 pt-0.5 m-0 text-[10px]" style={{ color: "var(--orchestr-ink-muted)" }}>
          {MOST_ROWS} of {variables.length} shown, type to narrow.
        </p>
      )}
    </>
  );
}

/** Under a field: the variables it names that a run from the editor is given no value for. */
export function NoValueNotes({ names, variables }: { names: string[]; variables: Variable[] }) {
  return names.map((name) => {
    const exists = variables.some((variable) => variable.name === name);
    return (
      <FieldNote
        key={name}
        className="text-[10px] m-0 px-0.5 leading-snug [overflow-wrap:anywhere]"
        style={{ color: "var(--orchestr-warning)" }}
        data-testid="no-variable-value"
      >
        {exists ? `"${name}" has no value in Default.` : `There is no variable "${name}".`}{" "}
        <ToVariables>{exists ? "Set it in Variables" : "Open Variables"}</ToVariables>
      </FieldNote>
    );
  });
}

/** What a Code step can read of the variables. Each copies as the code writes it, without braces. */
export function CodeVariables({ variables, copied, onCopy }: { variables: Variable[]; copied: string | null; onCopy: (token: string) => void }) {
  const more = variables.length - MOST_IN_CODE;
  return (
    <div className="min-w-0">
      <span className="flex items-baseline gap-1.5">
        <span className="text-[10.5px] font-mono" style={{ color: "var(--orchestr-ink)" }}>
          {VARS_ROOT}
        </span>
        <span className="text-[9px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {copied?.startsWith(`${VARS_ROOT}.`) ? "copied" : "Variables"}
        </span>
      </span>
      <div className="pl-2 flex flex-wrap gap-x-2">
        {variables.slice(0, MOST_IN_CODE).map((variable) => {
          const token = `${VARS_ROOT}.${variable.name}`;
          return (
            <button
              key={token}
              type="button"
              onClick={() => onCopy(token)}
              title={`Copy ${token} — in Default: ${defaultInWords(variable)}`}
              className="bg-transparent border-none p-0 cursor-pointer text-[9.5px] font-mono"
              style={{ color: copied === token ? "var(--orchestr-ink)" : "var(--orchestr-ink-subtle)" }}
            >
              .{variable.name}
            </button>
          );
        })}
      </div>
      {more > 0 && (
        <p className="pl-2 text-[9px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          And {more} more in <ToVariables>Variables</ToVariables>.
        </p>
      )}
    </div>
  );
}
