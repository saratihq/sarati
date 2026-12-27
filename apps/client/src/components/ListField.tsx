"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import * as api from "@/api/client";
import type { DropdownOption } from "@/api/client";
import { FieldNote, FieldSelect } from "./StepField";

export const FIELD_CLASS = "w-full h-8 px-2 rounded-lg text-[12px] outline-none";
export const FIELD_STYLE = {
  background: "var(--orchestr-field)",
  border: "1px solid var(--orchestr-line)",
  color: "var(--orchestr-ink)",
} as const;
export const OPTION_STYLE = { background: "var(--orchestr-surface-card)" } as const;

/**
 * Enum control (single or multi) that preserves each option's original value type; a current value
 * outside the list is kept as an extra option so an AI-authored value is never silently dropped.
 */
export function SelectField({
  options,
  value,
  multiple,
  placeholder,
  onChange,
}: {
  options: DropdownOption[];
  value: unknown;
  multiple: boolean;
  placeholder?: string;
  onChange: (value: unknown) => void;
}) {
  const norm = options.map((o, i) => ({ key: String(i), label: o.label, value: o.value, sval: String(o.value) }));

  if (multiple) {
    const selected = Array.isArray(value) ? value.map((v) => String(v)) : [];
    return (
      <FieldSelect
        multiple
        value={selected}
        onChange={(e) => {
          const picked = Array.from(e.target.selectedOptions).map((opt) => {
            const hit = norm.find((n) => n.sval === opt.value);
            return hit ? hit.value : opt.value;
          });
          onChange(picked);
        }}
        className="w-full px-2 py-1.5 rounded-lg text-[12px] outline-none"
        style={FIELD_STYLE}
      >
        {norm.map((n) => (
          <option key={n.key} value={n.sval} style={OPTION_STYLE}>
            {n.label}
          </option>
        ))}
      </FieldSelect>
    );
  }

  const sval = value === null || value === undefined ? "" : String(value);
  const known = norm.some((n) => n.sval === sval);
  return (
    <FieldSelect
      value={sval}
      onChange={(e) => {
        const hit = norm.find((n) => n.sval === e.target.value);
        onChange(hit ? hit.value : e.target.value);
      }}
      className={FIELD_CLASS}
      style={FIELD_STYLE}
    >
      {sval === "" && <option value="">{placeholder ?? "Select…"}</option>}
      {sval !== "" && !known && <option value={sval}>{sval}</option>}
      {norm.map((n) => (
        <option key={n.key} value={n.sval} style={OPTION_STYLE}>
          {n.label}
        </option>
      ))}
    </FieldSelect>
  );
}

type ListAnswer =
  | { state: "ready"; options: DropdownOption[]; placeholder?: string }
  /** The app gave a list with nothing in it. */
  | { state: "empty" }
  /** `reason` is the service's, where it says why it gives none. */
  | { state: "failed"; reason: string | null };

/** What a step's field offers to pick from. */
export type ListOptions = (ListAnswer | { state: "loading" }) & {
  /** An answer is on its way; until then the last one stands. */
  asking: boolean;
  /** Ask again; a list that is there stays when that fails. */
  reload: () => void;
};

function answerOf(res: api.NodeTypeOptions): ListAnswer {
  if (res.disabled || !Array.isArray(res.options)) return { state: "failed", reason: (res.disabled && res.placeholder) || null };
  return res.options.length > 0 ? { state: "ready", options: res.options, placeholder: res.placeholder } : { state: "empty" };
}

/** Loads what a step's field offers the account it runs as, again whenever that account changes. */
export function useListOptions(nodeType: string, prop: string, connectionId: string | undefined): ListOptions {
  const [answer, setAnswer] = useState<{ of: string; is: ListAnswer } | null>(null);
  const [asking, setAsking] = useState(true);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    // Deliberately no synchronous reset: an answer that was overtaken is dropped instead.
    let overtaken = false;
    const of = JSON.stringify([nodeType, prop, connectionId]);
    api
      .loadNodeTypeOptions(nodeType, { prop, ...(connectionId ? { connection_id: connectionId } : {}) })
      .then(answerOf, (): ListAnswer => ({ state: "failed", reason: null }))
      .then((is) => {
        if (overtaken) return;
        setAnswer((before) => (is.state === "failed" && before?.is.state === "ready" && before.of === of ? before : { of, is }));
        setAsking(false);
      });
    return () => {
      overtaken = true;
    };
  }, [nodeType, prop, connectionId, turn]);
  const reload = useCallback(() => {
    setAsking(true);
    setTurn((n) => n + 1);
  }, []);
  return { ...(answer?.is ?? { state: "loading" }), asking, reload };
}

/**
 * Dropdown whose options load from `POST /node-types/:type/options`, refetching when the step's
 * connection changes. Any failure degrades to the plain text field so authoring is never blocked,
 * under the reason a disabled result gives.
 */
export function DynamicOptionsField({
  nodeType,
  prop,
  value,
  connectionId,
  multiple,
  onChange,
  fallback,
  connectionHint,
}: {
  nodeType: string;
  prop: string;
  value: unknown;
  connectionId: string | undefined;
  multiple: boolean;
  onChange: (value: unknown) => void;
  fallback: ReactNode;
  /** Hint for the no-connection degrade only; worded by the caller, since each surface differs. */
  connectionHint?: string;
}) {
  const list = useListOptions(nodeType, prop, connectionId);
  if (list.state !== "ready") {
    const hint = connectionHint ?? (connectionId && list.state === "failed" ? list.reason : null);
    return (
      <>
        {fallback}
        {hint && (
          <FieldNote
            className="text-[10px] m-0 mt-1 leading-snug"
            style={{ color: "var(--orchestr-ink-subtle)" }}
            data-testid={`dynamic-options-hint-${prop}`}
          >
            {hint}
          </FieldNote>
        )}
      </>
    );
  }
  return (
    <SelectField
      options={list.options}
      value={value}
      multiple={multiple}
      placeholder={list.placeholder}
      onChange={onChange}
    />
  );
}
