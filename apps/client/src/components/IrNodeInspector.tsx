"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import Link from "next/link";
import { AlertTriangle, Braces, Check, Clock, Copy, MessageCircle, Pin, Play, Plus, Search, Send, ShieldCheck, Sparkles, Trash2, Webhook, Workflow, Wrench, X, Zap } from "lucide-react";
import * as api from "@/api/client";
import type { AccountIdentity, AgentStep, Connection, DropdownOption, NodeParamSchema, NodeTypeEntry, StepCallableWorkflow, TriggerCatalogEntry } from "@/api/client";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";
import { useStepSamples } from "@/store/useStepSamples";
import { useStepVariables } from "@/store/useStepVariables";
import type { Variable } from "@/api/variables";
import { catalogEntryFor } from "./NodeCatalogPanel";
import NodeIcon from "./NodeIcon";
import SupportBadge from "./SupportBadge";
import { defaultParamsFromSchema, failureSettingsOf, getNodeTypeLabel, isNativeOrTriggerType, opDropsRight, opLabel, LIST_FIELD_KINDS } from "@/lib/constants";
import { triggerKindLabel } from "@/lib/triggerKind";
import { listEnvironments, type EnvironmentSlot } from "@/api/environments";
import { accountFields, accountRefToken, accountRefValue, isAccountRef, isEmailRecipientField } from "@/lib/accountRef";
import { accountLabel, activeConnections, appDisplayName, connectionInSlot, connectionLabel, connectionName, describeAccount, matchingConnections } from "@/lib/connections";
import { leaveFocusAround } from "@/lib/focusReturn";
import { fieldName } from "@/lib/format";
import { FieldInput, FieldNote, FieldSelect, FieldTextarea, FieldWords, StepField } from "./StepField";
import { CodeVariables, NoValueNotes, VariableRows } from "./StepVariables";
import { WarningsOfStep } from "./StepWarnings";
import { irCanvasKey } from "@/lib/irCompare";
import { getIrEdges, getIrNodes, stepsBefore, type IrNode } from "@/lib/irGraph";
import { REAL_RUN_CONSEQUENCE, REAL_RUN_STEP_NOTE } from "@/lib/realRun";
import { clocksChange, cronOf, dayName, dayTimeOf, WEEK } from "@/lib/schedule";
import { stepCallability } from "@/lib/stepCallability";
import { MAX_STEP_NAME, stepNameProblem } from "@/lib/stepName";
import { lookUp, REFERENCE } from "@/lib/referenceGrammar";
import { canStartARun, holdsData, personIn } from "@/lib/runStart";
import { canTestAlone, dataForTest, whereToGet } from "@/lib/testData";
import { toast } from "@/lib/toast";
import { useActiveConnections } from "@/lib/useConnections";
import { givenByDefault, variablesNamedIn, VARS_ROOT } from "@/lib/variableRefs";
import { refusalFor, useStepAccount } from "@/store/useStepAccounts";
import { withoutAddresses, withoutLinks } from "@/lib/withoutAddresses";
import { isEmpty as isFieldEmpty } from "@/lib/workflow-validation";
import ConnectAppButton from "./ConnectAppButton";
import { DOCS_URL } from "./HeaderLinks";
import { Button } from "./ui/button";
import { useTypeahead } from "./ui/menu";
import { SaratiLoader } from "./SaratiLogo";
import { RetryRegion } from "./ui/retry-region";

const IF_OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "truthy", "falsy"];

// Owned by LoopEditor, so the generic field form never renders them raw.
const LOOP_PARAM_KEYS = new Set(["mode", "items", "item_var", "condition", "max_iterations"]);

// Owned by AgentEditor; these are the SERVICE compiler's keys (compile-ir-dag
// buildAgentNode) — snake_case with `model` an object, and `memory` deliberately not a v1 param.
const AGENT_PARAM_KEYS = new Set(["system_prompt", "model", "max_steps", "input", "connectionId"]);

// Must stay in step with the `<provider>.generate_text` LLM nodes' models; `providerId` is the
// service compiler's provider enum value carried on the committed `model` object.
const AGENT_MODEL_GROUPS: ReadonlyArray<{ provider: string; providerId: string; models: string[] }> = [
  { provider: "Claude", providerId: "claude", models: ["claude-opus-4-8", "claude-sonnet-5", "claude-haiku-4-5-20251001"] },
  { provider: "OpenAI", providerId: "openai", models: ["gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini"] },
  { provider: "Gemini", providerId: "gemini", models: ["gemini-2.0-flash", "gemini-1.5-pro", "gemini-1.5-flash"] },
  { provider: "Mistral", providerId: "mistral", models: ["mistral-large-latest", "mistral-small-latest", "open-mistral-nemo"] },
];
const DEFAULT_AGENT_MODEL = "claude-opus-4-8";
const DEFAULT_AGENT_PROVIDER = "claude";
const DEFAULT_AGENT_MAX_STEPS = 25;
// Must mirror the service compiler's MAX_AGENT_MAX_STEPS: over it is a deploy-time compile error.
const AGENT_MAX_STEPS_CEILING = 100;

// Display-only tolerant read of the `model` param; the committed shape must be `{ provider, model }`
// or compile-ir-dag throws.
function agentModelParam(value: unknown): { provider?: string; model?: string } | undefined {
  if (typeof value === "string") return { model: value };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as { provider?: string; model?: string };
  }
  return undefined;
}

const FIELD_CLASS = "w-full h-8 px-2 rounded-lg text-[12px] outline-none";
const FIELD_STYLE = {
  background: "var(--orchestr-field)",
  border: "1px solid var(--orchestr-line)",
  color: "var(--orchestr-ink)",
} as const;
const OPTION_STYLE = { background: "var(--orchestr-surface-card)" } as const;

// `ssr:false` is required: CodeMirror's modules touch the DOM at load, which breaks Next's prerender.
const CodeMirrorEditor = dynamic(() => import("./CodeMirrorEditor"), {
  ssr: false,
  loading: () => (
    <div
      className="w-full rounded-lg text-[11px] px-2 py-1.5 flex items-center"
      style={{
        minHeight: 140,
        background: "var(--orchestr-field)",
        border: "1px solid var(--orchestr-line)",
        color: "var(--orchestr-ink-subtle)",
      }}
    >
      Loading editor…
    </div>
  ),
});

// The select's value for a stored language the service does not run; disabled, so it is never written.
const UNSUPPORTED_LANGUAGE = "__unsupported__";

// Stable identity so the samples selector doesn't churn renders when out of scope.
const EMPTY_SAMPLES: Record<string, unknown> = {};
// Last run-samples fetch per workflow — the inspector remounts per node click.
const runSamplesFetchedAt = new Map<string, number>();

// Catalog kinds carrying an enum; static ones inline their options, dynamic ones load live.
const MULTI_KINDS = new Set(["MULTI_SELECT_DROPDOWN", "STATIC_MULTI_SELECT_DROPDOWN"]);
// Multi-line prop kinds, in both catalog dialects: the SDK's LONG_TEXT and the control nodes' longText.
const LONG_TEXT_KINDS = new Set(["LONG_TEXT", "LONGTEXT"]);
/** The control a param renders as. */
type FieldKind = "select" | "dropdown" | "checkbox" | "number" | "json" | "longText" | "text";
/** Kinds typed as text that are not text, so an emptied one is not set. */
const TYPED_AS_TEXT_KINDS = new Set(["DATE_TIME", "FILE"]);

type IrNodeShape = {
  id: string;
  name?: string;
  node_type?: string;
  parameters?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

// Claude accepts 0–1 where the others accept 0–2, so a value the provider would 400 on is caught here.
function temperatureMaxFor(providerSlug: string | undefined): number {
  return providerSlug === "claude" || providerSlug === "anthropic" ? 1 : 2;
}

/** Whether a field's description says more than its label does. */
function saysMore(spec: NodeParamSchema | undefined, key: string): boolean {
  const plain = (text: string) => text.trim().replace(/\.$/, "").toLowerCase();
  return Boolean(spec?.description) && plain(spec!.description!) !== plain(fieldName(key, spec));
}

/** Bounds for a NUMBER param: the catalog's own min/max/step first, else a per-field default. */
function numericBounds(
  key: string,
  spec: NodeParamSchema | undefined,
  providerSlug: string | undefined,
): { min?: number; max?: number; step?: number } {
  const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
  const min = num(spec?.min);
  const max = num(spec?.max);
  const step = num(spec?.step);
  if (min !== undefined || max !== undefined || step !== undefined) return { min, max, step };
  if (key.toLowerCase() === "temperature") {
    return { min: 0, max: temperatureMaxFor(providerSlug), step: 0.1 };
  }
  return {};
}

/** Normalise catalog options (`[{label,value}]` or bare scalars) to `{label,value}`. */
function toOptions(raw: readonly unknown[]): DropdownOption[] {
  const out: DropdownOption[] = [];
  for (const o of raw) {
    if (o !== null && typeof o === "object" && "value" in (o as Record<string, unknown>)) {
      const r = o as { label?: unknown; value: unknown };
      const label = typeof r.label === "string" && r.label ? r.label : String(r.value ?? "");
      out.push({ label, value: r.value });
    } else if (o !== null && o !== undefined) {
      out.push({ label: String(o), value: o });
    }
  }
  return out;
}

/**
 * Enum control (single or multi) that preserves each option's original value type; a current value
 * outside the list is kept as an extra option so an AI-authored value is never silently dropped.
 */
function SelectField({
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

/** The value `text` holds, `undefined` for a blank one; null while it is not JSON. */
function readJson(text: string): { value: unknown } | null {
  if (text.trim() === "") return { value: undefined };
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
}

/** The object or list a text spells out, references inside it included, or null. */
function jsonIn(text: string): object | null {
  const value = readJson(text)?.value;
  return typeof value === "object" ? value : null;
}

/** A JSON text taken apart: the names in it, and what stands without quotes. */
function partsOfJson(text: string) {
  const names: string[] = [];
  const bare = text.replace(/"(?:[^"\\]|\\.)*"(\s*:)?/g, (quoted, colon) => (colon && names.push(quoted), ""));
  return { names: names.join(), bare };
}

/** What to do about the first reference that keeps `text` from being JSON, for want of quotes around it or a `\` before those inside; null where more than that is wrong. */
function howToQuote(text: string): { advice: string; addsQuotes: boolean } | null {
  const found: { advice: string; addsQuotes: boolean }[] = [];
  let inQuotes = false;
  const mended = text.replace(/\{\{[^}]+\}\}|\\.|"/g, (part) => {
    if (part === '"') inQuotes = !inQuotes;
    if (!part.startsWith("{{")) return part;
    const inside = readJson(`"${part}"`) ? part : JSON.stringify(part).slice(1, -1);
    const instead = inQuotes ? inside : `"${inside}"`;
    if (instead !== part) found.push({ advice: inside === part ? `Put quotes around ${part}` : `Write ${part} as ${instead}`, addsQuotes: !inQuotes });
    return instead;
  });
  // A number can't be a name, so a reference that stands for one is no matter of quotes.
  return (jsonIn(text.replace(REFERENCE, "0")) && jsonIn(mended) && found[0]) || null;
}

/** The first whole number in `bare` that has other digits once it is read as a number. */
function numberThatChanges(bare: string): string | undefined {
  const digits = (n: string) => n.replace(/\.|e.*$/g, "").replace(/0+$/, "");
  return bare.match(/-?\d[\d.eE+-]*/g)?.find((n) => /^-?\d{16,}$/.test(n) && digits(n) !== digits(String(Number(n))));
}

// A text that starts like an object or a list, and not with a reference.
const STARTS_LIKE_JSON = /^\s*(\[|\{\s*[^{\s])/;

/** Why a Loop can't go through what its Items hold, while they are neither a written list nor exactly one reference; null when it can, or they are empty. */
function noListIn(items: string): string | null {
  const text = items.trim();
  const [first] = text.match(REFERENCE) ?? [];
  if (text === "" || first === text || Array.isArray(jsonIn(text))) return null;
  // Quotes would make it a list of one: the list itself.
  if (first && text.replace(first, "").replace(/\s/g, "") === "[]") {
    return `Not a list yet, so a run fails here. Remove the brackets to go through ${first}.`;
  }
  const quote = text.startsWith("[") ? howToQuote(text) : null;
  return quote
    ? `${quote.advice}, or this isn't a list and a run fails here.`
    : 'Not a list yet, so a run fails here. Write one as ["ana", "ben"], or pick one with the { } button.';
}

/** Under a JSON field that shows `text`: what the step gets where that isn't what it looks like, and the way out. */
function JsonTextHint({ value, text, onUse, prop }: { value: unknown; text: string; onUse: (json: object) => void; prop: string }) {
  const asText = typeof value === "string";
  if (asText && !STARTS_LIKE_JSON.test(value)) return null;
  const json = asText ? jsonIn(value) : null;
  const quote = asText && !json ? howToQuote(value) : null;
  const { names, bare } = partsOfJson(asText ? value : text);
  const [inName] = names.match(REFERENCE) ?? [];
  const long = asText && !json ? undefined : numberThatChanges(bare);
  const says = [
    asText &&
      (quote
        ? `${quote.advice}, or the step gets all of this as text, not as JSON.${quote.addsQuotes ? " In quotes, a number stays a number." : ""}`
        : json
          ? "The step gets this as text, not as JSON."
          : "Not valid JSON yet, so the step gets this as text."),
    long && `Put quotes around ${long}, or its last digits change.`,
    !asText && inName && `A reference in a name isn't filled in: ${inName} is sent as it stands.`,
  ].filter(Boolean);
  if (says.length === 0) return null;
  return (
    <FieldNote
      className="text-[10px] m-0 mt-1 leading-snug"
      style={{ color: "var(--orchestr-warning)" }}
      data-testid={`json-text-hint-${prop}`}
    >
      {says.join(" ")}
      {json && (
        <>
          {" "}
          <button
            type="button"
            onClick={(e) => {
              // The button goes with the hint; its field stays.
              e.currentTarget.closest("p")?.parentElement?.querySelector<HTMLElement>("textarea, input")?.focus();
              onUse(json);
            }}
            className="bg-transparent border-none p-0 cursor-pointer underline text-[10px]"
            style={{ color: "inherit" }}
          >
            Use it as JSON
          </button>
        </>
      )}
    </FieldNote>
  );
}

/**
 * JSON editor for ARRAY / OBJECT params: commits the PARSED value the moment it parses, so a
 * half-typed string never lands in the IR, and `undefined` once emptied. A wrong shape only warns — the server still decides.
 * Draft state is self-contained, so remount via a `key` including the node id.
 */
function JsonParamField({
  value,
  kind,
  items,
  onChange,
  prop,
  background = "var(--orchestr-field)",
  restBorder = "var(--orchestr-line)",
}: {
  value: unknown;
  kind: string;
  items?: { type?: string; enum?: unknown[] };
  onChange: (value: unknown) => void;
  prop: string;
  background?: string;
  restBorder?: string;
}) {
  // Shape is enforced only for an explicitly declared ARRAY/OBJECT, so a structured value under an
  // untyped param is never mis-flagged.
  const wantsArray = kind === "ARRAY";
  const wantsObject = kind === "OBJECT";
  const unset = value === null || value === undefined;
  const stored = unset ? "" : typeof value === "string" ? value : JSON.stringify(value, null, 2);
  // Shown only while the stored value is the one it was typed over: Undo, or anything else that changes that, shows its own.
  const [typing, setTyping] = useState<{ text: string; over: unknown } | null>(null);
  const draft = typing && irCanvasKey(typing.over) === irCanvasKey(value) ? typing.text : null;
  const text = draft ?? stored;

  const itemType = typeof items?.type === "string" ? items.type.toLowerCase() : undefined;
  const arrayExample = itemType === "number" || itemType === "integer" ? "[1, 2]" : '["a", "b"]';
  const hint = wantsArray
    ? `Enter a JSON array, e.g. ${arrayExample}`
    : wantsObject
      ? 'Enter a JSON object, e.g. {"key": "value"}'
      : "Enter valid JSON.";

  // A non-empty value must parse and, when the type is declared, match its shape.
  const read = readJson(text);
  const parsed = read?.value;
  const wrongShape =
    parsed !== undefined &&
    ((wantsArray && !Array.isArray(parsed)) ||
      (wantsObject && (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))));
  const halfTyped = draft !== null && read === null;
  // What an expression will give is known only in a run.
  const isExpression = typeof value === "string" && value.includes("{{");
  const malformed = halfTyped || (!isExpression && (read === null || wrongShape));

  return (
    <>
      <FieldTextarea
        value={text}
        rows={4}
        placeholder={hint}
        onChange={(e) => {
          const next = e.target.value;
          const typed = readJson(next);
          const over = !typed ? value : typed.value === "" ? undefined : typed.value;
          setTyping({ text: next, over });
          if (typed) onChange(over);
        }}
        className="w-full px-2 py-1.5 rounded-lg text-[11px] font-mono outline-none"
        style={{
          background,
          border: `1px solid ${malformed ? "var(--orchestr-warning)" : restBorder}`,
          color: "var(--orchestr-ink)",
        }}
        data-testid={`json-param-${prop}`}
      />
      {malformed && (
        <FieldNote
          className="text-[10px] m-0 mt-1 leading-snug"
          style={{ color: "var(--orchestr-warning)" }}
          data-testid={`json-param-hint-${prop}`}
        >
          {halfTyped
            ? `Not valid JSON yet. ${unset ? "Nothing is set." : "The last valid value is still in use."}`
            : hint}
        </FieldNote>
      )}
      {!malformed && <JsonTextHint value={value} text={text} onUse={onChange} prop={prop} />}
    </>
  );
}

/**
 * Dropdown whose options load from `POST /node-types/:type/options`, refetching when the step's
 * connection changes. Any failure degrades to the plain text field so authoring is never blocked,
 * under the reason a disabled result gives.
 */
function DynamicOptionsField({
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
  const [ready, setReady] = useState<{ options: DropdownOption[]; placeholder?: string } | null>(null);
  const [disabledReason, setDisabledReason] = useState<string | null>(null);
  useEffect(() => {
    // Deliberately no synchronous reset: the `cancelled` guard drops stale responses instead.
    let cancelled = false;
    api
      .loadNodeTypeOptions(nodeType, { prop, ...(connectionId ? { connection_id: connectionId } : {}) })
      .then((res) => {
        if (cancelled) return;
        if (!res.disabled && Array.isArray(res.options) && res.options.length > 0) {
          setReady({ options: res.options, placeholder: res.placeholder });
          setDisabledReason(null);
        } else {
          setReady(null); // disabled/empty → keep the text fallback
          setDisabledReason(res.disabled && res.placeholder ? res.placeholder : null);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setReady(null); // 404 / transient → text fallback
        setDisabledReason(null);
      });
    return () => {
      cancelled = true;
    };
  }, [nodeType, prop, connectionId]);

  if (!ready) {
    const hint = connectionHint ?? (connectionId ? disabledReason : null);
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
      options={ready.options}
      value={value}
      multiple={multiple}
      placeholder={ready.placeholder}
      onChange={onChange}
    />
  );
}

/** A pickable field discovered in a step's live sample — the keys that lead to it, and what it holds. */
interface SampleField {
  keys: string[];
  value: unknown;
}

/** An earlier step whose output the current node may reference. */
interface UpstreamStep {
  /** The token key the runtime resolves against: the node id, or `trigger`. */
  refKey: string;
  /** The step's node id — shown so the reference `{{id}}` stays legible. */
  id: string;
  /** Human label for the menu. */
  name: string;
  isTrigger: boolean;
  /** The trigger's kind; absent on a step. */
  triggerKind?: TriggerKind;
  /** Whether it has a "Test this step"; absent on a trigger. */
  testable?: boolean;
  /** Its live output; absent until the step has been tested. */
  sample?: unknown;
}

/** A compact one-line preview of a sample value for the picker menu. */
function previewValue(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "string") return v.length > 32 ? `"${v.slice(0, 31)}…"` : `"${v}"`;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[ ${v.length} item${v.length === 1 ? "" : "s"} ]`;
  if (typeof v === "object") {
    const n = Object.keys(v as Record<string, unknown>).length;
    return `{ ${n} field${n === 1 ? "" : "s"} }`;
  }
  return String(v);
}

/** The fields of a sample at every depth, each before those inside it, up to `limit`; a list is one field, whatever it holds. */
function sampleFields(sample: unknown, limit = Infinity): SampleField[] {
  const found: SampleField[] = [];
  const left: SampleField[] = [{ keys: [], value: sample }];
  for (let field = left.pop(); field && found.length < limit; field = left.pop()) {
    const { keys, value } = field;
    if (keys.length > 0) found.push(field);
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    for (const [key, inner] of Object.entries(value).slice(0, limit).reverse()) left.push({ keys: [...keys, key], value: inner });
  }
  return found;
}

/** The way through `keys` as code: `.name`, or `["first name"]` for a key that isn't a plain name. */
function codePath(keys: string[]): string {
  return keys.map((key) => (/^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`)).join("");
}

// Must mirror the service's `isTriggerNode`: triggers compile away and land in scope as `trigger`,
// so a reference to one is `{{trigger.path}}`, never `{{<nodeId>.path}}`.
function isTriggerNodeType(nodeType?: string): boolean {
  if (!nodeType) return false;
  return (
    nodeType === "orchestr:webhook" ||
    nodeType === "orchestr:schedule" ||
    nodeType === "orchestr:chat" ||
    /trigger$/i.test(nodeType)
  );
}

// `attempts` counts every try, the first included; an agent's are counted for each call to the model.
function retryHint(isAgent: boolean, attempts: number): string {
  const then = "then the “On failure” policy applies.";
  if (isAgent) {
    const asks =
      attempts > 1
        ? `Asks the model again: up to ${attempts} tries in all for each call, ${then}`
        : "Runs once — set attempts above 1 to ask the model again when a call to it fails.";
    return `${asks} A wrong key or an unknown model fails at once, and tools the agent already used don't run again.`;
  }
  return attempts > 1
    ? `Up to ${attempts} tries in all, ${then}`
    : "Runs once — set attempts above 1 to retry on failure.";
}

/** Node-aware trigger check: an app trigger's type doesn't end in "trigger", so the marker decides. */
function nodeIsTrigger(node: { node_type?: string; metadata?: Record<string, unknown> }): boolean {
  return isTriggerNodeType(node.node_type) || node.metadata?.trigger === true;
}

// Routers never write `scope[<id>]` at run time, so offering one would mint a token the reference
// resolver can never satisfy.
function producesScopeOutput(node: IrNodeShape): boolean {
  return node.node_type !== "orchestr:if" && node.node_type !== "orchestr:switch";
}

/**
 * The transitive ancestors of `nodeId` in document order — the only steps guaranteed in scope when
 * it runs. A trigger surfaces under the `trigger` key; otherwise `refKey` IS the node id, because
 * the runtime resolves `{{stepId.path}}` against `scope[stepId]`.
 */
function upstreamStepsFor(doc: Record<string, unknown>, nodeId: string): UpstreamStep[] {
  const nodes = (Array.isArray(doc.nodes) ? doc.nodes : []) as IrNodeShape[];
  const ancestors = stepsBefore(doc, nodeId);
  const out: UpstreamStep[] = [];
  for (const n of nodes) {
    if (!n.id || !ancestors.has(n.id)) continue;
    if (!producesScopeOutput(n)) continue;
    const isTrigger = nodeIsTrigger(n);
    out.push({
      refKey: isTrigger ? "trigger" : n.id,
      id: n.id,
      name: n.name && n.name.trim() ? n.name : n.id,
      isTrigger,
      ...(isTrigger ? { triggerKind: kindOf(n.node_type) } : { testable: canTestAlone(n) }),
    });
  }
  return out;
}

/** What a field's `{{ref}}` tokens resolve to: the interpolated text, the un-sampled step keys, or the variables without a value here. */
type RefPreview = { kind: "resolved"; text: string; ofDefault: boolean } | { kind: "missing"; steps: string[] } | { kind: "noValue"; names: string[] };

const PREVIEW_MAX = 80;

/**
 * Client-side twin of the runtime's string interpolation, for the field preview. Returns null when
 * there is nothing to preview: no refs, or a reserved `{{$…}}` ref the runtime owns — an account
 * reference previews as the step's own account when this editor knows it, and a variable as its value in
 * Default. In a text that is `spelledOut` JSON, a reference is what its escapes stand for.
 */
function resolveRefsPreview(
  value: string,
  samples: Record<string, unknown>,
  { account, spelledOut, variables }: { account: AccountIdentity | null; spelledOut: boolean; variables: Variable[] | null },
): RefPreview | null {
  if (value.search(REFERENCE) === -1) return null;
  let reserved = false;
  let ofDefault = false;
  const missing = new Set<string>();
  const noValue = new Set<string>();
  const byDefault = givenByDefault(variables ?? []);
  const known = variables ? { ...samples, [VARS_ROOT]: byDefault } : samples;
  const out = value.replace(REFERENCE, (_m, written: string) => {
    const ref = spelledOut ? String(readJson(`"${written}"`)?.value ?? written) : written;
    if (isAccountRef(ref)) {
      const own = accountRefValue(ref, account);
      if (own === null) reserved = true;
      return own ?? "";
    }
    // A run needs a value for each variable that is named, also for one behind a `??` it never comes to.
    for (const name of variables ? variablesNamedIn(ref) : []) {
      if (name === null) reserved = true;
      else if (!Object.hasOwn(byDefault, name)) noValue.add(name);
    }
    const { names, value: cur } = lookUp(ref, known);
    ofDefault ||= names.includes(VARS_ROOT);
    // The rest of the `$`-space (e.g. {{$auth.token}}) is the runtime's — don't preview it
    if (names.some((name) => !name || (name.startsWith("$") && !Object.hasOwn(known, name)))) reserved = true;
    for (const name of names) if (!Object.hasOwn(known, name)) missing.add(name);
    if (cur === null || cur === undefined) return ""; // field absent in the sample → empty, not "no sample"
    if (typeof cur === "string") return cur;
    if (typeof cur === "number" || typeof cur === "boolean") return String(cur);
    return JSON.stringify(cur) ?? "";
  });
  if (reserved) return null;
  if (noValue.size > 0) return { kind: "noValue", names: [...noValue] };
  if (missing.size > 0) return { kind: "missing", steps: [...missing] };
  const oneLine = out.replace(/\s+/g, " ").trim();
  const text = oneLine.length > PREVIEW_MAX ? `${oneLine.slice(0, PREVIEW_MAX - 1)}…` : oneLine;
  return { kind: "resolved", text, ofDefault };
}

/** A quiet "no sample yet" nudge naming the un-sampled step(s) a field references. */
function missingSampleHint(steps: string[], upstream: UpstreamStep[]): string {
  const nameFor = (refKey: string): string =>
    refKey === "trigger" ? "the trigger" : `"${upstream.find((u) => u.refKey === refKey)?.name ?? refKey}"`;
  return steps.length === 1
    ? `no sample yet — test ${nameFor(steps[0]!)}`
    : "no sample yet — test those steps";
}

const INVALID_SAMPLE_JSON = 'That isn\'t valid JSON — an event looks like {"email": "sara@acme.com", "plan": "pro"}.';

/** The trigger's sample: a pasted event, or for a webhook one caught at an ephemeral URL; nothing is registered and nothing runs. */
function TriggerCatch({
  onSample,
  pasteOnly,
}: {
  onSample: (payload: unknown) => void;
  /** Paste-as-sample only, kept as pasted: a caught or shaped sample is a webhook run's trigger, which no other kind's run sees. */
  pasteOnly?: boolean;
}) {
  const [state, setState] = useState<
    | { phase: "idle" }
    | { phase: "waiting"; catchId: string; url: string }
    | { phase: "error"; message: string }
  >({ phase: "idle" });
  const [copied, setCopied] = useState<null | "url" | "curl">(null);
  // The no-sender path: pasted JSON becomes the sample without a catch.
  const [pasteOpen, setPasteOpen] = useState(Boolean(pasteOnly));
  const [pasteText, setPasteText] = useState("");
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  // A poll applies only a delivery newer than the last it applied, so a Clear or a paste stays until a new event.
  const applied = useRef({ catchId: "", deliveries: 0 });
  const pasteAsIs = () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(pasteText);
    } catch {
      setPasteError(INVALID_SAMPLE_JSON);
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      setPasteError('That\'s valid JSON, but this trigger\'s events are objects — like {"email": "sara@acme.com", "plan": "pro"}.');
      return;
    }
    setPasteError(null);
    onSample(parsed);
  };
  const usePasted = () => {
    if (pasteOnly) {
      pasteAsIs();
      return;
    }
    setPasting(true);
    setPasteError(null);
    const listening = state.phase === "waiting" ? state.catchId : null;
    void api
      .shapeWebhookSample(pasteText)
      .then(async (res) => {
        // An event caught before the paste but not yet polled must not replace it.
        const caught = listening ? await api.getCatch(listening).catch(() => null) : null;
        if (listening && caught) applied.current = { catchId: listening, deliveries: caught.deliveries };
        onSample(res.payload);
      })
      .catch((e: unknown) =>
        setPasteError(
          e instanceof api.ApiError && e.status === 400
            ? INVALID_SAMPLE_JSON
            : e instanceof Error
              ? e.message
              : "Couldn't read that sample.",
        ),
      )
      .finally(() => setPasting(false));
  };
  const pasteBlock = pasteOpen ? (
    <div className="flex flex-col gap-1 mt-1">
      <textarea
        value={pasteText}
        onChange={(e) => setPasteText(e.target.value)}
        placeholder='{"email": "sara@acme.com", "plan": "pro"}'
        rows={3}
        aria-label="Sample event JSON"
        className="w-full text-[10px] font-mono px-1.5 py-1 rounded outline-none resize-none"
        style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink)" }}
      />
      {pasteError && (
        <p role="alert" className="text-[10px] m-0" style={{ color: "var(--orchestr-danger)" }}>
          {pasteError}
        </p>
      )}
      <button
        type="button"
        onClick={usePasted}
        disabled={!pasteText.trim() || pasting}
        aria-busy={pasting}
        className="self-start text-[10px] px-1.5 py-1 rounded cursor-pointer disabled:opacity-40"
        style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink)" }}
        data-testid="trigger-paste-use"
      >
        {pasting ? "Reading…" : "Use as sample"}
      </button>
    </div>
  ) : (
    <button
      type="button"
      onClick={() => setPasteOpen(true)}
      className="self-start text-[10px] px-0 py-0 bg-transparent border-none underline cursor-pointer"
      style={{ color: "var(--orchestr-ink-subtle)" }}
      data-testid="trigger-paste-open"
    >
      No sender handy? Paste a sample event
    </button>
  );

  useEffect(() => {
    if (state.phase !== "waiting") return;
    const { catchId } = state;
    const timer = setInterval(() => {
      api
        .getCatch(catchId)
        .then((res) => {
          const seen = applied.current.catchId === catchId ? applied.current.deliveries : 0;
          if (res.deliveries <= seen) return;
          applied.current = { catchId, deliveries: res.deliveries };
          onSample(res.payload);
        })
        .catch(() => setState({ phase: "error", message: "The catch expired — mint a new one." }));
    }, 2000);
    return () => clearInterval(timer);
  }, [state, onSample]);

  if (pasteOnly) {
    return <div className="px-3 pb-1.5 pt-0.5 flex flex-col gap-1">{pasteBlock}</div>;
  }

  if (state.phase === "idle" || state.phase === "error") {
    return (
      <div className="px-3 pb-1.5 pt-0.5 flex flex-col gap-1">
        {state.phase === "error" && (
          <p className="text-[10px] m-0 mb-1" style={{ color: "var(--orchestr-danger)" }}>
            {state.message}
          </p>
        )}
        <button
          type="button"
          onClick={() => {
            void api
              .createCatch()
              .then((h) =>
                setState({ phase: "waiting", catchId: h.catch_id, url: api.absoluteApiUrl(h.path) }),
              )
              .catch((e) =>
                setState({ phase: "error", message: e instanceof Error ? e.message : "Couldn't start a catch." }),
              );
          }}
          className="self-start text-[11px] px-2 py-1 rounded-lg cursor-pointer"
          style={{
            background: "var(--orchestr-field)",
            border: "1px solid var(--orchestr-line)",
            color: "var(--orchestr-ink)",
          }}
          data-testid="trigger-catch-start"
        >
          Send a test event — I&apos;ll catch it
        </button>
        {pasteBlock}
      </div>
    );
  }
  const copy = (kind: "url" | "curl", text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(kind);
      setTimeout(() => setCopied(null), 2000);
    });
  };
  const curlCommand = `curl -X POST ${state.url} -H 'Content-Type: application/json' -d '{"email": "sara@acme.com", "plan": "pro"}'`;
  return (
    <div className="px-3 pb-1.5 pt-0.5 flex flex-col gap-1" data-testid="trigger-catch-waiting">
      <div className="flex items-center gap-1">
        <code
          className="flex-1 min-w-0 truncate text-[10px] px-1.5 py-1 rounded"
          style={{ background: "var(--orchestr-field)", color: "var(--orchestr-ink-muted)" }}
          title={state.url}
        >
          {state.url}
        </code>
        <button
          type="button"
          onClick={() => copy("url", state.url)}
          className="shrink-0 text-[10px] px-1.5 py-1 rounded cursor-pointer"
          style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink-subtle)" }}
        >
          {copied === "url" ? "Copied" : "Copy"}
        </button>
        <button
          type="button"
          onClick={() => copy("curl", curlCommand)}
          title={curlCommand}
          className="shrink-0 text-[10px] px-1.5 py-1 rounded cursor-pointer"
          style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink-subtle)" }}
        >
          {copied === "curl" ? "Copied" : "Copy curl"}
        </button>
      </div>
      {/* A pulsing dot, not a loader: this is a LISTENING state (owner read the
          spinner as "stuck") — nothing is loading until an event arrives. */}
      <p className="text-[10px] m-0 inline-flex items-center gap-1.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
        <span
          className="inline-block w-1.5 h-1.5 rounded-full animate-pulse shrink-0"
          style={{ background: "var(--orchestr-success)" }}
        />
        Listening — the event is whatever will start this workflow for real: submit your form, fire your
        app&apos;s webhook at this address, or run the curl. Its fields appear here.
      </p>
      {pasteBlock}
    </div>
  );
}

const PICKER = { width: 300, height: 300, gap: 4, margin: 8 };

/** Where the picker of a button at `at` opens: below it, or above where that has more room, and never past the window's edge. */
function pickerPlace(at: DOMRect): CSSProperties {
  const below = window.innerHeight - at.bottom - PICKER.gap - PICKER.margin;
  const above = at.top - PICKER.gap - PICKER.margin;
  const up = below < PICKER.height && above > below;
  return {
    left: Math.max(PICKER.margin, Math.min(at.right, window.innerWidth - PICKER.margin) - PICKER.width),
    width: PICKER.width,
    maxHeight: Math.min(PICKER.height, up ? above : below),
    ...(up ? { bottom: window.innerHeight - at.top + PICKER.gap } : { top: at.bottom + PICKER.gap }),
  };
}

// About as many rows as its height shows; past them, a box above them narrows the list.
const ROWS_IN_SIGHT = 10;

/** `text` with `query` anywhere in it, in either case. */
const holds = (text: string, query: string) => text.toLowerCase().includes(query.trim().toLowerCase());

// The rows a step gets at most: the search goes through all of them.
const ROWS_A_STEP = 60;

/** Says that a search of the fields in `steps` found nothing, and where it couldn't look. */
function NoMatchingFields({ steps }: { steps: { step: UpstreamStep; all: SampleField[] }[] }) {
  const notSearched = [
    steps.some(({ all }) => all.some(({ value }) => Array.isArray(value) && value.length > 0)) && "what's inside a list",
    steps.some(({ step }) => step.sample === undefined) && "steps not tested yet",
  ].filter(Boolean);
  return (
    <p role="status" className="text-[12px] m-0 px-3 py-3" style={{ color: "var(--orchestr-ink-muted)" }}>
      No matching fields.{notSearched.length > 0 && ` Not searched: ${notSearched.join(", ")}.`}
    </p>
  );
}

/** What the list of a field holds, as its button and the list itself are called. */
function whatToInsert({ steps, variables }: { steps: boolean; variables: boolean }): string {
  const held = [steps && "data from an earlier step", variables && "a variable"].filter(Boolean);
  return `Insert ${held.join(" or ") || "your account's details"}`;
}

/** The open list of a {@link ReferenceTextInput}: the account the step runs as, then every earlier step's output and the fields in it, then the variables. */
function ReferencePicker({
  ref,
  place,
  me,
  upstream,
  variables,
  onPick,
  onTriggerSample,
}: {
  ref: Ref<HTMLDivElement>;
  place: CSSProperties;
  me: ReturnType<typeof accountFields>;
  upstream: UpstreamStep[];
  variables: Variable[];
  /** Takes a reference, and whether the caret goes inside its braces. */
  onPick: (reference: string, caretInside: boolean) => void;
  onTriggerSample: (payload: unknown) => void;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const typeahead = useTypeahead();
  const [query, setQuery] = useState("");
  const steps = useMemo(
    () =>
      upstream.map((step) => ({
        step,
        label: step.isTrigger ? "Trigger payload" : step.name,
        // `{{step.}}` is the whole output, so a key without a name can't be written here.
        all: sampleFields(step.sample)
          .filter(({ keys }) => !keys.includes(""))
          .map((field) => ({ ...field, name: field.keys.join(".") })),
      })),
    [upstream],
  );
  const isSearchable = steps.reduce((rows, { all }) => rows + 1 + all.length, me.length + variables.length) > ROWS_IN_SIGHT;
  const shownMe = me.filter((f) => holds(f.label, query));
  const shownVariables = variables.filter(({ name }) => holds(name, query));
  // A field is found by its name, a step's whole output by the step's.
  const shown = useMemo(
    () =>
      steps
        .map(({ step, label, all }) => ({
          step,
          label,
          hasFields: all.length > 0,
          hasOutput: holds(label, query),
          fields: all.filter(({ name }) => holds(`.${name}`, query)),
        }))
        .filter(({ fields, hasOutput }) => hasOutput || fields.length > 0),
    [steps, query],
  );

  // A row's keys and the search box's: those typed into the box for a trigger's payload are its own.
  const onPickerKey = (e: ReactKeyboardEvent<HTMLElement>) => {
    const search = searchRef.current;
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const at = rows.indexOf(e.target as HTMLElement);
    const inSearch = e.target === search;
    if (at < 0 && !inSearch) return;
    const moves: Record<string, HTMLElement | null | undefined> = inSearch
      ? { ArrowDown: rows[0], Enter: rows[0] }
      : { ArrowDown: rows[at + 1], ArrowUp: rows[at - 1] ?? search, Home: rows[0], End: rows.at(-1) };
    const isPlain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.nativeEvent.isComposing;
    if (e.key in moves) {
      if (!isPlain || e.shiftKey) return;
      e.preventDefault();
      moves[e.key]?.focus();
    } else if (!search) {
      typeahead.onKeyDownCapture(e);
    } else if (isPlain && e.key.length === 1 && e.key !== " ") {
      search.focus();
    }
  };

  return (
    <div
      ref={ref}
      onKeyDownCapture={onPickerKey}
      className="fixed z-50 rounded-xl flex flex-col overflow-hidden"
      style={{
        ...place,
        // As high as it opened, so the box stays where it is while the rows under it get fewer.
        height: isSearchable ? place.maxHeight : undefined,
        background: "var(--orchestr-surface-card)",
        border: "1px solid var(--orchestr-line)",
        boxShadow: "0 10px 30px rgba(0,0,0,0.35)",
      }}
    >
      {isSearchable && (
        <div className="relative shrink-0 p-2" style={{ borderBottom: "1px solid var(--orchestr-line)" }}>
          <Search
            size={12}
            className="absolute left-4.5 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: "var(--orchestr-ink-subtle)" }}
          />
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search fields…"
            aria-label="Search fields"
            className="w-full h-8 pl-7 pr-2 rounded-lg text-[12px] outline-none"
            style={FIELD_STYLE}
          />
        </div>
      )}
      {shownMe.length + shown.length + shownVariables.length === 0 ? (
        <NoMatchingFields steps={steps} />
      ) : (
        <div
          role="menu"
          aria-label={whatToInsert({ steps: upstream.length > 0, variables: variables.length > 0 })}
          className="min-h-0 py-1.5 overflow-y-auto overscroll-contain"
        >
          {shownMe.length > 0 && (
            <div style={shown.length + shownVariables.length > 0 ? { borderBottom: "1px solid var(--orchestr-line)" } : undefined}>
              <div className="px-3 pt-1 pb-0.5">
                <span className="text-[11px] font-medium" style={{ color: "var(--orchestr-ink)" }}>
                  Me
                </span>
                <p className="text-[10px] leading-snug m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                  The account this step runs as — in an environment, the account assigned there.
                </p>
              </div>
              {shownMe.map((f) => (
                <button
                  key={f.field}
                  type="button"
                  role="menuitem"
                  data-menu-item
                  onClick={() => onPick(accountRefToken(f.field), false)}
                  className="w-full text-left pl-5 pr-3 py-1 flex items-baseline justify-between gap-2 cursor-pointer hover:bg-[color:var(--orchestr-accent-tint)]"
                  style={{ color: "var(--orchestr-ink)" }}
                >
                  <span className="text-[11px]">{f.label}</span>
                  <span
                    className="text-[10px] font-mono shrink-0 truncate max-w-[170px]"
                    style={{ color: "var(--orchestr-ink-subtle)" }}
                  >
                    {f.value}
                  </span>
                </button>
              ))}
            </div>
          )}
          {upstream.length > 0 && !isSearchable && (
            <div
              className="px-3 pt-1 pb-1.5 text-[10px] leading-snug"
              style={{ color: "var(--orchestr-ink-subtle)" }}
            >
              {variables.length > 0 ? "Insert data from an earlier step, or a variable further down." : "Insert data from an earlier step."} Test a step
              to pick its individual{" "}
              <span className="font-mono">.field</span>s.
            </div>
          )}
          {shown.map(({ step: s, label, fields, hasFields, hasOutput }, i) => (
            <div
              key={s.id}
              style={i > 0 ? { borderTop: "1px solid var(--orchestr-line)" } : undefined}
            >
              <div className="px-3 pt-1.5 pb-0.5 flex items-baseline justify-between gap-2">
                <span
                  className="text-[11px] font-medium truncate"
                  style={{ color: "var(--orchestr-ink)" }}
                >
                  {label}
                </span>
                <span
                  className="text-[9px] font-mono shrink-0"
                  style={{ color: "var(--orchestr-ink-subtle)" }}
                >{`{{${s.refKey}}}`}</span>
              </div>
              {hasOutput && (
                <button
                  type="button"
                  role="menuitem"
                  data-menu-item
                  onClick={() => onPick(`{{${s.refKey}}}`, true)}
                  className="w-full text-left px-3 py-1 text-[12px] cursor-pointer hover:bg-[color:var(--orchestr-accent-tint)]"
                  style={{ color: "var(--orchestr-ink)" }}
                >
                  {hasFields ? "Entire output" : s.isTrigger ? "Insert payload" : "Insert output"}
                </button>
              )}
              {fields.slice(0, ROWS_A_STEP).map((f) => (
                <button
                  key={codePath(f.keys)}
                  type="button"
                  role="menuitem"
                  data-menu-item
                  data-label={f.name}
                  onClick={() => onPick(`{{${s.refKey}.${f.name}}}`, false)}
                  className="w-full text-left pl-5 pr-3 py-1 flex items-baseline justify-between gap-2 cursor-pointer hover:bg-[color:var(--orchestr-accent-tint)]"
                  style={{ color: "var(--orchestr-ink)" }}
                >
                  <span className="text-[11px] font-mono truncate" title={`.${f.name}`}>
                    .{f.name}
                  </span>
                  <span
                    className="text-[10px] font-mono shrink-0 truncate max-w-[110px]"
                    style={{ color: "var(--orchestr-ink-subtle)" }}
                  >
                    {previewValue(f.value)}
                  </span>
                </button>
              ))}
              {fields.length > ROWS_A_STEP && (
                <p className="px-3 pb-1.5 pt-0.5 m-0 text-[10px]" style={{ color: "var(--orchestr-ink-muted)" }}>
                  {ROWS_A_STEP} of {fields.length.toLocaleString("en-US")} shown, type to narrow.
                </p>
              )}
              {!hasFields && s.isTrigger && (
                <TriggerCatch onSample={onTriggerSample} pasteOnly={s.triggerKind !== "webhook"} />
              )}
              {s.sample === undefined && !s.isTrigger && (
                <div
                  className="px-3 pb-1.5 pt-0.5 text-[9px] leading-snug"
                  style={{ color: "var(--orchestr-ink-subtle)" }}
                >
                  {s.testable ? "Open this step and Test it to list its fields." : "Run the workflow once to list its fields."}
                </div>
              )}
            </div>
          ))}
          {shownVariables.length > 0 && (
            <div style={shown.length > 0 ? { borderTop: "1px solid var(--orchestr-line)" } : undefined}>
              <VariableRows variables={shownVariables} onPick={(reference) => onPick(reference, false)} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The ref of a test's result, which stands below the button and often below the panel's edge. */
function showResult(box: HTMLElement | null): void {
  box?.scrollIntoView?.({ block: "nearest" });
}

function comeIntoView(box: HTMLElement | null): () => void {
  showResult(box);
  return leaveFocusAround(box);
}

/** In the place of a test's result, before one that would run with empty values: whose data is missing, where to get it first, and the way to run without. */
function EmptyValuesQuestion({
  doc,
  missing,
  samples,
  onTriggerSample,
  onOpenStep,
  onRun,
  onObsolete,
}: {
  doc: Record<string, unknown>;
  missing: string[];
  samples: Record<string, unknown>;
  onTriggerSample: (payload: unknown) => void;
  onOpenStep?: (nodeId: string) => void;
  onRun: () => void;
  /** Nothing is missing any more, so there is nothing to ask. */
  onObsolete: () => void;
}) {
  const isObsolete = missing.length === 0;
  useEffect(() => {
    if (isObsolete) onObsolete();
  });
  if (isObsolete) return null;
  const { labels, first } = whereToGet(doc, missing, samples);
  const name = first && (first.name?.trim() || first.id);
  const trigger = first && nodeIsTrigger(first) ? kindOf(first.node_type) : null;
  const isPastedHere = trigger !== null && PASTED_IN_PLACE.has(trigger);
  return (
    <div
      ref={comeIntoView}
      className="mt-2 p-2.5 rounded-lg flex flex-col gap-2 scroll-mb-3"
      style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)" }}
      data-testid="empty-values-question"
    >
      <p role="alert" className="text-[11px] m-0 leading-snug break-words" style={{ color: "var(--orchestr-ink)" }}>
        There&apos;s no data from {new Intl.ListFormat("en").format(labels)} yet, so this step would run with empty values.
        {isPastedHere && " Paste a sample event to run it with."}
      </p>
      {isPastedHere && (
        // -mx-3 takes back TriggerCatch's own px-3 gutter.
        <div ref={leaveFocusAround} className="-mx-3 -mt-1">
          <TriggerCatch onSample={onTriggerSample} pasteOnly />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {first && !isPastedHere && onOpenStep && (
          <Button variant="secondary" size="sm" className="max-w-full" title={name} onClick={() => onOpenStep(first.id)}>
            {trigger ? (
              "Load a sample event first"
            ) : (
              <span className="flex min-w-0 whitespace-pre">
                Test <span className="truncate">{name}</span> first
              </span>
            )}
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={onRun}>
          Run with empty values
        </Button>
      </div>
    </div>
  );
}

/** A text field whose picker drops a `{{stepId}}` reference to an upstream step — or to a variable, or to the step's own account — at the cursor. */
function ReferenceTextInput({
  value,
  onChange,
  upstream,
  samples,
  onTriggerSample,
  multiline = false,
  json = false,
  spelledOut = false,
  account = null,
  suggestMe = false,
  takesVariables = true,
}: {
  value: string;
  onChange: (value: string) => void;
  upstream: UpstreamStep[];
  samples: Record<string, unknown>;
  onTriggerSample: (payload: unknown) => void;
  /** Long-text props: a textarea, because an `<input>` strips the newlines out of the value. */
  multiline?: boolean;
  /** The field takes JSON: in a text that is some, what the list inserts is escaped to stand between its quotes. */
  json?: boolean;
  /** `value` is JSON spelled out, which a run reads as the JSON it is. */
  spelledOut?: boolean;
  /** The account the step runs as, when known — offered as "Me". */
  account?: AccountIdentity | null;
  /** A recipient field: an empty one offers "Send to me". */
  suggestMe?: boolean;
  /** Whether a variable can be what the field needs, which no list is. */
  takesVariables?: boolean;
}) {
  const known = useStepVariables((s) => s.variables);
  const variables = takesVariables ? known : null;
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const caretRef = useRef<number | null>(null);
  const [menu, setMenu] = useState<CSSProperties | null>(null);

  // The value round-trips through the store, so the caret can only be restored after it re-renders.
  useLayoutEffect(() => {
    if (caretRef.current === null || !inputRef.current) return;
    const caret = caretRef.current;
    caretRef.current = null;
    inputRef.current.focus();
    inputRef.current.setSelectionRange(caret, caret);
  }, [value]);

  const backToField = useCallback(() => {
    setMenu(null);
    inputRef.current?.focus();
  }, []);

  // Keys are claimed in capture so the panel behind stays open; the list closes once its button may have moved from beside it.
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    const close = () => {
      setMenu(null);
      btnRef.current?.focus({ preventScroll: true });
    };
    const onScroll = (e: Event) => {
      if ((e.target as Node).contains(btnRef.current)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      const stops = [...(menuRef.current?.querySelectorAll("button:enabled, input, textarea") ?? [])];
      const leaves = e.key === "Tab" && document.activeElement === stops.at(e.shiftKey ? 0 : -1);
      if (e.key !== "Escape" && !leaves) return;
      e.preventDefault();
      backToField();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [menu, backToField]);

  // `caretInside` parks the caret before the closing `}}`, so `.field` appends cleanly.
  const insertToken = (reference: string, caretInside: boolean) => {
    const el = inputRef.current;
    const cur = value ?? "";
    const token = json && STARTS_LIKE_JSON.test(cur) ? JSON.stringify(reference).slice(1, -1) : reference;
    const start = el?.selectionStart ?? cur.length;
    const end = el?.selectionEnd ?? cur.length;
    caretRef.current = caretInside ? start + token.length - 2 : start + token.length;
    onChange(cur.slice(0, start) + token + cur.slice(end));
    setMenu(null);
  };

  const openMenu = () => {
    if (btnRef.current) setMenu(pickerPlace(btnRef.current.getBoundingClientRect()));
  };

  const me = accountFields(account);
  const myEmail = me.find((f) => f.field === "email");
  const preview = resolveRefsPreview(value, samples, { account, spelledOut, variables });
  const holdsMore = { steps: upstream.length > 0, variables: Boolean(variables?.length) };
  return (
    <div className="flex flex-col gap-0.5">
    <div className={`flex gap-1 ${multiline ? "items-start" : "items-center"}`}>
      {multiline ? (
        <FieldTextarea
          ref={(el) => {
            inputRef.current = el;
          }}
          value={value}
          rows={5}
          onChange={(e) => onChange(e.target.value)}
          className="flex-1 min-w-0 px-2 py-1.5 rounded-lg text-[12px] outline-none resize-y"
          style={FIELD_STYLE}
        />
      ) : (
        <FieldInput
          ref={(el) => {
            inputRef.current = el;
          }}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="flex-1 min-w-0 h-8 px-2 rounded-lg text-[12px] outline-none"
          style={FIELD_STYLE}
        />
      )}
      {(holdsMore.steps || holdsMore.variables || me.length > 0) && (
        <button
          ref={btnRef}
          type="button"
          onClick={() => (menu ? setMenu(null) : openMenu())}
          aria-label={whatToInsert(holdsMore)}
          title={whatToInsert(holdsMore)}
          className="shrink-0 h-8 w-8 flex items-center justify-center rounded-lg cursor-pointer"
          style={{
            background: "var(--orchestr-field)",
            border: "1px solid var(--orchestr-line)",
            color: "var(--orchestr-ink-subtle)",
          }}
        >
          <Braces size={13} />
        </button>
      )}
      {menu &&
        createPortal(
          <>
            <div className="fixed inset-0 z-40" onClick={backToField} />
            <ReferencePicker ref={menuRef} place={menu} me={me} upstream={upstream} variables={variables ?? []} onPick={insertToken} onTriggerSample={onTriggerSample} />
          </>,
          document.body,
        )}
    </div>
    {suggestMe && myEmail && value.trim() === "" && (
      <button
        type="button"
        onClick={() => onChange(accountRefToken("email"))}
        className="self-start text-[10px] px-0.5 py-0 bg-transparent border-none underline cursor-pointer"
        style={{ color: "var(--orchestr-ink-subtle)" }}
        data-testid="send-to-me"
      >
        Send to me · {myEmail.value}
      </button>
    )}
    {preview?.kind === "resolved" && (
      <FieldNote
        className="text-[10px] m-0 px-0.5 flex whitespace-pre"
        style={{ color: "var(--orchestr-ink-subtle)" }}
        title={preview.text}
        data-testid="ref-preview"
      >
        <span className="truncate">→ {preview.text === "" ? "(empty)" : preview.text}</span>
        {preview.ofDefault && <span className="shrink-0"> · with Default&apos;s value</span>}
      </FieldNote>
    )}
    {preview?.kind === "missing" && (
      <FieldNote className="text-[10px] m-0 px-0.5 truncate" style={{ color: "var(--orchestr-ink-subtle)" }} data-testid="ref-preview-missing">
        → {missingSampleHint(preview.steps, upstream)}
      </FieldNote>
    )}
    {preview?.kind === "noValue" && <NoValueNotes names={preview.names} variables={variables ?? []} />}
    </div>
  );
}

/** What a chat trigger's run is started with. */
const EXAMPLE_CHAT = { chatInput: "Hi! What can you help me with?", sessionId: "example", action: null };

// Native canvas trigger kinds: the node_types the service's isTriggerNode recognises.
const MANUAL_TRIGGER = "orchestr:trigger";
const WEBHOOK_TRIGGER = "orchestr:webhook";
const SCHEDULE_TRIGGER = "orchestr:schedule";
const CHAT_TRIGGER = "orchestr:chat";
const TOOL_TRIGGER = "orchestr:tool_trigger";
// Unconfigured, the webhook/chat endpoints below are a GUESS and the copy has to say so.
const API_URL_CONFIGURED = Boolean(process.env.NEXT_PUBLIC_API_URL);
// The chat endpoint is env-scoped: it goes live once a version carrying the trigger is promoted here.
const CHAT_ENV = "production";

type TriggerKind = "manual" | "webhook" | "schedule" | "chat" | "tool" | "app";
/** The kinds a sample event is pasted for in the question itself; the others are opened for it. */
const PASTED_IN_PLACE: ReadonlySet<TriggerKind> = new Set(["manual", "chat", "tool"]);
function kindOf(nodeType?: string): TriggerKind {
  if (nodeType === WEBHOOK_TRIGGER) return "webhook";
  if (nodeType === SCHEDULE_TRIGGER) return "schedule";
  if (nodeType === CHAT_TRIGGER) return "chat";
  if (nodeType === TOOL_TRIGGER) return "tool";
  // An app trigger's type is "<app>.<trigger>" (e.g. gmail.gmail_new_email_received).
  if (nodeType && nodeType.includes(".")) return "app";
  return "manual";
}

/** THE reply-rendering seam: turns the terminal node's unknown-shaped output into display text. */
function renderReply(reply: unknown): string {
  if (reply === null || reply === undefined) return "";
  if (typeof reply === "string") return reply;
  if (typeof reply === "number" || typeof reply === "boolean") return String(reply);
  if (typeof reply === "object") {
    const o = reply as Record<string, unknown>;
    for (const key of ["text", "message", "reply", "output"]) {
      if (typeof o[key] === "string") return o[key] as string;
    }
    try {
      return JSON.stringify(reply, null, 2);
    } catch {
      return String(reply);
    }
  }
  return String(reply);
}

interface ChatTryItTurn {
  role: "user" | "assistant";
  /** User message, or the assistant's final reply once the run completes. */
  text?: string;
  /** Assistant only — the live agent trace (model turns + tool calls). */
  steps?: AgentStep[];
  /** Assistant only — the run is still in flight. */
  streaming?: boolean;
  /** Assistant only — the POST failed (styles the bubble as an error). */
  errored?: boolean;
}

/** Client-minted so the panel can subscribe to the step stream before POSTing under the same id. */
function newChatSessionId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    // fall through to the time+random fallback
  }
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** One-line, truncated preview of a tool's input/output for the compact trace. */
function compactStepValue(v: unknown): string {
  if (v === undefined || v === null) return "";
  let s: string;
  if (typeof v === "string") s = v;
  else {
    try {
      s = JSON.stringify(v);
    } catch {
      s = String(v);
    }
  }
  s = s.replace(/\s+/g, " ").trim();
  return s.length > 140 ? `${s.slice(0, 139)}…` : s;
}

/** The live agent trace for one assistant turn: model turns and tool calls as the SSE frames arrive. */
function AgentStepTrace({ steps, streaming }: { steps: AgentStep[]; streaming?: boolean }) {
  // The final answer is rendered as the reply bubble, not inside the trace.
  const visible = steps.filter((s) => s.kind !== "final");
  if (visible.length === 0 && !streaming) return null;
  return (
    <div
      className="w-full rounded-lg px-2 py-1.5 space-y-1.5"
      style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)" }}
      data-testid="agent-step-trace"
    >
      {visible.map((s, i) =>
        s.kind === "tool" ? (
          <div
            key={i}
            className="flex items-start gap-1.5 text-[10.5px]"
            style={{ color: "var(--orchestr-ink-muted)" }}
            data-testid="agent-step-tool"
          >
            <Wrench size={11} className="mt-[1px] shrink-0" style={{ color: "var(--orchestr-ai)" }} />
            <div className="min-w-0">
              <span className="font-medium" style={{ color: "var(--orchestr-ink)" }}>
                {s.tool ?? "tool"}
              </span>
              {compactStepValue(s.input) && (
                <div className="font-mono truncate" style={{ color: "var(--orchestr-ink-muted)" }}>
                  → {compactStepValue(s.input)}
                </div>
              )}
              {compactStepValue(s.output) && (
                <div className="font-mono truncate" style={{ color: "var(--orchestr-ink-subtle)" }}>
                  ← {compactStepValue(s.output)}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div
            key={i}
            className="flex items-start gap-1.5 text-[10.5px]"
            style={{ color: "var(--orchestr-ink-subtle)" }}
            data-testid="agent-step-model"
          >
            <Sparkles size={11} className="mt-[1px] shrink-0" />
            <span className="min-w-0 truncate">{s.text && s.text.trim() ? s.text.trim() : "Thinking…"}</span>
          </div>
        ),
      )}
      {streaming && (
        <div className="flex items-center gap-1.5 text-[10.5px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
          <span className="inline-block w-1.5 h-1.5 rounded-full animate-pulse" style={{ background: "var(--orchestr-ai)" }} />
          Working…
        </div>
      )}
    </div>
  );
}

/**
 * In-panel "try it" chat for the orchestr:chat trigger: each Send subscribes to the step stream
 * first, then POSTs under the same session id. It exercises the LIVE production version, so it only
 * replies once a version carrying this trigger has been promoted.
 */
function ChatTryIt({ workflowId, placeholder }: { workflowId: string; placeholder?: string }) {
  const [turns, setTurns] = useState<ChatTryItTurn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sessionRef = useRef<string | null>(null);
  const streamRef = useRef<api.StepStream | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  // Gates Send: with nothing promoted, or the workflow switched off, the POST just 404s. While loading, Send stays enabled.
  const [dark, setDark] = useState<"not-promoted" | "switched-off" | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .getWorkflow(workflowId)
      .then((wf) => {
        if (!cancelled) setDark(wf.live_version == null ? "not-promoted" : wf.off_since ? "switched-off" : null);
      })
      .catch(() => {
        if (!cancelled) setDark(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workflowId]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [turns, busy]);

  // Close any open step stream on unmount, or it leaks.
  useEffect(() => {
    return () => {
      streamRef.current?.close();
      streamRef.current = null;
    };
  }, []);

  // Patch the in-flight assistant turn (the last streaming one).
  const patchStreamingTurn = (patch: (turn: ChatTryItTurn) => ChatTryItTurn) =>
    setTurns((t) => {
      const next = [...t];
      for (let i = next.length - 1; i >= 0; i--) {
        if (next[i]!.role === "assistant" && next[i]!.streaming) {
          next[i] = patch(next[i]!);
          break;
        }
      }
      return next;
    });

  const closeStream = (stream: api.StepStream) => {
    stream.close();
    if (streamRef.current === stream) streamRef.current = null;
  };

  const send = () => {
    const text = input.trim();
    if (!text || busy || dark) return;
    setInput("");
    setError(null);
    const sessionId = (sessionRef.current ??= newChatSessionId());
    setTurns((t) => [...t, { role: "user", text }, { role: "assistant", steps: [], streaming: true }]);
    setBusy(true);

    // Subscribe to the step stream before posting.
    const stream = api.streamChatEvents(workflowId, CHAT_ENV, sessionId, (step) => {
      patchStreamingTurn((turn) => ({ ...turn, steps: [...(turn.steps ?? []), step] }));
    });
    streamRef.current = stream;

    void stream.opened
      .then(() => api.postChatMessage(workflowId, CHAT_ENV, { chatInput: text, sessionId }))
      .then((res) => {
        const reply = renderReply(res.reply).trim();
        patchStreamingTurn((turn) => ({ ...turn, streaming: false, text: reply || "(the workflow returned no reply)" }));
      })
      .catch(async (e) => {
        setError(await api.chatFailureOf(e));
        patchStreamingTurn((turn) => ({ ...turn, streaming: false, errored: true, text: "" }));
      })
      .finally(() => {
        closeStream(stream);
        setBusy(false);
      });
  };

  return (
    <div
      className="rounded-md p-2.5 space-y-2"
      style={{ border: "1px solid var(--orchestr-line)" }}
      data-testid="chat-tryit"
    >
      <div className="flex items-center gap-1.5">
        <MessageCircle size={12} style={{ color: "var(--orchestr-ink-muted)" }} />
        <span className="text-[11px] font-medium" style={{ color: "var(--orchestr-ink)" }}>
          Try it
        </span>
      </div>

      <div
        ref={logRef}
        className="rounded-md px-2 py-2 space-y-1.5 overflow-y-auto"
        style={{ maxHeight: 240, minHeight: 56, background: "var(--orchestr-field)" }}
      >
        {turns.length === 0 && !busy && (
          <p className="text-[10.5px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Send a message to run the LIVE production workflow — {REAL_RUN_CONSEQUENCE} Agent steps — each
            tool call and the final answer — stream in as it works.
          </p>
        )}
        {turns.map((turn, i) =>
          turn.role === "user" ? (
            <div key={i} className="flex justify-end">
              <span
                className="text-[11px] rounded-lg px-2 py-1 whitespace-pre-wrap break-words"
                style={{ maxWidth: "85%", background: "var(--orchestr-ai-fill)", color: "#fff" }}
              >
                {turn.text}
              </span>
            </div>
          ) : (
            <div key={i} className="flex flex-col items-start gap-1.5 w-full">
              {turn.steps && (turn.steps.length > 0 || turn.streaming) && (
                <AgentStepTrace steps={turn.steps} streaming={turn.streaming} />
              )}
              {turn.text ? (
                <span
                  className="text-[11px] rounded-lg px-2 py-1 whitespace-pre-wrap break-words"
                  style={{
                    maxWidth: "85%",
                    background: "var(--orchestr-surface-raised)",
                    color: turn.errored ? "var(--orchestr-danger)" : "var(--orchestr-ink)",
                  }}
                  data-testid="chat-tryit-reply"
                >
                  {turn.text}
                </span>
              ) : (
                turn.streaming &&
                (!turn.steps || turn.steps.length === 0) && (
                  <span
                    className="text-[11px] rounded-lg px-2 py-1 inline-flex items-center gap-1.5"
                    style={{ background: "var(--orchestr-surface-raised)", color: "var(--orchestr-ink-subtle)" }}
                  >
                    <span
                      className="inline-block w-1.5 h-1.5 rounded-full animate-pulse"
                      style={{ background: "var(--orchestr-ink-subtle)" }}
                    />
                    Running…
                  </span>
                )
              )}
            </div>
          ),
        )}
      </div>

      {error && (
        <p className="text-[10.5px] m-0" style={{ color: "var(--orchestr-danger)" }} data-testid="chat-tryit-error">
          {error}
        </p>
      )}

      {/* Nothing promoted → the live endpoint is dark; say so and block Send here
          rather than let the POST 404 after the user hits enter (UX audit B6). */}
      {dark && (
        <p
          className="text-[10.5px] m-0 flex items-start gap-1"
          style={{ color: "var(--orchestr-warning)" }}
          data-testid={`chat-tryit-${dark}`}
        >
          <AlertTriangle size={11} className="shrink-0 mt-[1px]" />
          <span>
            {dark === "switched-off"
              ? "This workflow is switched off, so its chat answers nobody. Switch it on, on the Overview page, to try it here."
              : "Promote a version to production to try it — the live chat endpoint is dark until then."}
          </span>
        </p>
      )}

      <div className="flex items-center gap-1.5">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          placeholder={placeholder || "Type a message…"}
          aria-label="Chat message"
          disabled={dark !== null}
          className="flex-1 min-w-0 h-8 px-2 rounded-lg text-[12px] outline-none disabled:opacity-50"
          style={{
            background: "var(--orchestr-surface-raised)",
            border: "1px solid var(--orchestr-line-strong)",
            color: "var(--orchestr-ink)",
          }}
        />
        <Button variant="ai" size="sm" onClick={send} disabled={!input.trim() || busy || dark !== null}>
          <Send className="size-3" /> Send
        </Button>
      </div>
    </div>
  );
}

/** One selectable row in the trigger catalog picker. */
function TriggerOption({
  nodeType,
  name,
  badge,
  desc,
  active,
  onClick,
}: {
  nodeType?: string;
  name: string;
  badge?: string;
  desc?: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="w-full text-left rounded px-2 py-1.5 cursor-pointer border-none block"
      style={{ background: active ? "var(--orchestr-accent-tint)" : "transparent" }}
    >
      <div className="flex items-center gap-2">
        {nodeType && <NodeIcon nodeType={nodeType} size={20} className="shrink-0" />}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[12px] font-medium truncate" style={{ color: "var(--orchestr-ink)" }}>
              {name}
            </span>
            {badge && (
              <span
                className="text-[8.5px] uppercase tracking-wide px-1 py-[1px] rounded shrink-0"
                style={{ background: "var(--orchestr-surface-raised)", color: "var(--orchestr-ink-subtle)" }}
              >
                {badge}
              </span>
            )}
          </div>
          {desc && (
            <p className="text-[10.5px] m-0 mt-0.5 truncate" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {desc}
            </p>
          )}
        </div>
      </div>
    </button>
  );
}

/**
 * Trigger config for the canvas trigger node: the trigger is an ordinary node, so picking
 * one re-types it in place. App triggers carry `metadata.trigger` and resolve their connection from
 * the environment slot, never from the node. Save ≠ Live — a promoted version activates it.
 */
function TriggerTypeConfig({
  node,
  workflowId,
  updateIrNode,
  samples,
  triggerGiven,
  onTriggerSample,
  onClearTriggerSample,
}: {
  node: IrNodeShape;
  workflowId: string | null;
  updateIrNode: (
    id: string,
    patch: { node_type?: string; parameters?: Record<string, unknown>; metadata?: Record<string, unknown> },
  ) => void;
  samples: Record<string, unknown>;
  triggerGiven: boolean;
  onTriggerSample: (payload: unknown) => void;
  onClearTriggerSample: () => void;
}) {
  const [catalog, setCatalog] = useState<TriggerCatalogEntry[] | null>(null);
  const [q, setQ] = useState("");
  const [picking, setPicking] = useState(false);
  const [copied, setCopied] = useState(false);

  const [catalogError, setCatalogError] = useState<string | null>(null);
  const loadCatalog = useCallback(async () => {
    try {
      setCatalog((await api.listTriggerCatalog()).triggers);
      setCatalogError(null);
    } catch (e) {
      setCatalogError(e instanceof Error ? e.message : "Failed to load triggers");
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loadCatalog() sets state only once it answers
    void loadCatalog();
  }, [loadCatalog]);

  const type = node.node_type ?? MANUAL_TRIGGER;
  const kind = kindOf(type);
  const current = catalog?.find((e) => e.type === type) ?? null;
  const params = (node.parameters as Record<string, unknown>) ?? {};
  const webhookUrl = workflowId ? api.absoluteApiUrl(`/api/hooks/${workflowId}/production`) : null;
  const chatUrl = workflowId ? api.absoluteApiUrl(`/api/chat/${workflowId}/${CHAT_ENV}`) : null;

  const pick = (entry: TriggerCatalogEntry) => {
    // A Run would start the new kind with the old one's event.
    if (entry.type !== type) onClearTriggerSample();
    // Native control triggers carry no connection and no marker; the service knows them by node_type.
    const native =
      entry.type === WEBHOOK_TRIGGER ||
      entry.type === SCHEDULE_TRIGGER ||
      entry.type === CHAT_TRIGGER ||
      entry.type === TOOL_TRIGGER;
    updateIrNode(node.id, {
      node_type: entry.type,
      parameters:
        entry.type === SCHEDULE_TRIGGER
          ? { interval_minutes: 15 }
          : entry.type === CHAT_TRIGGER
            ? defaultParamsFromSchema(entry.parameters)
            : native
              ? {}
              : defaultParamsFromSchema(entry.parameters),
      metadata: native ? {} : { trigger: true },
    });
    setPicking(false);
    setQ("");
  };
  const pickManual = () => {
    updateIrNode(node.id, { node_type: MANUAL_TRIGGER, parameters: {}, metadata: {} });
    setPicking(false);
    setQ("");
  };
  const setParam = (key: string, value: unknown) => updateIrNode(node.id, { parameters: { ...params, [key]: value } });
  // undefined DROPS the key: an off toggle must leave no verification block for fire-time to trip on.
  const setVerification = (value: WebhookVerification | undefined) => {
    const next = { ...params };
    if (value === undefined) delete next.verification;
    else next.verification = value;
    updateIrNode(node.id, { parameters: next });
  };

  const label =
    kind === "manual"
      ? "Manual start"
      : kind === "webhook"
        ? "Webhook"
        : kind === "schedule"
          ? "Schedule"
          : kind === "chat"
            ? "Chat"
            : kind === "tool"
              ? "Called by another workflow"
              : (current?.name ?? getNodeTypeLabel(type));
  const HeadIcon =
    kind === "webhook"
      ? Webhook
      : kind === "schedule"
        ? Clock
        : kind === "chat"
          ? MessageCircle
          : kind === "tool"
            ? Workflow
            : Zap;

  const query = q.trim().toLowerCase();
  const TRIGGER_CAP = 60;
  const matches = (catalog ?? []).filter(
    (e) =>
      !query ||
      e.name.toLowerCase().includes(query) ||
      e.type.toLowerCase().includes(query) ||
      (e.category ?? "").toLowerCase().includes(query),
  );
  // Browsing shows only the native kinds; the hundreds of app triggers are search-driven and capped.
  const browsing = !query;
  const results = browsing ? matches.filter((e) => e.type.startsWith("orchestr:")) : matches.slice(0, TRIGGER_CAP);
  const moreCount = browsing ? 0 : matches.length - results.length;

  return (
    <div className="space-y-2" data-testid="trigger-type-config">
      <div className="block text-[11px]" style={{ color: "var(--orchestr-ink-muted)" }}>
        How this workflow starts
      </div>

      {/* Current trigger + Change */}
      <div
        className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5"
        style={{ borderColor: "var(--orchestr-line-strong)", background: "var(--orchestr-surface-raised)" }}
      >
        <div className="flex items-center gap-1.5 min-w-0 text-[12px]" style={{ color: "var(--orchestr-ink)" }}>
          <HeadIcon size={13} className="shrink-0" />
          <span className="truncate">{label}</span>
        </div>
        <button
          onClick={() => setPicking((p) => !p)}
          className="text-[11px] shrink-0 bg-transparent border-none cursor-pointer p-0"
          style={{ color: "var(--orchestr-accent)" }}
        >
          {picking ? "Close" : "Change"}
        </button>
      </div>

      {/* Catalog picker — the full set of triggers */}
      {picking && (
        <div
          className="rounded-md border p-1.5 space-y-1"
          style={{ borderColor: "var(--orchestr-line)", background: "var(--orchestr-surface-card)" }}
        >
          <div className="flex items-center gap-1.5 rounded px-2 py-1" style={{ background: "var(--orchestr-surface-raised)" }}>
            <Search size={12} style={{ color: "var(--orchestr-ink-subtle)" }} />
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search triggers…"
              className="flex-1 bg-transparent text-[12px] outline-none"
              style={{ color: "var(--orchestr-ink)" }}
            />
          </div>
          <RetryRegion error={catalogError} onRetry={loadCatalog} className="max-h-64 overflow-y-auto">
            {catalog === null ? (
              <div className="py-3 flex justify-center">
                <SaratiLoader size={18} />
              </div>
            ) : (
              <>
                {!query && (
                  <TriggerOption
                    nodeType={MANUAL_TRIGGER}
                    name="Manual start"
                    desc="Run on demand — no automatic trigger"
                    active={kind === "manual"}
                    onClick={pickManual}
                  />
                )}
                {results.map((e) => (
                  <TriggerOption
                    key={e.type}
                    nodeType={e.type}
                    name={e.name}
                    badge={
                      e.category && e.category !== "control"
                        ? e.category
                        : e.type.includes(".")
                          ? e.type.split(".")[0]
                          : undefined
                    }
                    desc={e.description && withoutAddresses(e.description)}
                    active={e.type === type}
                    onClick={() => pick(e)}
                  />
                ))}
                {browsing && (
                  <p className="text-[10.5px] px-2 py-2 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                    Search {catalog && catalog.length > 20 ? `${catalog.length}+ ` : ""}app triggers — Slack, GitHub,
                    Gmail, Stripe, Notion, …
                  </p>
                )}
                {moreCount > 0 && (
                  <p className="text-[10.5px] px-2 py-1.5 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                    +{moreCount} more — keep typing to narrow.
                  </p>
                )}
                {!browsing && results.length === 0 && (
                  <p className="text-[11px] px-2 py-2 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                    No triggers match “{q}”.
                  </p>
                )}
              </>
            )}
          </RetryRegion>
        </div>
      )}

      {/* Config for the current kind */}
      {kind === "manual" && (
        <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Runs when you press Run. Pick a trigger above to start it on its own.
        </p>
      )}

      {kind === "webhook" &&
        (webhookUrl && workflowId ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div
                className="font-mono text-[10px] break-all rounded-md px-2 py-1.5"
                style={{ background: "var(--orchestr-surface-raised)", color: "var(--orchestr-ink-muted)" }}
              >
                {webhookUrl}
              </div>
              <button
                onClick={() => {
                  void navigator.clipboard.writeText(webhookUrl);
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                }}
                className="flex items-center gap-1.5 text-[11px] bg-transparent border-none p-0 cursor-pointer"
                style={{ color: "var(--orchestr-ink-muted)" }}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? "Copied" : "Copy URL"}
              </button>
              <p className="text-[10px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                This address never changes. It works once a version with this trigger is published.
              </p>
              {!API_URL_CONFIGURED && (
                <p className="text-[10px] m-0" style={{ color: "var(--orchestr-warning)" }}>
                  This host is guessed from your browser — set your public base URL
                  (<span className="font-mono">NEXT_PUBLIC_API_URL</span>) so callers reach the right address.
                </p>
              )}
            </div>
            <WebhookVerifySection
              workflowId={workflowId}
              nodeId={node.id}
              verification={(params as { verification?: WebhookVerification }).verification}
              setVerification={setVerification}
            />
          </div>
        ) : (
          <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Save this workflow to get its webhook URL.
          </p>
        ))}

      {kind === "chat" &&
        (chatUrl && workflowId ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div
                className="font-mono text-[10px] break-all rounded-md px-2 py-1.5"
                style={{ background: "var(--orchestr-surface-raised)", color: "var(--orchestr-ink-muted)" }}
              >
                {chatUrl}
              </div>
              <button
                onClick={() => {
                  void navigator.clipboard.writeText(chatUrl);
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                }}
                className="flex items-center gap-1.5 text-[11px] bg-transparent border-none p-0 cursor-pointer"
                style={{ color: "var(--orchestr-ink-muted)" }}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? "Copied" : "Copy URL"}
              </button>
              <p className="text-[10px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                POST <span className="font-mono">{`{ chatInput }`}</span> here to run this workflow and get its
                reply. It works once a version with this trigger is published.
              </p>
              {!API_URL_CONFIGURED && (
                <p className="text-[10px] m-0" style={{ color: "var(--orchestr-warning)" }}>
                  This host is guessed from your browser — set your public base URL
                  (<span className="font-mono">NEXT_PUBLIC_API_URL</span>) so callers reach the right address.
                </p>
              )}
            </div>

            <div className="space-y-2">
              <StepField name="Greeting" look="small">
                <FieldInput
                  type="text"
                  value={typeof params.greeting === "string" ? params.greeting : ""}
                  onChange={(e) => setParam("greeting", e.target.value)}
                  placeholder="Hi! How can I help?"
                  className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
                  style={{
                    background: "var(--orchestr-surface-raised)",
                    border: "1px solid var(--orchestr-line-strong)",
                    color: "var(--orchestr-ink)",
                  }}
                />
              </StepField>
              <StepField name="Input placeholder" look="small">
                <FieldInput
                  type="text"
                  value={typeof params.placeholder === "string" ? params.placeholder : ""}
                  onChange={(e) => setParam("placeholder", e.target.value)}
                  placeholder="Type a message…"
                  className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
                  style={{
                    background: "var(--orchestr-surface-raised)",
                    border: "1px solid var(--orchestr-line-strong)",
                    color: "var(--orchestr-ink)",
                  }}
                />
              </StepField>
              <p className="text-[10px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                Only shown to the people who chat. They don&apos;t change how the workflow runs.
              </p>
            </div>

            <ChatTryIt workflowId={workflowId} placeholder={typeof params.placeholder === "string" ? params.placeholder : undefined} />
          </div>
        ) : (
          <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Save this workflow to get its chat endpoint.
          </p>
        ))}

      {kind === "schedule" && (
        <ScheduleTriggerConfig
          params={params}
          setParams={(patch) => {
            // The service requires EXACTLY one of interval_minutes | cron, so a commit must drop
            // the other mode's keys rather than let both linger.
            const next = { ...params };
            delete next.interval_minutes;
            delete next.cron;
            delete next.timezone;
            updateIrNode(node.id, { parameters: { ...next, ...patch } });
          }}
        />
      )}

      {kind === "tool" && (
        <ToolTriggerConfig params={params} setParam={setParam} fallbackName={node.name ?? ""} />
      )}

      {kind === "app" && <AppTriggerConfig entry={current} params={params} setParam={setParam} />}

      {/* "What does this trigger send?" — sample capture on the trigger node itself. */}
      {kind !== "manual" && (
        <TriggerSampleSection
          kind={kind}
          exampleEvent={
            kind === "app"
              ? current?.sample
              : kind === "schedule"
                ? {
                    scheduled_at: new Date().toISOString(),
                    timezone: typeof params.timezone === "string" && params.timezone ? params.timezone : "UTC",
                  }
                : kind === "chat"
                  ? EXAMPLE_CHAT
                  : undefined
          }
          event={samples.trigger}
          given={triggerGiven}
          onSample={onTriggerSample}
          onClear={onClearTriggerSample}
        />
      )}
    </div>
  );
}

/**
 * Non-secret HMAC config on the webhook trigger's params; the secret is set out-of-band
 * and never enters the doc. Verify is enforced only when BOTH this config and a stored secret exist.
 */
interface WebhookVerification {
  preset?: "github" | "shopify" | "stripe" | "generic";
  algo?: "sha1" | "sha256";
  header?: string;
  format?: "hex" | "base64";
  prefix?: string;
}

const WEBHOOK_PRESETS: Record<
  NonNullable<WebhookVerification["preset"]>,
  { label: string; header: string; algo: string; note?: string }
> = {
  github: { label: "GitHub", header: "X-Hub-Signature-256", algo: "SHA-256" },
  shopify: { label: "Shopify", header: "X-Shopify-Hmac-Sha256", algo: "SHA-256" },
  stripe: { label: "Stripe", header: "Stripe-Signature", algo: "SHA-256", note: "Timestamped t=…,v1=… scheme." },
  generic: { label: "Generic / custom", header: "", algo: "" },
};

// Must match the webhook URL's env: the service reads the secret under that env when a delivery fires.
const WEBHOOK_ENV = "production";

const verifyInputStyle: CSSProperties = {
  background: "var(--orchestr-surface-raised)",
  border: "1px solid var(--orchestr-line-strong)",
  color: "var(--orchestr-ink)",
};

/** "Verify signatures": a preset fills header + algorithm; the secret is write-only. */
function WebhookVerifySection({
  workflowId,
  nodeId,
  verification,
  setVerification,
}: {
  workflowId: string;
  nodeId: string;
  verification: WebhookVerification | undefined;
  setVerification: (v: WebhookVerification | undefined) => void;
}) {
  const on = verification !== undefined;
  const preset = verification?.preset ?? (verification?.header ? "generic" : "github");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  // Read back from the server, not tracked locally: "Verify on + no secret" silently fails open,
  // so this must reflect what is actually stored. `null` = not loaded.
  const [secretPresent, setSecretPresent] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .getWebhookSecretStatus(workflowId, nodeId, WEBHOOK_ENV)
      .then(({ secret_present }) => {
        if (!cancelled) setSecretPresent(secret_present);
      })
      .catch(() => {
        if (!cancelled) setSecretPresent(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workflowId, nodeId]);

  const choosePreset = (p: NonNullable<WebhookVerification["preset"]>) => {
    setVerification(
      p === "generic"
        ? { preset: "generic", algo: "sha256", header: "x-signature", format: "hex", prefix: "" }
        : { preset: p },
    );
  };

  const saveSecret = async () => {
    if (!secret.trim() || busy) return;
    setBusy(true);
    try {
      await api.setWebhookSecret(workflowId, { node_id: nodeId, secret: secret.trim(), environment: WEBHOOK_ENV });
      setSecret("");
      setSecretPresent(true);
      toast.success("Signing secret saved");
    } catch (e) {
      toast.error("Couldn't save the secret", e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  const clearSecret = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const { status } = await api.clearWebhookSecret(workflowId, nodeId, WEBHOOK_ENV);
      setSecretPresent(false);
      toast.success(status === "cleared" ? "Signing secret cleared" : "No secret was set");
    } catch (e) {
      toast.error("Couldn't clear the secret", e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-md p-2.5" style={{ border: "1px solid var(--orchestr-line)" }}>
      <label className="flex items-center gap-2 cursor-pointer">
        <input
          type="checkbox"
          checked={on}
          onChange={() => setVerification(on ? undefined : { preset: "github" })}
          data-testid="webhook-verify-toggle"
        />
        <span className="text-[11px] font-medium" style={{ color: "var(--orchestr-ink)" }}>
          Verify signatures (recommended)
        </span>
      </label>

      {on && (
        <div className="mt-2 space-y-2">
          <p className="text-[10px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Reject deliveries whose HMAC signature doesn’t match your signing secret.
          </p>

          {/* Verify on with no stored secret means deliveries fire UNVERIFIED, so it reads as danger. */}
          {secretPresent === false ? (
            <div
              className="rounded-lg py-2 px-2.5 text-[11px] flex items-start gap-1.5"
              style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-danger)" }}
              data-testid="webhook-verify-unverified"
            >
              <AlertTriangle size={13} className="shrink-0 mt-[1px]" />
              <span>
                <span className="font-semibold">No secret saved — deliveries are NOT verified.</span> Verify
                is on but every incoming webhook fires unchecked until you save a signing secret below.
              </span>
            </div>
          ) : secretPresent === true ? (
            <div
              className="rounded-lg py-1.5 px-2.5 text-[11px] flex items-center gap-1.5"
              style={{ background: "var(--orchestr-success-tint)", color: "var(--orchestr-success)" }}
              data-testid="webhook-verify-active"
            >
              <ShieldCheck size={13} className="shrink-0" />
              <span className="font-semibold">Secret set — verification active.</span>
            </div>
          ) : null}

          <StepField name="Provider" look="small">
            <FieldSelect
              value={preset}
              onChange={(e) => choosePreset(e.target.value as NonNullable<WebhookVerification["preset"]>)}
              data-testid="webhook-verify-preset"
              className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
              style={verifyInputStyle}
            >
              {(Object.keys(WEBHOOK_PRESETS) as Array<keyof typeof WEBHOOK_PRESETS>).map((k) => (
                <option key={k} value={k}>
                  {WEBHOOK_PRESETS[k].label}
                </option>
              ))}
            </FieldSelect>
          </StepField>

          {preset !== "generic" ? (
            <p className="text-[10px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
              Signature read from <code>{WEBHOOK_PRESETS[preset].header}</code> ({WEBHOOK_PRESETS[preset].algo}).
              {WEBHOOK_PRESETS[preset].note ? ` ${WEBHOOK_PRESETS[preset].note}` : ""}
            </p>
          ) : (
            <GenericVerifyFields verification={verification ?? {}} setVerification={setVerification} />
          )}

          <StepField name="Signing secret" look="small">
            <FieldInput
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder="Paste the provider’s webhook secret"
              data-testid="webhook-secret"
              className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
              style={verifyInputStyle}
            />
            <FieldNote className="text-[10px] mt-1 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
              Stored encrypted, scoped to production, never shown again
              {secretPresent === true ? " — a secret is saved." : secretPresent === false ? " — none saved yet." : "."}
            </FieldNote>
            <div className="flex gap-2 mt-1.5">
              <Button variant="ai" size="xs" onClick={() => void saveSecret()} disabled={!secret.trim() || busy}>
                Save secret
              </Button>
              <Button variant="secondary" size="xs" onClick={() => void clearSecret()} disabled={busy}>
                Clear
              </Button>
            </div>
          </StepField>
        </div>
      )}
    </div>
  );
}

/** Generic preset: expose the header, algorithm, encoding, and optional prefix. */
function GenericVerifyFields({
  verification,
  setVerification,
}: {
  verification: WebhookVerification;
  setVerification: (v: WebhookVerification) => void;
}) {
  const set = (patch: Partial<WebhookVerification>) =>
    setVerification({ ...verification, preset: "generic", ...patch });
  return (
    <div className="space-y-2">
      <StepField name="Signature header" look="small">
        <FieldInput
          value={verification.header ?? ""}
          onChange={(e) => set({ header: e.target.value })}
          placeholder="x-signature"
          className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
          style={verifyInputStyle}
        />
      </StepField>
      <div className="grid grid-cols-2 gap-2">
        <StepField name="Algorithm" look="small">
          <FieldSelect
            value={verification.algo ?? "sha256"}
            onChange={(e) => set({ algo: e.target.value as "sha1" | "sha256" })}
            className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
            style={verifyInputStyle}
          >
            <option value="sha256">SHA-256</option>
            <option value="sha1">SHA-1</option>
          </FieldSelect>
        </StepField>
        <StepField name="Encoding" look="small">
          <FieldSelect
            value={verification.format ?? "hex"}
            onChange={(e) => set({ format: e.target.value as "hex" | "base64" })}
            className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
            style={verifyInputStyle}
          >
            <option value="hex">hex</option>
            <option value="base64">base64</option>
          </FieldSelect>
        </StepField>
      </div>
      <StepField name="Prefix (optional)" look="small">
        <FieldInput
          value={verification.prefix ?? ""}
          onChange={(e) => set({ prefix: e.target.value })}
          placeholder="e.g. sha256="
          className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
          style={verifyInputStyle}
        />
      </StepField>
    </div>
  );
}

/**
 * "Sample event" on the trigger node itself; the payload lands in the same trigger sample every
 * `.field` picker reads. Kind decides the capture affordances.
 */
function TriggerSampleSection({
  kind,
  exampleEvent,
  event,
  given,
  onSample,
  onClear,
}: {
  kind: TriggerKind;
  /** A provider-shaped example payload (SDK-authored `sample`, or the schedule's own shape). */
  exampleEvent?: unknown;
  event: unknown;
  /** Whether the person gave `event`; else it came with their last run. */
  given: boolean;
  onSample: (payload: unknown) => void;
  onClear: () => void;
}) {
  // A run by hand carries an empty one, which has no field to pick.
  const captured = holdsData(event);
  const waitsForUse = canStartARun(event) && !given && kind !== "schedule";
  return (
    <div className="rounded-md p-2.5 space-y-1.5" style={{ border: "1px solid var(--orchestr-line)" }} data-testid="trigger-sample-section">
      <span className="block text-[11px] font-medium" style={{ color: "var(--orchestr-ink)" }}>
        Sample event
      </span>
      {captured ? (
        <div
          ref={leaveFocusAround}
          className="flex items-center gap-1.5 text-[10px]"
          style={{ color: "var(--orchestr-ink-muted)" }}
          data-testid="trigger-sample-chip"
        >
          <Check size={11} style={{ color: "var(--orchestr-success)" }} className="shrink-0" />
          <span className="min-w-0 wrap-anywhere">{sampleSaid(kind, given, event)}</span>
          {waitsForUse && (
            <button
              ref={leaveFocusAround}
              type="button"
              onClick={() => onSample(event)}
              className="ml-auto shrink-0 bg-transparent border-none cursor-pointer underline underline-offset-2 p-0"
              style={{ color: "var(--orchestr-ink)" }}
            >
              Use for Run
            </button>
          )}
          <button
            type="button"
            onClick={onClear}
            className={`${waitsForUse ? "" : "ml-auto"} shrink-0 bg-transparent border-none cursor-pointer underline underline-offset-2 p-0`}
            style={{ color: "var(--orchestr-ink-subtle)" }}
            data-testid="trigger-sample-clear"
          >
            Clear
          </button>
        </div>
      ) : (
        <p className="text-[10px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Load what this trigger sends, so later steps can pick real fields instead of guessing paths.
        </p>
      )}
      {exampleEvent !== undefined && (
        <div>
          <button
            type="button"
            onClick={() => onSample(exampleEvent)}
            className="text-[11px] px-2 py-1 rounded-lg cursor-pointer"
            style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink)" }}
            data-testid="trigger-sample-example"
          >
            Load the example event
          </button>
          <p className="text-[9px] m-0 mt-0.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
            An example of this trigger&apos;s payload — a real delivery can vary.
          </p>
        </div>
      )}
      {kind !== "schedule" && (
        // -mx-3 rejoins TriggerCatch's own px-3 gutter to this card's padding.
        <div className="-mx-3">
          <TriggerCatch onSample={onSample} pasteOnly={kind !== "webhook"} />
        </div>
      )}
    </div>
  );
}

/** Whose event the trigger holds, and what starts with it. */
function sampleSaid(kind: TriggerKind, given: boolean, event: unknown): string {
  if (kind === "schedule" || !canStartARun(event)) return "Sample loaded — later steps can pick its fields.";
  if (given) return "Your sample. Run, Dry run and step tests use it.";
  const person = personIn(event);
  return `From your last run${person ? ` (${person})` : ""}. Only step tests use it.`;
}

/** Soft 5-field shape check for a cron expression — the service parses for real at promote. */
function cronLooksMalformed(cron: string): boolean {
  return cron.trim() !== "" && !/^\S+(\s+\S+){4}$/.test(cron.trim());
}

/** The browser's IANA zone list for the cron timezone picker (fallbacks kept tiny). */
function timezoneChoices(): string[] {
  try {
    if (typeof Intl.supportedValuesOf === "function") return Intl.supportedValuesOf("timeZone");
  } catch {
    // very old runtime — fall through
  }
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return local && local !== "UTC" ? ["UTC", local] : ["UTC"];
}

/**
 * Schedule trigger config. The engine takes exactly one of `interval_minutes` | `cron` plus an IANA
 * `timezone`, so the mode select keeps exactly-one-of true by dropping the other mode's params.
 */
/** A parameter value read back as an object map, never an array or a scalar. */
function paramsObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** One argument this workflow declares; the shape the service's `inputsOf` parses. */
interface ToolInputRow {
  name: string;
  type: "string" | "number" | "boolean" | "object";
  description: string;
  required: boolean;
}

function toolInputRows(raw: unknown): ToolInputRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (entry === null || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const type = typeof row.type === "string" ? row.type : "string";
    return [
      {
        name: typeof row.name === "string" ? row.name : "",
        type: (["string", "number", "boolean", "object"].includes(type) ? type : "string") as ToolInputRow["type"],
        description: typeof row.description === "string" ? row.description : "",
        required: row.required === true,
      },
    ];
  });
}

/**
 * What this workflow tells callers about running it. Name and description
 * are load-bearing, not decoration: a caller picks this workflow on the description alone, and one
 * without both is withheld rather than offered — so the panel says so instead of failing later.
 */
function ToolTriggerConfig({
  params,
  setParam,
  fallbackName,
}: {
  params: Record<string, unknown>;
  setParam: (key: string, value: unknown) => void;
  fallbackName: string;
}) {
  const toolName = typeof params.tool_name === "string" ? params.tool_name : "";
  const description = typeof params.description === "string" ? params.description : "";
  const inputs = toolInputRows(params.inputs);
  const setInputs = (next: ToolInputRow[]) => setParam("inputs", next);
  const patchInput = (index: number, patch: Partial<ToolInputRow>) =>
    setInputs(inputs.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  const fieldStyle = {
    background: "var(--orchestr-surface-raised)",
    border: "1px solid var(--orchestr-line-strong)",
    color: "var(--orchestr-ink)",
  };

  return (
    <div className="space-y-2.5" data-testid="tool-trigger-config">
      <p className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
        Other workflows and AI agents can run this one and use its result. It never fires on its own.
      </p>

      <StepField name="Name callers see">
        <FieldInput
          value={toolName}
          onChange={(e) => setParam("tool_name", e.target.value)}
          placeholder={fallbackName || "summarize_ticket"}
          className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
          style={fieldStyle}
          data-testid="tool-trigger-name"
        />
      </StepField>

      <StepField name="What it does">
        <FieldTextarea
          value={description}
          onChange={(e) => setParam("description", e.target.value)}
          rows={2}
          placeholder="Summarizes a support ticket and returns the key points."
          className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none resize-y"
          style={fieldStyle}
          data-testid="tool-trigger-description"
        />
        {!description.trim() && (
          <FieldNote className="text-[11px] mt-1 m-0" style={{ color: "var(--orchestr-warning)" }}>
            Needed before anything can call this workflow — it is how a caller knows what it&apos;s for.
          </FieldNote>
        )}
      </StepField>

      <div>
        <div className="flex items-center justify-between mb-1">
          <div className="text-[11px]" style={{ color: "var(--orchestr-ink-muted)" }}>
            What callers send
          </div>
          <button
            onClick={() => setInputs([...inputs, { name: "", type: "string", description: "", required: false }])}
            className="flex items-center gap-1 text-[11px] bg-transparent border-none cursor-pointer p-0"
            style={{ color: "var(--orchestr-accent)" }}
            data-testid="tool-trigger-add-input"
          >
            <Plus size={11} /> Add
          </button>
        </div>

        {inputs.length === 0 ? (
          <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Nothing declared — callers may send anything, and this workflow reads it as{" "}
            <code>{"{{trigger.<field>}}"}</code>.
          </p>
        ) : (
          <div className="space-y-1.5">
            {inputs.map((row, i) => (
              <div
                key={i}
                role="group"
                aria-label={`Input ${i + 1}`}
                className="rounded-md border p-1.5 space-y-1.5"
                style={{ borderColor: "var(--orchestr-line)" }}
              >
                <div className="flex items-center gap-1.5">
                  <input
                    value={row.name}
                    onChange={(e) => patchInput(i, { name: e.target.value })}
                    placeholder="field name"
                    aria-label={`Input ${i + 1} name`}
                    className="flex-1 min-w-0 rounded px-2 py-1 text-[12px] outline-none font-mono"
                    style={fieldStyle}
                  />
                  <select
                    value={row.type}
                    onChange={(e) => patchInput(i, { type: e.target.value as ToolInputRow["type"] })}
                    aria-label={`Input ${i + 1} type`}
                    className="rounded px-1.5 py-1 text-[12px] outline-none"
                    style={fieldStyle}
                  >
                    <option value="string">Text</option>
                    <option value="number">Number</option>
                    <option value="boolean">Yes / no</option>
                    <option value="object">Object</option>
                  </select>
                  <button
                    onClick={() => setInputs(inputs.filter((_, j) => j !== i))}
                    aria-label={`Remove input ${i + 1}`}
                    className="bg-transparent border-none cursor-pointer p-1 shrink-0"
                    style={{ color: "var(--orchestr-ink-subtle)" }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
                <input
                  value={row.description}
                  onChange={(e) => patchInput(i, { description: e.target.value })}
                  placeholder="what this field is for"
                  aria-label={`Input ${i + 1} description`}
                  className="w-full rounded px-2 py-1 text-[12px] outline-none"
                  style={fieldStyle}
                />
                <label className="flex items-center gap-1.5 text-[11px]" style={{ color: "var(--orchestr-ink-muted)" }}>
                  <input
                    type="checkbox"
                    checked={row.required}
                    onChange={(e) => patchInput(i, { required: e.target.checked })}
                  />
                  Required
                </label>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

type Repeats = "interval" | "daily" | "weekly" | "cron";

const SCHEDULE_FIELD_STYLE: CSSProperties = {
  background: "var(--orchestr-surface-raised)",
  border: "1px solid var(--orchestr-line-strong)",
  color: "var(--orchestr-ink)",
};

/** The days a weekly schedule runs on; the last one left can't be taken out. */
function WeekdayPicker({ days, onChange }: { days: number[]; onChange: (days: number[]) => void }) {
  return (
    <div role="group" aria-label="Days" className="grid grid-cols-7 gap-1">
      {WEEK.map((day) => {
        const on = days.includes(day);
        return (
          <button
            key={day}
            type="button"
            aria-label={dayName(day)}
            aria-pressed={on}
            aria-disabled={on && days.length === 1}
            title={on && days.length === 1 ? "It needs at least one day" : dayName(day)}
            onClick={() => {
              const next = on ? days.filter((d) => d !== day) : [...days, day];
              if (next.length > 0) onChange(next);
            }}
            className="h-8 rounded-md text-[11px] font-medium cursor-pointer"
            style={{
              background: on ? "var(--orchestr-ink)" : "var(--orchestr-surface-raised)",
              border: `1px solid ${on ? "var(--orchestr-ink)" : "var(--orchestr-line-strong)"}`,
              color: on ? "var(--orchestr-surface-card)" : "var(--orchestr-ink-muted)",
            }}
          >
            {dayName(day).slice(0, 2)}
          </button>
        );
      })}
    </div>
  );
}

function ScheduleTriggerConfig({
  params,
  setParams,
}: {
  params: Record<string, unknown>;
  /** Replaces the schedule's own keys atomically (mode switches drop the other mode's params). */
  setParams: (patch: {
    interval_minutes?: number;
    cron?: string;
    timezone?: string;
  }) => void;
}) {
  const cronValue = typeof params.cron === "string" ? params.cron : "";
  const dayTime = dayTimeOf(cronValue);
  // Held once somebody asks for the cron or types in it, so what they type can't turn the form into another.
  const [asCron, setAsCron] = useState(false);
  // Keyed on the `cron` KEY's presence, so clearing the text mid-edit can't flip the panel.
  const repeats: Repeats =
    params.cron === undefined ? "interval" : asCron || !dayTime ? "cron" : dayTime.days ? "weekly" : "daily";
  const intervalMinutes = Number(params.interval_minutes ?? 15);
  // Display must mirror what RUNS: an absent timezone means the engine fires in UTC, so show UTC
  // rather than the browser zone (which is only the default committed on switching into a clock time).
  const timezone = typeof params.timezone === "string" && params.timezone ? params.timezone : "UTC";
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  // The other mode's last values, remembered in the handler (never during render).
  const [remembered, setRemembered] = useState<{ interval: number; cron: string; days: number[] }>({
    interval: 15,
    cron: "",
    days: [1],
  });

  const zones = useMemo(() => timezoneChoices(), []);
  const movesItsClocks = useMemo(() => clocksChange(timezone), [timezone]);
  const malformed = cronLooksMalformed(cronValue);

  const setCron = (cron: string) => setParams({ cron, timezone });
  const choose = (next: Repeats) => {
    setAsCron(next === "cron");
    if (next === "interval") {
      setRemembered((r) => ({ ...r, cron: cronValue }));
      setParams({ interval_minutes: Math.max(1, remembered.interval || 15) });
      return;
    }
    const fromInterval = params.cron === undefined;
    if (fromInterval) setRemembered((r) => ({ ...r, interval: intervalMinutes }));
    const cron = fromInterval ? remembered.cron : cronValue;
    const { time, days } = dayTimeOf(cron) ?? { time: "09:00", days: null };
    if (days) setRemembered((r) => ({ ...r, days }));
    const written: Record<typeof next, string> = {
      cron,
      daily: cronOf({ time, days: null }),
      weekly: cronOf({ time, days: days ?? remembered.days }),
    };
    setParams({ cron: written[next], timezone: fromInterval ? browserZone : timezone });
  };

  return (
    <div className="space-y-2" data-testid="schedule-config">
      <StepField name="Repeats">
        <FieldSelect
          value={repeats}
          onChange={(e) => choose(e.target.value as Repeats)}
          className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
          style={SCHEDULE_FIELD_STYLE}
          data-testid="schedule-mode-select"
        >
          <option value="interval">Every few minutes</option>
          <option value="daily">Every day at</option>
          <option value="weekly">Every week on</option>
          <option value="cron">On a cron schedule</option>
        </FieldSelect>
      </StepField>

      {repeats === "interval" && (
        <StepField name="Run every (minutes)">
          <FieldInput
            type="number"
            min={1}
            value={intervalMinutes}
            onChange={(e) =>
              setParams({ interval_minutes: Math.max(1, Number(e.target.value) || 1) })
            }
            className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
            style={SCHEDULE_FIELD_STYLE}
          />
        </StepField>
      )}

      {repeats === "weekly" && dayTime?.days && (
        <WeekdayPicker days={dayTime.days} onChange={(days) => setCron(cronOf({ ...dayTime, days }))} />
      )}

      {(repeats === "daily" || repeats === "weekly") && dayTime && (
        <StepField name="Time">
          <FieldInput
            type="time"
            value={dayTime.time}
            // Empty while a part of it is being typed over.
            onChange={(e) => e.target.value && setCron(cronOf({ ...dayTime, time: e.target.value }))}
            className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
            style={SCHEDULE_FIELD_STYLE}
          />
        </StepField>
      )}

      {repeats === "cron" && (
        <StepField name="Cron expression">
          <FieldInput
            type="text"
            value={cronValue}
            onChange={(e) => {
              setAsCron(true);
              setCron(e.target.value);
            }}
            placeholder="0 9 * * 1-5"
            className="w-full rounded-md px-2 py-1.5 text-[12px] font-mono outline-none"
            style={{
              ...SCHEDULE_FIELD_STYLE,
              border: `1px solid ${malformed ? "var(--orchestr-danger)" : "var(--orchestr-line-strong)"}`,
            }}
            data-testid="schedule-cron-input"
          />
          <FieldNote
            className="text-[10px] m-0 mt-1 leading-snug"
            style={{ color: malformed ? "var(--orchestr-warning)" : "var(--orchestr-ink-subtle)" }}
          >
            {malformed
              ? "A cron has 5 fields: minute hour day-of-month month day-of-week."
              : (
                  <>
                    5 fields: minute hour day-of-month month day-of-week —{" "}
                    <span className="font-mono">0 9 * * 1-5</span>{" "}is weekdays at 9:00 AM.
                  </>
                )}
          </FieldNote>
        </StepField>
      )}

      {repeats !== "interval" && (
        <StepField name="Timezone">
          <FieldSelect
            value={timezone}
            onChange={(e) => setParams({ cron: cronValue, timezone: e.target.value })}
            className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
            style={SCHEDULE_FIELD_STYLE}
            data-testid="schedule-timezone-select"
          >
            {!zones.includes(timezone) && <option value={timezone}>{timezone}</option>}
            {zones.map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </FieldSelect>
          {movesItsClocks && (
            <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
              Keeps this time when the clocks change.
            </FieldNote>
          )}
        </StepField>
      )}

      <p className="text-[10px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
        It runs by itself once this version is live.
      </p>
    </div>
  );
}

/**
 * Props + connection for an app/polling trigger, driven by its catalog schema through the same
 * control family actions get. An activation RUNS AS production's slot (there is no pool fallback),
 * so that is what's shown; with no slot, a single matching account only powers the pickers.
 */
function AppTriggerConfig({
  entry,
  params,
  setParam,
}: {
  entry: TriggerCatalogEntry | null;
  params: Record<string, unknown>;
  setParam: (key: string, value: unknown) => void;
}) {
  const needsConnection = entry?.auth === "connection";
  const app = entry?.type.includes(".") ? entry.type.split(".")[0] : undefined;
  // Production's slot for this app, plus a single-match fallback that can at least power the pickers.
  const [slot, setSlot] = useState<EnvironmentSlot | null | undefined>(undefined); // undefined = loading
  const [fallbackConn, setFallbackConn] = useState<Connection | null>(null);
  useEffect(() => {
    if (!needsConnection || !app) return;
    let cancelled = false;
    void (async () => {
      let found: EnvironmentSlot | null = null;
      try {
        const { environments } = await listEnvironments();
        found = environments.find((e) => e.is_prod)?.slots.find((s) => s.app === app) ?? null;
      } catch {
        found = null; // env list unavailable — behave as "no slot known"
      }
      if (cancelled) return;
      setSlot(found);
      if (found) return;
      try {
        const { connections } = await api.listConnections();
        const strict = matchingConnections(activeConnections(connections), app);
        if (!cancelled && strict.length === 1) setFallbackConn(strict[0]);
      } catch {
        // No fallback: the pickers degrade to text and the hint explains why.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [needsConnection, app]);
  const pickerConnectionId = slot?.connection_id ?? fallbackConn?.id;

  if (!entry) {
    return (
      <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
        This trigger is set. It starts runs once a version with it is published.
      </p>
    );
  }
  const fields = Object.entries(entry.parameters ?? {});
  return (
    <div className="space-y-2">
      {entry.description && (
        <p className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {withoutAddresses(entry.description)}
        </p>
      )}
      {needsConnection &&
        (slot ? (
          <p
            className="text-[10.5px] rounded-md px-2 py-1.5"
            style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
            data-testid="trigger-slot-connection"
          >
            Runs as <span style={{ color: "var(--orchestr-ink)" }}>{connectionName(connectionInSlot(slot)) ?? appDisplayName(app ?? "")}</span>{" "}
            — the {appDisplayName(app ?? "")} account for production. Change it under{" "}
            <Link href="/integrations" target="_blank" className="underline">
              Integrations
            </Link>
            .
          </p>
        ) : slot === null ? (
          <p
            className="text-[10.5px] rounded-md px-2 py-1.5 flex items-start gap-1"
            style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-warning)" }}
            data-testid="trigger-slot-missing"
          >
            <AlertTriangle size={11} className="shrink-0 mt-[1px]" />
            <span>
              Production has no {appDisplayName(app ?? "")}
              {" account yet — this trigger can't go live until one is assigned under "}
              <Link href="/integrations" target="_blank" className="underline" style={{ color: "inherit" }}>
                Integrations
              </Link>
              .
              {fallbackConn ? (
                <span style={{ color: "var(--orchestr-ink-muted)" }}>
                  {" "}
                  Pickers below use your {connectionLabel(fallbackConn)} account meanwhile.
                </span>
              ) : null}
            </span>
          </p>
        ) : null)}
      {fields.map(([key, spec]) => {
        const t = (spec?.type ?? "").toUpperCase();
        if (t === "MARKDOWN") {
          return spec?.description ? (
            <p
              key={key}
              className="text-[11px] p-2 rounded-lg leading-relaxed whitespace-pre-line"
              style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
            >
              {withoutLinks(spec.description).replace(/\*\*/g, "").trim()}
            </p>
          ) : null;
        }
        const val = params[key];
        const fieldStyle = {
          background: "var(--orchestr-surface-raised)",
          border: "1px solid var(--orchestr-line-strong)",
          color: "var(--orchestr-ink)",
        };
        const isMulti = MULTI_KINDS.has(t);
        const staticOptions =
          Array.isArray(spec?.options) && spec.options.length > 0 ? toOptions(spec.options) : null;
        const plainText = (
          <FieldInput
            type="text"
            value={val === undefined || val === null ? "" : String(val)}
            onChange={(e) => setParam(key, e.target.value)}
            className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
            style={fieldStyle}
          />
        );
        return (
          <StepField key={key} name={fieldName(key, spec)} required={spec?.required}>
            {t === "BOOLEAN" || t === "CHECKBOX" ? (
              <FieldInput
                type="checkbox"
                checked={Boolean(val)}
                onChange={(e) => setParam(key, e.target.checked)}
              />
            ) : staticOptions ? (
              <SelectField
                options={staticOptions}
                value={val}
                multiple={isMulti}
                onChange={(v) => setParam(key, v)}
              />
            ) : LIST_FIELD_KINDS.has(t) ? (
              <DynamicOptionsField
                nodeType={entry.type}
                prop={key}
                value={val}
                connectionId={pickerConnectionId}
                multiple={isMulti}
                onChange={(v) => setParam(key, v)}
                fallback={plainText}
                connectionHint={
                  needsConnection && !pickerConnectionId
                    ? `Assign an account for ${appDisplayName(app ?? "")} to production (or connect one) to pick from a list instead of typing an id.`
                    : undefined
                }
              />
            ) : t === "NUMBER" || t === "INTEGER" ? (
              <FieldInput
                type="number"
                // Whole-unit spinner for an INTEGER; free step for a NUMBER.
                step={t === "INTEGER" ? 1 : undefined}
                value={val === undefined || val === null ? "" : Number(val)}
                onChange={(e) => setParam(key, e.target.value === "" ? undefined : Number(e.target.value))}
                className="w-full rounded-md px-2 py-1.5 text-[12px] outline-none"
                style={fieldStyle}
              />
            ) : t === "ARRAY" || t === "OBJECT" || t === "JSON" ? (
              <JsonParamField
                key={`json:${entry.type}:${key}`}
                value={val}
                kind={t}
                items={spec?.items}
                onChange={(v) => setParam(key, v)}
                prop={key}
                background="var(--orchestr-surface-raised)"
                restBorder="var(--orchestr-line-strong)"
              />
            ) : (
              plainText
            )}
            {spec?.required && isFieldEmpty(val) && (
              <FieldNote className="text-[10px] m-0 mt-1" style={{ color: "var(--orchestr-warning)" }}>
                Required
              </FieldNote>
            )}
            {saysMore(spec, key) && (
              <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
                {withoutLinks(spec?.description ?? "")}
              </FieldNote>
            )}
          </StepField>
        );
      })}
      <p className="text-[10px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
        Starts runs once a version with this trigger is published.
      </p>
    </div>
  );
}

/** One Switch case — the SAME `{left, op, right}` condition shape `orchestr:if` carries. */
interface SwitchCase {
  left: string;
  op: string;
  right: string;
}

/** Coerce a stored `cases` array to editable `{left, op, right}` rows (string fields, op default eq). */
function normalizeCases(raw: unknown): SwitchCase[] {
  if (!Array.isArray(raw)) return [];
  const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
  return raw.map((c) => {
    const o = (c !== null && typeof c === "object" ? c : {}) as Record<string, unknown>;
    return { left: str(o.left), op: typeof o.op === "string" ? o.op : "eq", right: str(o.right) };
  });
}

const CASE_OP_SELECT_STYLE = {
  background: "var(--orchestr-field)",
  border: "1px solid var(--orchestr-line)",
  color: "var(--orchestr-ink)",
} as const;

/**
 * Switch case-list editor: an ordered list of N routes plus a fixed default, reusing IF's left/op/
 * right controls. Case `i` is output `i` (handle `p{i}`), and add/remove must go through the store's
 * `addSwitchCase` / `removeSwitchCase` so the output wires get re-mapped with the cases.
 */
function SwitchCasesEditor({
  cases,
  onCasesChange,
  onAddCase,
  onRemoveCase,
  upstream,
  samples,
  onTriggerSample,
}: {
  cases: SwitchCase[];
  onCasesChange: (cases: SwitchCase[]) => void;
  onAddCase: () => void;
  onRemoveCase: (index: number) => void;
  upstream: UpstreamStep[];
  samples: Record<string, unknown>;
  onTriggerSample: (payload: unknown) => void;
}) {
  const setCase = (index: number, patch: Partial<SwitchCase>) =>
    onCasesChange(cases.map((c, i) => (i === index ? { ...c, ...patch } : c)));

  return (
    <div className="space-y-2" data-testid="switch-cases-editor">
      <div className="block text-[11px]" style={{ color: "var(--orchestr-ink-muted)" }}>
        Cases
      </div>
      <p className="text-[10px] m-0 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
        Checked top to bottom — the flow leaves on the first case that matches, else on the default. Each
        case is one output on the node; wire it from the matching handle.
      </p>

      {cases.length === 0 && (
        <p className="text-[10px] m-0" style={{ color: "var(--orchestr-warning)" }}>
          Add at least one case to route on.
        </p>
      )}

      {cases.map((c, i) => {
        const noRight = opDropsRight(c.op);
        return (
          <div
            key={i}
            role="group"
            aria-label={`Case ${i + 1}`}
            className="rounded-lg p-2 space-y-1.5"
            style={{ border: "1px solid var(--orchestr-line)", background: "var(--orchestr-field)" }}
            data-testid={`switch-case-${i}`}
          >
            <div className="flex items-center justify-between">
              <span className="text-[10.5px] font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
                Case {i + 1}
                <span style={{ color: "var(--orchestr-ink-subtle)" }}> · output {i + 1}</span>
              </span>
              {/* Removable only past one case: the engine needs a non-empty list. */}
              {cases.length > 1 && (
                <button
                  type="button"
                  onClick={() => onRemoveCase(i)}
                  aria-label={`Remove case ${i + 1}`}
                  title={`Remove case ${i + 1}`}
                  className="bg-transparent border-none p-0 cursor-pointer"
                  style={{ color: "var(--orchestr-ink-subtle)" }}
                  data-testid={`switch-remove-case-${i}`}
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>

            <StepField name="Left" look="inner">
              <ReferenceTextInput
                value={c.left}
                onChange={(v) => setCase(i, { left: v })}
                upstream={upstream}
                samples={samples}
                onTriggerSample={onTriggerSample}
              />
            </StepField>

            <StepField name="Operator" look="inner">
              <FieldSelect
                value={c.op}
                onChange={(e) => setCase(i, { op: e.target.value })}
                className="w-full h-8 px-2 rounded-lg text-[12px] outline-none"
                style={CASE_OP_SELECT_STYLE}
              >
                {IF_OPS.map((op) => (
                  <option key={op} value={op}>
                    {opLabel(op)}
                  </option>
                ))}
              </FieldSelect>
            </StepField>

            {/* The engine drops `right` for truthy/falsy; the stored value survives a switch back. */}
            {!noRight && (
              <StepField name="Right" look="inner">
                <ReferenceTextInput
                  value={c.right}
                  onChange={(v) => setCase(i, { right: v })}
                  upstream={upstream}
                  samples={samples}
                  onTriggerSample={onTriggerSample}
                />
              </StepField>
            )}
          </div>
        );
      })}

      <button
        type="button"
        onClick={onAddCase}
        className="w-full h-8 flex items-center justify-center gap-1.5 rounded-lg text-[12px] cursor-pointer"
        style={{
          background: "var(--orchestr-accent-tint)",
          border: "1px solid var(--orchestr-line)",
          color: "var(--orchestr-ink)",
        }}
        data-testid="switch-add-case"
      >
        <Plus size={12} /> Add case
      </button>

      {/* Read-only row so the trailing handle reads as the default, not an orphan. */}
      <div
        className="rounded-lg p-2 flex flex-col gap-0.5"
        style={{ border: "1px dashed var(--orchestr-line)", background: "rgba(0,0,0,0.08)" }}
        data-testid="switch-default-row"
      >
        <span className="text-[10.5px] font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
          Default
          <span style={{ color: "var(--orchestr-ink-subtle)" }}> · output {cases.length + 1}</span>
        </span>
        <span className="text-[10px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Runs when no case matches — wire it from the last handle on the step.
        </span>
      </div>
    </div>
  );
}

/**
 * IF node editor: the same left/op/right condition block Switch cases and the Loop while-condition
 * use, plus the then/else routing legend. `right` hides for the unary ops but its value is kept.
 */
function IfEditor({
  left,
  op,
  right,
  onChange,
  upstream,
  samples,
  onTriggerSample,
}: {
  left: string;
  op: string;
  right: string;
  onChange: (patch: Partial<SwitchCase>) => void;
  upstream: UpstreamStep[];
  samples: Record<string, unknown>;
  onTriggerSample: (payload: unknown) => void;
}) {
  const noRight = opDropsRight(op);
  return (
    <div className="space-y-2" data-testid="if-editor">
      <div
        role="group"
        aria-label="If"
        className="rounded-lg p-2 space-y-1.5"
        style={{ border: "1px solid var(--orchestr-line)", background: "var(--orchestr-field)" }}
      >
        <span className="text-[10.5px] font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
          If
        </span>
        <StepField name="Left" look="inner">
          <ReferenceTextInput
            value={left}
            onChange={(v) => onChange({ left: v })}
            upstream={upstream}
            samples={samples}
            onTriggerSample={onTriggerSample}
          />
          {isFieldEmpty(left) && (
            <FieldNote className="text-[10px] m-0 mt-1" style={{ color: "var(--orchestr-warning)" }}>
              Set the value this condition tests.
            </FieldNote>
          )}
        </StepField>
        <StepField name="Operator" look="inner">
          <FieldSelect
            value={op}
            onChange={(e) => onChange({ op: e.target.value })}
            className="w-full h-8 px-2 rounded-lg text-[12px] outline-none"
            style={CASE_OP_SELECT_STYLE}
          >
            {IF_OPS.map((o) => (
              <option key={o} value={o}>
                {opLabel(o)}
              </option>
            ))}
          </FieldSelect>
        </StepField>
        {!noRight && (
          <StepField name="Right" look="inner">
            <ReferenceTextInput
              value={right}
              onChange={(v) => onChange({ right: v })}
              upstream={upstream}
              samples={samples}
              onTriggerSample={onTriggerSample}
            />
          </StepField>
        )}
      </div>

      {/* Routing legend; the wording must match the canvas handle names. */}
      <p
        className="text-[11px] m-0 p-2 rounded-lg leading-relaxed"
        style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
      >
        When the condition holds, the flow leaves on <strong>then</strong> (the first output); otherwise
        it leaves on <strong>else</strong> (the second). Wire each from its handle on the step.
      </p>
    </div>
  );
}

/** What fills the list of a step's fields where a Code step has none to offer. */
function howToListFields(s: UpstreamStep): string {
  if (s.triggerKind === "manual") return "Started by hand, it brings no data.";
  if (s.isTrigger) return "Open that step and load a sample event to list its fields.";
  if (s.sample !== undefined) return "What it gave has no fields.";
  return s.testable ? "Test that step to list its fields." : "Run the workflow once to list its fields.";
}

/**
 * The Code node's in-scope data map: every upstream step as the exact token the snippet reads it by
 * (`trigger` or `steps.<id>`), with its sampled paths, then the variables. Click copies — an insert would fight the caret.
 */
function CodeUpstreamRefs({ upstream }: { upstream: UpstreamStep[] }) {
  const [copied, setCopied] = useState<string | null>(null);
  const variables = useStepVariables((s) => s.variables) ?? [];
  if (upstream.length + variables.length === 0) return null;
  const tokenFor = (s: UpstreamStep, keys: string[] = []): string =>
    s.isTrigger ? `trigger${codePath(keys)}` : `steps${codePath([s.refKey, ...keys])}`;
  const copy = (token: string) => {
    void navigator.clipboard.writeText(token).then(() => {
      setCopied(token);
      setTimeout(() => setCopied(null), 1500);
    });
  };
  const FIELD_CAP = 8;
  return (
    <div data-testid="code-upstream-refs">
      <div className="block text-[11px] mb-1" style={{ color: "var(--orchestr-ink-muted)" }}>
        What your code can read
      </div>
      <div
        className="rounded-lg px-2 py-1.5 space-y-1"
        style={{ border: "1px solid var(--orchestr-line)", background: "var(--orchestr-field)" }}
      >
        {upstream.map((s) => {
          const fields = sampleFields(s.sample, FIELD_CAP);
          return (
            <div key={s.id} className="min-w-0">
              <button
                type="button"
                onClick={() => copy(tokenFor(s))}
                title={`Copy ${tokenFor(s)}`}
                className="max-w-full flex items-baseline gap-1.5 bg-transparent border-none p-0 cursor-pointer"
              >
                <span className="text-[10.5px] font-mono truncate" style={{ color: "var(--orchestr-ink)" }}>
                  {tokenFor(s)}
                </span>
                <span className="text-[9px] shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                  {copied === tokenFor(s) ? "copied" : s.isTrigger ? "what started the run" : s.name}
                </span>
              </button>
              {fields.length > 0 ? (
                <div className="pl-2 flex flex-wrap gap-x-2">
                  {fields.map((f) => (
                    <button
                      key={codePath(f.keys)}
                      type="button"
                      onClick={() => copy(tokenFor(s, f.keys))}
                      title={`Copy ${tokenFor(s, f.keys)} — ${previewValue(f.value)}`}
                      className="bg-transparent border-none p-0 cursor-pointer text-[9.5px] font-mono"
                      style={{ color: copied === tokenFor(s, f.keys) ? "var(--orchestr-ink)" : "var(--orchestr-ink-subtle)" }}
                    >
                      {codePath(f.keys)}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="pl-2 text-[9px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                  {howToListFields(s)}
                </p>
              )}
            </div>
          );
        })}
        {variables.length > 0 && <CodeVariables variables={variables} copied={copied} onCopy={copy} />}
      </div>
      <p className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
        Click one to copy it.
      </p>
    </div>
  );
}

const DOCS_CODE = `${DOCS_URL}/build/steps/#writing-code`;

function CodeNodeEditor({
  nodeId,
  language,
  languageSpec,
  languagesLoaded,
  code,
  onLanguageChange,
  onCodeChange,
  upstream,
}: {
  nodeId: string;
  /** The stored `language`, as it is: absent, null, a runnable one, or one the sandbox does not run. */
  language: unknown;
  /** The served schema of `language`: its options and its default. */
  languageSpec: NodeParamSchema | undefined;
  languagesLoaded: boolean;
  code: string;
  onLanguageChange: (language: unknown) => void;
  onCodeChange: (code: string) => void;
  upstream: UpstreamStep[];
}) {
  const options = toOptions(languageSpec?.options ?? []);
  const shown = language === undefined || language === null ? (languageSpec?.default ?? null) : language;
  // A value that isn't a plain name (an empty string, a number) shows as written, so it never reads as blank.
  const label = typeof shown === "string" && /^[\w.-]+$/.test(shown) ? shown : JSON.stringify(shown);
  const known = options.some((o) => o.value === shown);
  const unsupported = options.length > 0 && shown !== null && !known;
  const unreadable = languagesLoaded && options.length === 0;
  return (
    <div className="space-y-2" data-testid="code-node-editor">
      <StepField name="Language">
        <FieldSelect
          value={known ? String(shown) : unsupported ? UNSUPPORTED_LANGUAGE : ""}
          onChange={(e) => {
            const picked = options.find((o) => String(o.value) === e.target.value);
            if (picked) onLanguageChange(picked.value);
          }}
          disabled={options.length === 0}
          className="w-full h-8 px-2 rounded-lg text-[12px] outline-none"
          style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink)" }}
          data-testid="code-language-select"
        >
          {!known && !unsupported && (
            <option value="" disabled style={OPTION_STYLE}>
              {!languagesLoaded ? "Loading languages…" : shown === null ? "Choose a language" : label}
            </option>
          )}
          {unsupported && (
            <option value={UNSUPPORTED_LANGUAGE} disabled style={OPTION_STYLE}>
              {`${label} (not supported)`}
            </option>
          )}
          {options.map((o) => (
            <option key={String(o.value)} value={String(o.value)} style={OPTION_STYLE}>
              {o.label}
            </option>
          ))}
        </FieldSelect>
        {unsupported && (
          <FieldNote className="text-[10px] m-0 mt-1" style={{ color: "var(--orchestr-warning)" }}>
            {`This step won't save or run in this language — pick ${options.map((o) => o.label).join(" or ")}.`}
          </FieldNote>
        )}
        {unreadable && (
          <FieldNote className="text-[10px] m-0 mt-1" style={{ color: "var(--orchestr-warning)" }}>
            Couldn&apos;t load the languages — close this step and open it again to retry.
          </FieldNote>
        )}
      </StepField>

      <CodeUpstreamRefs upstream={upstream} />

      <StepField name="Code" required>
        <CodeMirrorEditor
          value={code}
          language={shown === "ts" ? "ts" : "js"}
          onChange={onCodeChange}
        />
        {isFieldEmpty(code) && (
          <FieldNote className="text-[10px] m-0 mt-1" style={{ color: "var(--orchestr-warning)" }}>
            Required
          </FieldNote>
        )}
      </StepField>

      <p
        className="text-[11px] m-0 p-2 rounded-lg leading-relaxed"
        style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
      >
        Later steps read what you <span className="font-mono">return</span> as{" "}
        <span className="font-mono">{`{{${nodeId}.…}}`}</span>. <span className="font-mono">await</span> works. No network, no
        files, 5 seconds at most.{" "}
        <a href={DOCS_CODE} target="_blank" rel="noreferrer noopener" className="underline" style={{ color: "var(--orchestr-ink)" }}>
          More about code
        </a>
      </p>
    </div>
  );
}

/** Coerce a stored loop `condition` to an editable `{left, op, right}` (op default eq). */
function normalizeCondition(raw: unknown): SwitchCase {
  const str = (v: unknown): string =>
    typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
  const o = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { left: str(o.left), op: typeof o.op === "string" ? o.op : "eq", right: str(o.right) };
}

/**
 * Loop node editor: `items` iterates a collection, `while` repeats do-while a condition
 * holds under a REQUIRED positive-integer `max_iterations`. Both modes stay two-port on the canvas.
 */
function LoopEditor({
  mode,
  items,
  itemVar,
  condition,
  maxIterations,
  onModeChange,
  onItemsChange,
  onItemVarChange,
  onConditionChange,
  onMaxIterationsChange,
  upstream,
  samples,
  onTriggerSample,
}: {
  mode: "items" | "while";
  items: string;
  itemVar: string;
  condition: SwitchCase;
  maxIterations: unknown;
  onModeChange: (mode: "items" | "while") => void;
  onItemsChange: (value: string) => void;
  onItemVarChange: (value: string) => void;
  onConditionChange: (condition: SwitchCase) => void;
  onMaxIterationsChange: (value: number | "") => void;
  upstream: UpstreamStep[];
  samples: Record<string, unknown>;
  onTriggerSample: (payload: unknown) => void;
}) {
  // The engine drops `right` for truthy/falsy, exactly as in the IF/Switch editors.
  const noRight = opDropsRight(condition.op);
  const problem = noListIn(items);
  // The cap is the infinite-loop guard; the service rejects anything that isn't a whole number ≥ 1.
  const capInvalid = !(
    typeof maxIterations === "number" && Number.isInteger(maxIterations) && maxIterations >= 1
  );

  return (
    <div className="space-y-2" data-testid="loop-editor">
      <StepField name="Mode">
        <FieldSelect
          value={mode}
          onChange={(e) => onModeChange(e.target.value === "while" ? "while" : "items")}
          className={FIELD_CLASS}
          style={FIELD_STYLE}
          data-testid="loop-mode-select"
        >
          <option value="items" style={OPTION_STYLE}>
            Over items
          </option>
          <option value="while" style={OPTION_STYLE}>
            While condition
          </option>
        </FieldSelect>
        <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {mode === "items"
            ? "Runs the body once per element of a collection."
            : "Repeats the body while a condition holds — always at least once."}
        </FieldNote>
      </StepField>

      {mode === "items" ? (
        <>
          <StepField name="Items" required>
            <ReferenceTextInput
              value={items}
              onChange={onItemsChange}
              json
              spelledOut={jsonIn(items.trim()) !== null}
              takesVariables={false}
              upstream={upstream}
              samples={samples}
              onTriggerSample={onTriggerSample}
            />
            {isFieldEmpty(items) && (
              <FieldNote className="text-[10px] m-0 mt-1" style={{ color: "var(--orchestr-warning)" }}>
                Required
              </FieldNote>
            )}
            {problem ? (
              <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-warning)" }} data-testid="loop-items-problem">
                {problem}
              </FieldNote>
            ) : (
              <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
                A list from an earlier step, such as <span className="font-mono">{`{{fetch_rows.rows}}`}</span>, or one you
                write as <span className="font-mono">{`["ana", "ben"]`}</span>.
              </FieldNote>
            )}
          </StepField>
          <StepField name="Item variable">
            {/* A bare identifier, not an expression, so no data-picker or value preview. */}
            <FieldInput
              type="text"
              value={itemVar}
              onChange={(e) => onItemVarChange(e.target.value)}
              placeholder="item"
              className={FIELD_CLASS}
              style={FIELD_STYLE}
            />
            <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
              Name bound to each element in the body (default <span className="font-mono">item</span>; the
              index is <span className="font-mono">&lt;var&gt;Index</span>).
            </FieldNote>
          </StepField>
        </>
      ) : (
        <>
          <div
            role="group"
            aria-label="Repeat while"
            className="rounded-lg p-2 space-y-1.5"
            style={{ border: "1px solid var(--orchestr-line)", background: "var(--orchestr-field)" }}
            data-testid="loop-condition"
          >
            <span className="text-[10.5px] font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
              Repeat while
            </span>
            <StepField name="Left" look="inner">
              <ReferenceTextInput
                value={condition.left}
                onChange={(v) => onConditionChange({ ...condition, left: v })}
                upstream={upstream}
                samples={samples}
                onTriggerSample={onTriggerSample}
              />
              {isFieldEmpty(condition.left) && (
                <FieldNote className="text-[10px] m-0 mt-1" style={{ color: "var(--orchestr-warning)" }}>
                  Set the condition the loop repeats while true.
                </FieldNote>
              )}
            </StepField>
            <StepField name="Operator" look="inner">
              <FieldSelect
                value={condition.op}
                onChange={(e) => onConditionChange({ ...condition, op: e.target.value })}
                className="w-full h-8 px-2 rounded-lg text-[12px] outline-none"
                style={CASE_OP_SELECT_STYLE}
              >
                {IF_OPS.map((op) => (
                  <option key={op} value={op}>
                    {opLabel(op)}
                  </option>
                ))}
              </FieldSelect>
            </StepField>
            {!noRight && (
              <StepField name="Right" look="inner">
                <ReferenceTextInput
                  value={condition.right}
                  onChange={(v) => onConditionChange({ ...condition, right: v })}
                  upstream={upstream}
                  samples={samples}
                  onTriggerSample={onTriggerSample}
                />
              </StepField>
            )}
          </div>

          <StepField name="Max iterations" required>
            <FieldInput
              type="number"
              min={1}
              step={1}
              value={typeof maxIterations === "number" ? maxIterations : ""}
              onChange={(e) => onMaxIterationsChange(e.target.value === "" ? "" : Number(e.target.value))}
              className={FIELD_CLASS}
              style={{ ...FIELD_STYLE, border: `1px solid ${capInvalid ? "var(--orchestr-danger)" : "var(--orchestr-line)"}` }}
              data-testid="loop-max-iterations"
            />
            <FieldNote
              className="text-[10px] m-0 mt-1 leading-snug"
              style={{ color: capInvalid ? "var(--orchestr-warning)" : "var(--orchestr-ink-subtle)" }}
            >
              A whole number ≥ 1 — the hard cap on rounds that guards against an infinite loop.
            </FieldNote>
          </StepField>
        </>
      )}
    </div>
  );
}

/**
 * WHICH account the picked connection is for. Health is not identity: a credential authorized
 * against the wrong workspace passes every check, so the name belongs where the choice is made.
 */
function ConnectionAccountLine({ connectionId }: { connectionId: string }) {
  // Keyed by the connection it describes, so a slower answer for a previous pick can never show.
  const [answered, setAnswered] = useState<{ for: string; account: AccountIdentity | null } | null>(null);
  useEffect(() => {
    if (!connectionId) return;
    let cancelled = false;
    api
      .connectionAccount(connectionId)
      .then((res) => {
        if (!cancelled) setAnswered({ for: connectionId, account: res.account });
      })
      .catch(() => {
        /* additive — a connection that cannot be asked simply says nothing */
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId]);
  const account = answered?.for === connectionId ? answered.account : null;
  if (!account) return null;
  return (
    <FieldNote
      className="text-[10px] m-0 mt-1 leading-snug"
      style={{ color: "var(--orchestr-ink-subtle)" }}
      data-testid="connection-account-line"
    >
      Authorized against {describeAccount(account)}.
    </FieldNote>
  );
}

interface RunAsCopy {
  account: api.StepAccount;
  appName: string;
  /** "one-click " for a step only one-click accounts run, else "". */
  kind: string;
  /** " · <account>" naming the only account it runs as, else "". */
  only: string;
}

// What the field says a step runs as, by the service's answer; a stored account it can't run as is also what its select shows.
const RUN_AS_COPY: Record<Exclude<api.StepAccountState, "chosen">, (copy: RunAsCopy) => string> = {
  only: ({ kind, appName, only }) => `Runs as your only active ${kind}${appName} account${only}`,
  none: ({ kind, appName }) => `No ${kind}${appName} account — connect one`,
  several: ({ account, kind, appName }) => `You have ${account.accounts.length} active ${kind}${appName} accounts — pick one`,
  inactive: ({ appName }) => `This step's ${appName} account isn't active — pick another of your ${appName} accounts`,
  stale: () => "This step's account was removed or isn't yours — pick one",
  wrong_app: ({ appName }) => `This step's account is for another app, not ${appName} — pick one`,
  needs_managed: ({ appName }) =>
    `This step's account uses its own credentials, and it runs only on a one-click ${appName} account — pick one`,
};

const HELD_STATES: ReadonlySet<api.StepAccountState> = new Set(["stale", "wrong_app", "needs_managed"]);

// THE account picker — never fork a second one; what the step runs as is the service's answer, and a pick the only write.
function ConnectionSelectField({
  connections,
  account,
  settling,
  error,
  onRetry,
  appSlug,
  appName,
  value,
  onChange,
  onConnected,
  helpText,
}: {
  /** Your active accounts, for their labels; null while loading. */
  connections: Connection[] | null;
  /** What the step runs as for you now; null when the service names no account for it. */
  account: api.StepAccount | null | undefined;
  /** `account` predates the step's latest change, whose answer is on its way. */
  settling: boolean;
  error: string | null;
  onRetry: () => Promise<unknown>;
  appSlug: string | undefined;
  appName: string;
  value: string;
  onChange: (id: string) => void;
  onConnected: () => void;
  helpText?: ReactNode;
}) {
  const byId = new Map((connections ?? []).map((c) => [c.id, c]));
  const offered = (account?.accounts ?? []).flatMap((id) => {
    const found = byId.get(id);
    return found ? [found] : [];
  });
  // While a change settles, only the accounts offered are known; what the step runs as waits for the answer.
  const settled = settling ? undefined : account;
  const inactive = settled?.state === "inactive";
  // A step only the managed rail runs counts only one-click accounts, so every line says which kind.
  const kind = account?.managed_only ? "one-click " : "";
  const only = settled?.state === "only" ? byId.get(settled.connection_id ?? "") : undefined;
  const runAs =
    settled && settled.state !== "chosen"
      ? RUN_AS_COPY[settled.state]({
          account: settled,
          appName,
          kind,
          only: only?.account ? ` · ${accountLabel(only.account)}` : "",
        })
      : null;
  // A stored account the step can't run as shows as what it is, never as one of your live ones.
  const held = settled && HELD_STATES.has(settled.state) ? runAs : null;
  // A chosen account of yours that isn't offered (an inactive one, or one not in your personal list) still shows as what the step holds.
  const unoffered =
    (settled?.state === "chosen" || inactive) && value !== "" && !offered.some((c) => c.id === value);
  return (
    // Not required: a step with no account chosen is decided when it runs.
    <StepField name="Account" data-testid="connection-field">
      <RetryRegion error={error} onRetry={onRetry}>
        {connections === null || account === undefined ? (
          <div className="flex items-center gap-2 text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
            <SaratiLoader size={14} /> Checking your accounts…
          </div>
        ) : (
          <>
            {(offered.length > 0 || value !== "") && (
              <FieldSelect
                value={value}
                onChange={(e) => onChange(e.target.value)}
                className="w-full h-8 px-2 rounded-lg text-[12px] outline-none"
                style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink)" }}
                data-testid="connection-select"
              >
                {held && (
                  <option value={value} disabled>
                    {held}
                  </option>
                )}
                {unoffered && (
                  <option value={value}>{`The ${appName} account chosen here${inactive ? " (not active)" : ""}`}</option>
                )}
                <option value="">Not chosen — decided when it runs</option>
                {offered.map((c) => (
                  <option key={c.id} value={c.id} style={{ background: "var(--orchestr-surface-card)" }}>
                    {connectionLabel(c, offered)}
                  </option>
                ))}
              </FieldSelect>
            )}
            {runAs && (
              <FieldNote
                className="text-[11px] m-0 mt-1.5 leading-snug"
                style={{ color: settled?.state === "only" ? "var(--orchestr-ink-muted)" : "var(--orchestr-warning)" }}
                data-testid="connection-run-as"
              >
                {runAs}
              </FieldNote>
            )}
            {settled?.state === "none" && appSlug && (
              <ConnectAppButton
                app={appSlug}
                appName={appName}
                onConnected={onConnected}
                size="sm"
                className="w-full mt-1.5"
                data-testid="connect-app-inline"
              />
            )}
          </>
        )}
      </RetryRegion>
      {settled?.state === "chosen" && value && <ConnectionAccountLine connectionId={value} />}
      <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {helpText ?? (
          <>
            The account this step runs as. With none chosen it runs as your only active {kind}
            {appName}{" "}
            account, and a promoted run uses its environment&apos;s. Manage accounts in{" "}
            <Link href="/integrations" target="_blank" className="underline">
              Integrations
            </Link>
            .
          </>
        )}
      </FieldNote>
    </StepField>
  );
}

/**
 * AI Agent node editor. Its params are the service compiler's contract: `system_prompt`,
 * a `{ provider, model }` object, and the `max_steps` cap. Tools are NOT configured here — they are
 * the nodes wired to its "tools" handle (`port_type:"tool"` edges, invariant #14).
 */
function AgentEditor({
  systemPrompt,
  model,
  maxSteps,
  input,
  connectionId,
  onSystemPromptChange,
  onModelChange,
  onMaxStepsChange,
  onInputChange,
  onConnectionChange,
  connections,
  account,
  accountSettling,
  accountsError,
  onAccountsRetry,
  onConnected,
  upstream,
  samples,
  onTriggerSample,
}: {
  systemPrompt: string;
  model: { provider?: string; model?: string } | undefined;
  maxSteps: unknown;
  input: string;
  connectionId: string;
  onSystemPromptChange: (value: string) => void;
  onModelChange: (value: { provider: string; model: string }) => void;
  onMaxStepsChange: (value: number | undefined) => void;
  onInputChange: (value: string) => void;
  onConnectionChange: (id: string) => void;
  connections: Connection[] | null;
  account: api.StepAccount | null | undefined;
  accountSettling: boolean;
  accountsError: string | null;
  onAccountsRetry: () => Promise<unknown>;
  onConnected: () => void;
  upstream: UpstreamStep[];
  samples: Record<string, unknown>;
  onTriggerSample: (payload: unknown) => void;
}) {
  const selectedModel = model?.model || DEFAULT_AGENT_MODEL;
  // An unlisted current model stays selectable rather than snapping to a known option.
  const modelKnown = AGENT_MODEL_GROUPS.some((g) => g.models.includes(selectedModel));
  const stepsValue = typeof maxSteps === "number" ? maxSteps : "";
  // The model's optgroup doubles as the account picker's app slug, so one account matches both.
  const group = AGENT_MODEL_GROUPS.find((g) => g.models.includes(selectedModel));
  const provider = group?.providerId ?? model?.provider ?? DEFAULT_AGENT_PROVIDER;

  return (
    <div className="space-y-2" data-testid="agent-editor">
      <StepField name="System prompt">
        <FieldTextarea
          value={systemPrompt}
          rows={5}
          placeholder="You are a helpful assistant. Use the tools available to answer the user's request."
          onChange={(e) => onSystemPromptChange(e.target.value)}
          className="w-full px-2 py-1.5 rounded-lg text-[12px] outline-none resize-y"
          style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink)" }}
          data-testid="agent-system-prompt"
        />
        <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Instructions that steer the agent every turn — its role, how to use its tools, and when to stop.
        </FieldNote>
      </StepField>

      <StepField name="Task / user message">
        <ReferenceTextInput
          value={input}
          onChange={onInputChange}
          upstream={upstream}
          samples={samples}
          onTriggerSample={onTriggerSample}
        />
        <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
          The request the agent works on — usually a field from the trigger, e.g.{" "}
          <code>{"{{trigger.message}}"}</code>. Leave it empty to hand the agent the whole trigger payload.
        </FieldNote>
      </StepField>

      <StepField name="Model">
        <FieldSelect
          value={selectedModel}
          onChange={(e) => {
            const modelId = e.target.value;
            // The provider enum comes from the picked model's optgroup; an unlisted id keeps its own.
            const group = AGENT_MODEL_GROUPS.find((g) => g.models.includes(modelId));
            onModelChange({ provider: group?.providerId ?? model?.provider ?? DEFAULT_AGENT_PROVIDER, model: modelId });
          }}
          className={FIELD_CLASS}
          style={FIELD_STYLE}
          data-testid="agent-model-select"
        >
          {!modelKnown && <option value={selectedModel}>{selectedModel}</option>}
          {AGENT_MODEL_GROUPS.map((g) => (
            <optgroup key={g.provider} label={g.provider}>
              {g.models.map((m) => (
                <option key={m} value={m} style={OPTION_STYLE}>
                  {m}
                </option>
              ))}
            </optgroup>
          ))}
        </FieldSelect>
        <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Runs on the {group?.provider ?? provider}{" "}
          account — the environment&apos;s on a promoted run, or the one you pick below.
        </FieldNote>
      </StepField>

      <ConnectionSelectField
        connections={connections}
        account={account}
        settling={accountSettling}
        error={accountsError}
        onRetry={onAccountsRetry}
        appSlug={provider}
        appName={group?.provider ?? appDisplayName(provider)}
        value={connectionId}
        onChange={onConnectionChange}
        onConnected={onConnected}
        helpText={
          <>
            Optional — with none chosen the model runs on your only active {group?.provider ?? provider}{" "}
            account, and a promoted run always on its environment&apos;s {group?.provider ?? provider}{" "}
            account (the same kind of connection the LLM steps use). Picking one pins only a Default run. Manage accounts in{" "}
            <Link href="/integrations" target="_blank" className="underline">
              Integrations
            </Link>
            .
          </>
        }
      />

      <StepField name="Max steps">
        <FieldInput
          type="number"
          min={1}
          max={AGENT_MAX_STEPS_CEILING}
          step={1}
          value={stepsValue}
          placeholder={String(DEFAULT_AGENT_MAX_STEPS)}
          onChange={(e) =>
            onMaxStepsChange(
              e.target.value === ""
                ? undefined
                : Math.min(AGENT_MAX_STEPS_CEILING, Math.max(1, Number(e.target.value) || 1)),
            )
          }
          className={FIELD_CLASS}
          style={FIELD_STYLE}
          data-testid="agent-max-steps"
        />
        <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
          The hard cap on model + tool rounds before the agent must answer (default{" "}
          {DEFAULT_AGENT_MAX_STEPS}, max {AGENT_MAX_STEPS_CEILING}).
        </FieldNote>
      </StepField>

      <p
        className="text-[11px] m-0 p-2 rounded-lg leading-relaxed"
        style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
      >
        Give the agent <strong>tools</strong> by wiring action steps to the agent&apos;s{" "}
        <strong>tools</strong>{" "}handle (the AI-tinted socket at its base) — each becomes a tool it can call
        and return from. The agent&apos;s reply flows on from its normal output.
      </p>
    </div>
  );
}

/** What a failed test says. A 413 is always the request's own size: an app's answer comes as a 422. */
function whyTestFailed(e: unknown): string | undefined {
  if (e instanceof api.ApiError && e.status === 413) {
    return "The earlier steps' data is too large for a test of one step. Use Run to try the whole workflow.";
  }
  return e instanceof Error ? e.message : undefined;
}

/** The steps a test of the agent `nodeId` runs: the agent, then its tools. */
function agentAndTools(doc: Record<string, unknown>, nodeId: string): IrNode[] {
  const tools = new Set(getIrEdges(doc).flatMap((e) => (e.source_node_id === nodeId && e.port_type === "tool" ? [e.target_node_id] : [])));
  const nodes = getIrNodes(doc);
  return [...nodes.filter(({ id }) => id === nodeId), ...nodes.filter(({ id }) => tools.has(id))];
}

function AgentTestPanel({
  workflowId,
  workflowJson,
  nodeId,
  samples,
  onTriggerSample,
  onOpenStep,
}: {
  workflowId: string | null;
  workflowJson: Record<string, unknown>;
  nodeId: string;
  samples: Record<string, unknown>;
  onTriggerSample: (payload: unknown) => void;
  onOpenStep?: (nodeId: string) => void;
}) {
  const [task, setTask] = useState("");
  const [steps, setSteps] = useState<AgentStep[]>([]);
  const [state, setState] = useState<
    | { phase: "idle" }
    | { phase: "asking" }
    | { phase: "running" }
    | { phase: "done"; answer: string }
    | { phase: "error"; message: string }
  >({ phase: "idle" });
  const streamRef = useRef<api.StepStream | null>(null);

  // Switching nodes remounts this panel, so the stream must close on unmount.
  useEffect(() => {
    return () => {
      streamRef.current?.close();
      streamRef.current = null;
    };
  }, []);

  // A typed task takes the place of the agent's own, so what that one reads isn't needed.
  const data = () => {
    const [agent, ...tools] = agentAndTools(workflowJson, nodeId);
    const own = agent && task.trim() ? { ...agent, parameters: { ...agent.parameters, input: null } } : agent;
    return dataForTest(workflowJson, own ? [own, ...tools] : [], samples);
  };

  const run = (withEmptyValues = false) => {
    if (state.phase === "running") return;
    const { scope, missing } = data();
    setSteps([]);
    if (missing.length > 0 && !withEmptyValues) {
      setState({ phase: "asking" });
      return;
    }
    setState({ phase: "running" });
    const sessionId = newChatSessionId();
    // Subscribe first; only possible with a saved workflow, since the channel is workflow-scoped.
    const stream = workflowId
      ? api.streamChatEvents(workflowId, api.AGENT_TEST_ENV, sessionId, (step) => setSteps((s) => [...s, step]))
      : null;
    streamRef.current = stream;
    void Promise.resolve(stream?.opened)
      .then(() =>
        api.testAgentStep({
          workflow_ir: workflowJson,
          node_id: nodeId,
          ...(task.trim() ? { input: task.trim() } : {}),
          sample_scope: scope,
          ...(workflowId ? { workflow_id: workflowId, session_id: sessionId } : {}),
        }),
      )
      .then((res) => {
        const out = res.outputs?.[nodeId] as { text?: string; steps?: AgentStep[] } | undefined;
        // The recorded trace wins, so an unstreamed (unsaved-draft) run still shows every step.
        if (Array.isArray(out?.steps)) setSteps(out.steps);
        setState({ phase: "done", answer: typeof out?.text === "string" ? out.text : "" });
      })
      .catch((e) => {
        setState({ phase: "error", message: whyTestFailed(e) ?? "The agent test failed." });
      })
      .finally(() => {
        streamRef.current?.close();
        streamRef.current = null;
      });
  };

  return (
    <StepField name="Test this agent" className="pt-2.5 mt-1" style={{ borderTop: "1px solid var(--orchestr-line)" }} data-testid="agent-test-panel">
      <div className="flex items-center gap-1.5">
        <FieldInput
          value={task}
          onChange={(e) => setTask(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              run();
            }
          }}
          placeholder="Task for this run — e.g. Summarize yesterday's signups"
          className="flex-1 min-w-0 h-8 px-2 rounded-lg text-[12px] outline-none"
          style={FIELD_STYLE}
          data-testid="agent-test-task"
        />
        <button
          type="button"
          onClick={() => state.phase !== "running" && run()}
          aria-disabled={state.phase === "running" || undefined}
          className="shrink-0 h-8 px-2.5 flex items-center gap-1 rounded-lg text-[12px] font-medium cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          style={{
            background: "var(--orchestr-accent-tint)",
            border: "1px solid var(--orchestr-line)",
            color: "var(--orchestr-ink)",
          }}
          data-testid="agent-test-run"
        >
          {state.phase === "running" ? <SaratiLoader size={13} /> : <Play size={12} />}
          Run
        </button>
      </div>
      <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
        Runs just this agent with the tools wired on the canvas — leave the task empty to use the
        node&apos;s own Task field{Object.prototype.hasOwnProperty.call(samples, "trigger") ? " against the captured trigger sample" : ""}.
      </FieldNote>
      {/* A test is a real effect: the agent's TOOLS execute. */}
      <FieldNote
        className="text-[10px] m-0 mt-1 leading-snug flex items-start gap-1"
        style={{ color: "var(--orchestr-warning)" }}
        data-testid="agent-test-real-effects"
      >
        <AlertTriangle size={11} className="shrink-0 mt-[1px]" />
        <span>The model call and every tool it picks run for real. {REAL_RUN_CONSEQUENCE}</span>
      </FieldNote>

      {state.phase === "asking" && (
        <EmptyValuesQuestion
          doc={workflowJson}
          missing={data().missing}
          samples={samples}
          onTriggerSample={onTriggerSample}
          onOpenStep={onOpenStep}
          onRun={() => run(true)}
          onObsolete={() => setState({ phase: "idle" })}
        />
      )}
      {(steps.length > 0 || state.phase === "running") && (
        <div className="mt-2">
          <AgentStepTrace steps={steps} streaming={state.phase === "running"} />
        </div>
      )}
      {state.phase === "done" && (
        <div ref={showResult} className="mt-1.5">
          <div className="text-[10px] mb-1" style={{ color: "var(--orchestr-ink-muted)" }}>
            Answer
          </div>
          <p
            className="text-[11px] m-0 p-2 rounded-lg whitespace-pre-wrap break-words"
            style={{
              background: "var(--orchestr-field)",
              border: "1px solid var(--orchestr-line)",
              color: "var(--orchestr-ink)",
              maxHeight: 220,
              overflowY: "auto",
            }}
            data-testid="agent-test-answer"
          >
            {state.answer || "(the agent returned no text)"}
          </p>
        </div>
      )}
      {state.phase === "error" && (
        <FieldNote
          ref={showResult}
          role="alert"
          className="text-[10.5px] m-0 mt-2 p-2 rounded-lg leading-snug break-words"
          style={{
            background: "var(--orchestr-field)",
            border: "1px solid var(--orchestr-danger)",
            color: "var(--orchestr-danger)",
          }}
          data-testid="agent-test-error"
        >
          {state.message}
        </FieldNote>
      )}
    </StepField>
  );
}

/** The name of workflow `id`, or that it is gone; null while it is asked for, or without an id. Neither when it can't be told. */
function useWorkflowNamed(id: string | null): { name?: string; gone?: boolean } | null {
  const [found, setFound] = useState<{ id: string; name?: string; gone?: boolean } | null>(null);
  useEffect(() => {
    if (id === null) return;
    let current = true;
    api.getWorkflow(id).then(
      ({ name }) => current && setFound({ id, name }),
      (e) => current && setFound({ id, gone: api.isWorkflowGone(e, id) }),
    );
    return () => {
      current = false;
    };
  }, [id]);
  return found?.id === id ? found : null;
}

/**
 * Call-workflow node editor: a picker committing `workflow_id`, excluding the current
 * workflow because a workflow can't call itself. Its tool name/description live in the shared
 * "Used as an agent tool" fields, never redefined here.
 */
/**
 * Pick the workflow this step runs, and fill what it declared it needs. The list is the
 * CALLABLE ones only — a workflow that never declared itself would be refused at run time, so
 * offering it here would just move the discovery later.
 */
function CallWorkflowEditor({
  value,
  input,
  currentWorkflowId,
  isAgentTool,
  onChange,
  onInputChange,
}: {
  value: string;
  input: Record<string, unknown>;
  currentWorkflowId: string | null;
  /** Wired to an agent's tools handle — the MODEL produces the input then, so the fields are moot. */
  isAgentTool: boolean;
  onChange: (workflowId: string) => void;
  onInputChange: (input: Record<string, unknown>) => void;
}) {
  const [callable, setCallable] = useState<StepCallableWorkflow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setCallable((await api.listWorkflowsCallableBySteps()).workflows);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load your workflows");
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() sets state only once it answers
    void load();
  }, [load]);

  // Every callable workflow EXCEPT this one — a workflow can't call itself.
  const options = (callable ?? []).filter((w) => w.workflow_id !== currentWorkflowId);
  // One that isn't callable stays selectable rather than being silently dropped.
  const known = value === "" || options.some((w) => w.workflow_id === value);
  const uncallable = useWorkflowNamed(callable === null || known ? null : value);
  const target = options.find((w) => w.workflow_id === value) ?? null;
  const calls = target && stepCallability(target.environments);

  return (
    <div data-testid="call-workflow-editor" className="space-y-2">
      <StepField name="Workflow to run">
        <RetryRegion error={error} onRetry={load}>
          <FieldSelect
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className={FIELD_CLASS}
            style={FIELD_STYLE}
            disabled={callable === null}
            data-testid="call-workflow-picker"
          >
            <option value="">{callable === null ? "Loading workflows…" : "Select a workflow…"}</option>
            {!known && <option value={value}>{uncallable?.name ?? value}</option>}
            {options.map((w) => {
              const { callable: pickable, note } = stepCallability(w.environments);
              return (
                <option key={w.workflow_id} value={w.workflow_id} style={OPTION_STYLE} disabled={!pickable}>
                  {note ? `${w.name} — ${note}` : w.name}
                </option>
              );
            })}
          </FieldSelect>
          {calls?.failures.map((failure) => (
            <FieldNote key={failure} className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-warning)" }}>
              {failure}
            </FieldNote>
          ))}
          {target?.description && (
            <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {target.description}
            </FieldNote>
          )}
          {calls?.notLive && (
            <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {calls.notLive}
            </FieldNote>
          )}
          {uncallable && (
            <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-warning)" }}>
              {uncallable.gone ? (
                "This workflow was deleted, or you don't have access to it. Select another one."
              ) : (
                <>
                  This workflow can&apos;t be called yet: its live version needs a &quot;Called by another
                  workflow&quot; trigger with a name and description.{" "}
                  <Link href={`/workflows/${value}/edit`} target="_blank" className="underline" style={{ color: "inherit" }}>
                    Open it
                  </Link>
                </>
              )}
            </FieldNote>
          )}
        </RetryRegion>
      </StepField>

      {!error && callable !== null && options.length === 0 && value === "" && (
        <p className="text-[10px] m-0 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
          No workflow can be called yet. Open one, set its trigger to &quot;Called by another
          workflow&quot;, give it a name and description, then publish it.
        </p>
      )}

      {/* What the target receives — a field per input it declared. */}
      {target && !isAgentTool && (
        <div role="group" aria-label="What to send it" className="space-y-1.5">
          <div className="block text-[11px]" style={{ color: "var(--orchestr-ink-muted)" }}>
            What to send it
          </div>
          {target.inputs.length === 0 ? (
            <p className="text-[10px] m-0 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
              It declares no fields, so it runs on whatever you send — or on nothing.
            </p>
          ) : (
            target.inputs.map((field) => (
              <StepField key={field.name} name={field.name} required={field.required}>
                <FieldInput
                  value={typeof input[field.name] === "string" ? (input[field.name] as string) : ""}
                  onChange={(e) => onInputChange({ ...input, [field.name]: e.target.value })}
                  placeholder={field.description || `{{trigger.${field.name}}}`}
                  className={FIELD_CLASS}
                  style={FIELD_STYLE}
                  data-testid={`call-input-${field.name}`}
                />
                {field.description && (
                  <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
                    {field.description}
                  </FieldNote>
                )}
              </StepField>
            ))
          )}
        </div>
      )}

      <p className="text-[10px] m-0 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {isAgentTool
          ? "The agent decides when to run this workflow and fills its input itself."
          : "Runs this workflow's live version in the current environment, on your accounts, and its last step's output becomes this step's result."}
      </p>
    </div>
  );
}

export default function IrNodeInspector({
  nodeId,
  onClose,
  onOpenStep,
}: {
  nodeId: string;
  onClose: () => void;
  /** Opens another step's settings in place of these. */
  onOpenStep?: (nodeId: string) => void;
}) {
  const workflowJson = useWorkflow((s) => s.workflowJson);
  const updateIrNode = useWorkflow((s) => s.updateIrNode);
  const addSwitchCase = useWorkflow((s) => s.addSwitchCase);
  const removeSwitchCase = useWorkflow((s) => s.removeSwitchCase);
  const setLoopMode = useWorkflow((s) => s.setLoopMode);
  const deleteWorkflowNode = useWorkflow((s) => s.deleteWorkflowNode);
  const workflowId = useWorkflow((s) => s.workflowId);

  const node = ((workflowJson?.nodes as IrNodeShape[]) ?? []).find((n) => n.id === nodeId) ?? null;

  // Scopes live samples to THIS document, so a prior workflow's samples can't leak in.
  const scopeKey = useWorkflow(sampleScopeOf);
  const samples = useStepSamples((s) => (s.scopeKey === scopeKey ? s.samples : EMPTY_SAMPLES));
  const setSample = useStepSamples((s) => s.setSample);
  const onTriggerSample = (payload: unknown) => setSample(scopeKey, "trigger", payload);
  const triggerGiven = useStepSamples((s) => s.scopeKey === scopeKey && s.triggerGiven);
  const clearSample = useStepSamples((s) => s.clearSample);
  const seedBackground = useStepSamples((s) => s.seedBackground);
  const pinStep = useStepSamples((s) => s.pinStep);
  const unpinStep = useStepSamples((s) => s.unpinStep);
  // Pinned means a Run replays this step's captured output instead of executing it.
  const isPinned = useStepSamples((s) => (s.scopeKey === scopeKey ? Boolean(s.pinned[nodeId]) : false));

  // Seeds the picker from the last real run as background data, so this session's samples win.
  // Cached briefly per workflow, because the inspector remounts on every node click.
  useEffect(() => {
    if (!workflowId) return;
    const at = runSamplesFetchedAt.get(workflowId);
    if (at !== undefined && Date.now() - at < 30_000) return;
    // Deliberately uncancelled: the store is global, so a late seed is what the next open wants,
    // and a cancelled-flag here drops every seed under React's dev double-mount.
    api
      .getRunSamples(workflowId)
      .then(({ sample }) => {
        runSamplesFetchedAt.set(workflowId, Date.now());
        if (sample?.outputs) seedBackground(scopeKey, sample.outputs);
      })
      .catch(() => {
        // No samples is a normal state, never an error surface.
      });
  }, [workflowId, scopeKey, seedBackground]);

  // The data-picker's reference targets, augmented with field-level picks once a sample exists.
  const upstream = useMemo(() => {
    const base = workflowJson ? upstreamStepsFor(workflowJson, nodeId) : [];
    return base.map((s) => ({ ...s, sample: samples[s.refKey] }));
  }, [workflowJson, nodeId, samples]);
  const hasVariables = useStepVariables((s) => Boolean(s.variables?.length));
  const [schema, setSchema] = useState<NodeTypeEntry | null>(null);
  // A null `schema` can't distinguish "not in the catalog" from "not fetched yet", so the
  // broken-node banner must wait on this or every legit action flashes broken while it loads.
  const [schemaResolved, setSchemaResolved] = useState(false);
  useEffect(() => {
    let cancelled = false;
    // Triggers configure through TriggerTypeConfig; running this too would render both surfaces.
    if (!node || nodeIsTrigger(node)) return;
    // No synchronous reset needed: the parent keys this component by nodeId, so another node
    // remounts with `schemaResolved` back at false.
    void catalogEntryFor(node.node_type!).then((entry) => {
      if (!cancelled) {
        setSchema(entry);
        setSchemaResolved(true);
      }
    });
    return () => {
      cancelled = true;
    };
    // node_type is the only input; metadata.trigger is stable per node type here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node?.node_type]);

  // Per-field expression mode: a typed widget swaps for the expression input so it can carry
  // `{{…}}`. Unset falls back to "the stored value already looks like an expression".
  const [fxKeys, setFxKeys] = useState<Record<string, boolean>>({});
  // JSON typed into an expression box, as it was typed, for as long as the step holds what it spells out.
  const [typedJson, setTypedJson] = useState<{ key: string; text: string; json: object } | null>(null);

  // Optional-and-empty params start collapsed; one toggle reveals them.
  const [showOptional, setShowOptional] = useState(false);
  // Params edited this session, each with the control it had: an emptied field stays on screen, and stays that control.
  const [touchedKeys, setTouchedKeys] = useState<Map<string, FieldKind>>(() => new Map());

  // `auth: "connection"` means the step runs as an account, so offer the account select.
  const needsConnection = schema?.auth === "connection";
  const runsAsAccount = needsConnection || node?.node_type === "orchestr:agent";
  const { connections, error: connectionsError, reload: reloadConnections } = useActiveConnections(runsAsAccount);
  const appSlug = node?.node_type?.includes(".") ? node.node_type.split(".")[0] : undefined;

  // What the step runs as is the service's answer; opening a step never writes one.
  const { account, settling, error: runAsError, reload: reloadRunAs } = useStepAccount(nodeId, runsAsAccount);

  // "Test this step" runs this one node for real; `missing` names referenced steps with no sample.
  const [test, setTest] = useState<
    | { phase: "idle" }
    | { phase: "asking" }
    | { phase: "running" }
    | { phase: "done"; input: Record<string, unknown>; output: unknown; missing: string[]; warnings: string[] }
    | { phase: "error"; message: string; input: Record<string, unknown>; missing: string[] }
  >({ phase: "idle" });
  // Which side of the data panel is showing (Input | Output).
  const [dataTab, setDataTab] = useState<"input" | "output">("output");

  if (!node) return null;
  const params = node.parameters ?? {};
  const nameProblem = stepNameProblem(node.name);
  // Each of these node types owns its own params through a dedicated editor below, so the generic
  // field form must exclude them (see the filter under `keys`).
  const isSwitch = node.node_type === "orchestr:switch";
  const isCode = node.node_type === "orchestr:code";
  const isLoop = node.node_type === "orchestr:loop";
  const isAgent = node.node_type === "orchestr:agent";
  const isIf = node.node_type === "orchestr:if";
  const isCallWorkflow = node.node_type === "orchestr:call_workflow";
  // Schema keys first (declared order), then extra keys the document carries. A trigger's params
  // belong entirely to TriggerTypeConfig, so the generic form renders none of them.
  const keys = nodeIsTrigger(node)
    ? []
    : [
        ...Object.keys(schema?.parameters ?? {}),
        ...Object.keys(params).filter((k) => !(k in (schema?.parameters ?? {}))),
        // `connectionId`, `onError` and `retry` are reserved orchestration keys with own controls.
      ].filter(
        (k) =>
          !(needsConnection && k === "connectionId") &&
          k !== "onError" &&
          k !== "retry" &&
          k !== "tool_name" &&
          k !== "tool_description" &&
          !(isSwitch && k === "cases") &&
          !(isCode && (k === "language" || k === "code")) &&
          !(isLoop && LOOP_PARAM_KEYS.has(k)) &&
          !(isAgent && AGENT_PARAM_KEYS.has(k)) &&
          !(isIf && (k === "left" || k === "op" || k === "right")) &&
          // Both belong to CallWorkflowEditor: `input` renders there as a field per declared
          // input, so leaving it here too would show the same value twice, once as raw JSON.
          !(isCallWorkflow && (k === "workflow_id" || k === "input")),
      );

  // The same per-field rule the inline "Required" markers use, feeding the Test-button gate.
  const requiredEmptyKeys = keys.filter((k) => {
    const spec = schema?.parameters?.[k];
    return spec?.required && isFieldEmpty(params[k]);
  });
  const hasRequiredEmpty = requiredEmptyKeys.length > 0;
  const requiredEmptyNames = requiredEmptyKeys.map((k) => fieldName(k, schema?.parameters?.[k])).join(", ");

  // A single-step test runs as you on Default, so a step the service can give no account can only fail.
  const accountRefusal =
    needsConnection && account && !settling ? refusalFor(account, node.name || node.id) : null;

  // Emptied, these are not set, so their default applies; in a text or a choice "" can be meant, so there it stays.
  const unsetWhenEmptied = (key: string): boolean =>
    ["number", "json", "checkbox"].includes(fieldKindFor(key)) ||
    TYPED_AS_TEXT_KINDS.has((schema?.parameters?.[key]?.type ?? "").toUpperCase());

  const commit = (key: string, value: unknown) => {
    const kind = fieldKindFor(key);
    setTouchedKeys((prev) => (prev.has(key) ? prev : new Map(prev).set(key, kind)));
    // The box being typed in stays the one it is until fx is pressed: another in its place would not have the focus.
    const asExpression = fxActive(key);
    setFxKeys((m) => ({ ...m, [key]: asExpression }));
    const next = value === "" && unsetWhenEmptied(key) ? undefined : value;
    updateIrNode(node.id, { parameters: { ...params, [key]: next } });
  };

  const codeValue = typeof params.code === "string" ? params.code : "";

  // Retry policy; maxAttempts ≤ 1 clears the key, and the compiler clamps on save.
  const retryCfg = (params.retry ?? null) as { maxAttempts?: number; backoffMs?: number } | null;
  const retryAttempts = typeof retryCfg?.maxAttempts === "number" ? retryCfg.maxAttempts : 1;
  const retryBackoffMs = typeof retryCfg?.backoffMs === "number" ? retryCfg.backoffMs : 1000;
  const setRetry = (attempts: number, backoffMs: number) => {
    const next = { ...params };
    if (attempts > 1) next.retry = { maxAttempts: Math.min(10, attempts), backoffMs: Math.max(0, backoffMs) };
    else delete next.retry;
    updateIrNode(node.id, { parameters: next });
  };

  // An error branch WINS over "On failure", so the select below is moot when one exists.
  const hasErrorBranch = (
    (workflowJson?.edges as Array<{ source_node_id?: string; port_type?: string }> | undefined) ?? []
  ).some((e) => e.source_node_id === node.id && e.port_type === "error");

  // Wired to an agent's tools handle (invariant #14), so its model-facing name/description matter.
  const isAgentTool = (
    (workflowJson?.edges as Array<{ target_node_id?: string; port_type?: string }> | undefined) ?? []
  ).some((e) => e.target_node_id === node.id && e.port_type === "tool");
  const failure = failureSettingsOf(node, isAgentTool);
  // A display hint mirroring the compiler's buildAgentTool defaults; execution never reads this.
  const defaultToolName = (
    node.node_type === "orchestr:call_workflow" ? node.name || "workflow" : (node.node_type ?? "")
  )
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 64);

  // "Not chosen" removes the key, so the step is decided when it runs, exactly as one never chosen.
  const chooseAccount = (id: string) => {
    if (id !== "") return commit("connectionId", id);
    const next = { ...params };
    delete next.connectionId;
    updateIrNode(node.id, { parameters: next });
  };

  const reloadAccounts = () => Promise.all([reloadConnections(), reloadRunAs()]);

  // A new account changes what the step runs as without writing to it; the Connect button asks that again itself.
  const handleConnected = () => reloadConnections();

  const nodeType = node.node_type ?? "";
  // Broken = the lookup RESOLVED to no entry and the type isn't native — a removed or renamed action.
  // Must stay the same predicate the deploy gate uses, so the banner and the gate agree.
  const isBroken =
    schemaResolved && schema === null && !isNativeOrTriggerType(node.node_type, node.metadata);
  const canTest = canTestAlone(node);
  const isTestHeld = hasRequiredEmpty || isBroken || accountRefusal !== null;

  // Loop driver; existing loops carry no `mode`, so `items` is the default.
  const loopMode: "items" | "while" = params.mode === "while" ? "while" : "items";
  // Drives the {{item}}/{{itemIndex}} guidance, so a customized item_var shows matching refs.
  const loopItemVar =
    typeof params.item_var === "string" && params.item_var.trim() ? params.item_var.trim() : "item";

  const testData = () => dataForTest(workflowJson ?? {}, [node], samples);
  const runTest = async (withEmptyValues = false) => {
    const { scope, missing } = testData();
    if (missing.length > 0 && !withEmptyValues) {
      setTest({ phase: "asking" });
      return;
    }
    setTest({ phase: "running" });
    try {
      const res = await api.testStep(
        { id: node.id, node_type: nodeType, name: node.name, parameters: params },
        scope,
      );
      const output = res.outputs?.[node.id];
      setSample(scopeKey, node.id, output);
      // Non-fatal notes (a dropped input, a ref that resolved to nothing); the step still ran.
      const warnings = res.trace?.find((t) => t.nodeId === node.id)?.warnings ?? [];
      setDataTab("output");
      setTest({ phase: "done", input: scope, output, missing, warnings });
    } catch (e) {
      setTest({
        phase: "error",
        message: whyTestFailed(e) ?? "The test run failed.",
        input: scope,
        missing,
      });
    }
  };

  // Friendly labels for the "used empty values" nudge (step name, or raw id).
  const missingLabel = (refKey: string): string =>
    refKey === "trigger"
      ? "trigger payload"
      : (upstream.find((u) => u.refKey === refKey)?.name ?? refKey);

  // The account this step runs as on a Default run, chosen or its only one — what "Me" means while editing.
  const stepAccount =
    !settling && account?.connection_id
      ? (connections?.find((c) => c.id === account.connection_id)?.account ?? null)
      : null;

  /** What a text control shows of the param: JSON as it was typed, or spelled out. */
  const shownText = (key: string): string => {
    const value = params[key];
    if (value === undefined || value === null) return "";
    if (typeof value !== "object") return String(value);
    const asTyped = typedJson?.key === key && irCanvasKey(typedJson.json) === irCanvasKey(value);
    return asTyped ? typedJson.text : JSON.stringify(value);
  };
  /** Whether data from an earlier step can't fill the param: nothing then offers it any. */
  const isLiteral = (key: string): boolean => schema?.parameters?.[key]?.literal === true;

  // The default control, the dropdown's degrade path, and the fx-mode widget.
  const textInputFor = (key: string, multiline = false) => {
    if (isLiteral(key)) {
      const text = shownText(key);
      return (
        <>
          <FieldInput value={text} onChange={(e) => commit(key, e.target.value)} className={FIELD_CLASS} style={FIELD_STYLE} />
          {text.includes("{{") && (
            <FieldNote className="text-[10px] m-0 mt-1" style={{ color: "var(--orchestr-warning)" }}>
              Data from an earlier step can&apos;t be used here.
            </FieldNote>
          )}
        </>
      );
    }
    return (
      <ReferenceTextInput
        value={shownText(key)}
        onChange={(v) => {
          const json = fieldKindFor(key) === "json" ? jsonIn(v) : null;
          setTypedJson(json && { key, text: v, json });
          commit(key, json ?? v);
        }}
        upstream={upstream}
        samples={samples}
        onTriggerSample={onTriggerSample}
        multiline={multiline}
        json={fieldKindFor(key) === "json"}
        spelledOut={typeof params[key] === "object"}
        account={stepAccount}
        suggestMe={isEmailRecipientField(key)}
      />
    );
  };

  // ONE decision for which control family a param renders as: the widget and the fx hatch both read it.
  const fieldKindFor = (key: string): FieldKind => {
    const spec = schema?.parameters?.[key];
    // Two catalog dialects normalized once: SDK kind names (SHORT_TEXT, CHECKBOX…) and Composio's
    // uppercased JSON-schema types (INTEGER, BOOLEAN…), so neither falls through to a bare text box.
    const kind = (spec?.type ?? "").toUpperCase();
    const value = params[key];
    if (Array.isArray(spec?.options) && spec.options.length > 0) return "select";
    if (LIST_FIELD_KINDS.has(kind) && node.node_type) return "dropdown";
    // Before the value's own type: a JSON field holding `4` or `true` is still a JSON field.
    const structured = kind === "ARRAY" || kind === "JSON" || kind === "OBJECT";
    if (structured || touchedKeys.get(key) === "json") return "json";
    if (kind === "CHECKBOX" || kind === "BOOLEAN" || typeof value === "boolean") return "checkbox";
    if (kind === "NUMBER" || kind === "INTEGER" || typeof value === "number") return "number";
    if (LONG_TEXT_KINDS.has(kind)) return "longText";
    if (value !== null && value !== undefined && typeof value === "object") return "json";
    return (value === undefined && touchedKeys.get(key)) || "text";
  };

  // The fx hatch exists only where the widget isn't already the expression input, and only once
  // there are earlier steps or variables to reference or an expression to leave.
  const FX_KINDS = new Set<FieldKind>(["select", "dropdown", "checkbox", "number", "json"]);
  const fxActive = (key: string): boolean => {
    const kind = fieldKindFor(key);
    if (!FX_KINDS.has(kind)) return false;
    const value = params[key];
    if (typeof value !== "string" || value.trim() === "") return fxKeys[key] ?? false;
    // Their own controls can't show such a text: it would look empty, or ticked, while it is in use.
    if (kind === "checkbox" || (kind === "number" && !Number.isFinite(Number(value)))) return true;
    return fxKeys[key] ?? value.includes("{{");
  };
  const fxCapable = (key: string): boolean =>
    FX_KINDS.has(fieldKindFor(key)) && (((upstream.length > 0 || hasVariables) && !isLiteral(key)) || fxActive(key));
  const toggleFx = (key: string) => {
    const turningOn = !fxActive(key);
    if (!turningOn) {
      // Leaving fx: number/checkbox widgets can't show a string, so convert or clear. A text that
      // spells out JSON becomes it. Selects can render any value, so theirs is left untouched.
      const value = params[key];
      const kind = fieldKindFor(key);
      if (typeof value === "string") {
        if (kind === "number") {
          const n = Number(value);
          commit(key, value.trim() !== "" && Number.isFinite(n) ? n : "");
        } else if (kind === "checkbox") {
          commit(key, value.trim() === "true");
        } else if (kind === "json") {
          commit(key, jsonIn(value) ?? value);
        }
      }
    }
    setFxKeys((m) => ({ ...m, [key]: turningOn }));
  };

  const fieldFor = (key: string) => {
    const spec = schema?.parameters?.[key];
    const kind = (spec?.type ?? "").toUpperCase();
    const value = params[key];
    const family = fieldKindFor(key);

    // In expression mode the field carries a `{{…}}` mapping, so the typed widget can't render it.
    if (fxActive(key)) {
      return (
        <>
          {textInputFor(key)}
          {family === "json" && (
            <JsonTextHint value={value} text={shownText(key)} onUse={(json) => commit(key, json)} prop={key} />
          )}
        </>
      );
    }

    if (family === "longText") return textInputFor(key, true);

    const isMulti = MULTI_KINDS.has(kind);
    if (family === "select") {
      // Static enum choices are inlined in the catalog — render a select, no fetch.
      const staticOptions = toOptions(spec?.options ?? []);
      return (
        <SelectField
          options={staticOptions}
          value={value}
          multiple={isMulti}
          onChange={(v) => commit(key, v)}
        />
      );
    }
    // No inlined options: load them live, falling back to the text field when that can't run.
    if (family === "dropdown" && node.node_type) {
      // The account the step runs as, chosen or not, so its live options are that account's.
      const connId = account?.connection_id ?? undefined;
      return (
        <DynamicOptionsField
          nodeType={node.node_type}
          prop={key}
          value={value}
          connectionId={connId}
          multiple={isMulti}
          onChange={(v) => commit(key, v)}
          fallback={textInputFor(key)}
          connectionHint={
            needsConnection && !connId
              ? "Connect or pick an account above to choose from it instead of typing an id."
              : undefined
          }
        />
      );
    }

    if (family === "checkbox") {
      return (
        <FieldInput
          type="checkbox"
          checked={Boolean(value)}
          onChange={(e) => commit(key, e.target.checked)}
        />
      );
    }
    if (family === "number") {
      const bounds = numericBounds(key, spec, appSlug);
      const rangeHint =
        bounds.min !== undefined && bounds.max !== undefined
          ? `Allowed range ${bounds.min}–${bounds.max}.`
          : bounds.max !== undefined
            ? `Must be ≤ ${bounds.max}.`
            : bounds.min !== undefined
              ? `Must be ≥ ${bounds.min}.`
              : null;
      return (
        <>
          <FieldInput
            type="number"
            min={bounds.min}
            max={bounds.max}
            // A declared INTEGER steps in whole units, so the spinner can't offer a fraction.
            step={bounds.step ?? (kind === "INTEGER" ? 1 : undefined)}
            // A numeric STRING in the IR renders rather than blanking, and self-heals on first edit.
            value={
              typeof value === "number"
                ? value
                : typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))
                  ? value
                  : ""
            }
            onChange={(e) => commit(key, e.target.value === "" ? "" : Number(e.target.value))}
            className="w-full h-8 px-2 rounded-lg text-[12px] outline-none"
            style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink)" }}
          />
          {rangeHint && (
            <FieldNote className="text-[10px] m-0 mt-1" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {rangeHint}
            </FieldNote>
          )}
        </>
      );
    }
    if (family === "json") {
      return (
        <JsonParamField
          key={`json:${node.id}:${key}`}
          value={value}
          kind={kind}
          items={spec?.items}
          onChange={(v) => commit(key, v)}
          prop={key}
        />
      );
    }
    return textInputFor(key);
  };

  /**
   * An optional param that is empty and untouched hides behind "Show optional"; anything required,
   * MARKDOWN, valued, in fx mode, or edited this session stays visible, so no field can vanish under
   * the cursor. Keys always render in schema order, never regrouped.
   */
  const isOptionalHidden = (key: string): boolean => {
    const spec = schema?.parameters?.[key];
    if (spec?.required || (spec?.type ?? "").toUpperCase() === "MARKDOWN") return false;
    if (touchedKeys.has(key)) return false;
    if (!isFieldEmpty(params[key]) || fxActive(key)) return false;
    return !showOptional;
  };
  const hiddenOptionalCount = keys.filter((key) => isOptionalHidden(key)).length;
  // How many shown fields would re-hide on collapse; the "Hide" affordance needs a non-zero count.
  const optionalHideableCount = showOptional
    ? keys.filter((key) => {
        const spec = schema?.parameters?.[key];
        if (spec?.required || (spec?.type ?? "").toUpperCase() === "MARKDOWN") return false;
        if (touchedKeys.has(key)) return false;
        return isFieldEmpty(params[key]) && !fxActive(key);
      }).length
    : 0;

  const renderParamField = (key: string) => {
    const spec = schema?.parameters?.[key];
    // MARKDOWN params carry guidance, not a value, so they render as help text and never an input.
    if ((spec?.type ?? "").toUpperCase() === "MARKDOWN") {
      if (!spec?.description) return null;
      return (
        <p
          key={key}
          className="text-[11px] m-0 p-2 rounded-lg leading-relaxed whitespace-pre-line"
          style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
        >
          {withoutLinks(spec.description).replace(/\*\*/g, "").trim()}
        </p>
      );
    }
    const fx = fxActive(key);
    const name = fieldName(key, spec);
    // The fx hatch: swaps this typed field for the expression input.
    const hatch = fxCapable(key) && (
      <button
        type="button"
        onClick={() => toggleFx(key)}
        aria-label={fx ? `Use a fixed value for ${name}` : `Use an expression for ${name}`}
        title={fx ? "Back to a fixed value" : "Use an expression — insert data from an earlier step"}
        className="shrink-0 h-5 px-1 flex items-center gap-0.5 rounded cursor-pointer bg-transparent border-none text-[9px] font-medium"
        style={{ color: fx ? "var(--orchestr-ai)" : "var(--orchestr-ink-subtle)" }}
        data-testid={`fx-toggle-${key}`}
      >
        <Braces size={11} />
        fx
      </button>
    );
    return (
      <StepField key={key} name={name} required={spec?.required} action={hatch}>
        {fieldFor(key)}
        {spec?.required && isFieldEmpty(params[key]) && (
          <FieldNote className="text-[10px] m-0 mt-1" style={{ color: "var(--orchestr-warning)" }}>
            Required
          </FieldNote>
        )}
        {saysMore(spec, key) && (
          <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {withoutLinks(spec?.description ?? "")}
          </FieldNote>
        )}
      </StepField>
    );
  };

  return (
    <div
      className="w-[300px] shrink-0 rounded-xl flex flex-col min-h-0"
      style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" }}
    >
      <div className="flex items-center gap-2 px-3.5 pt-3 pb-2">
        <div className="flex-1 min-w-0">
          <input
            value={node.name ?? ""}
            onChange={(e) => updateIrNode(node.id, { name: e.target.value })}
            maxLength={MAX_STEP_NAME}
            aria-label="Step title"
            aria-invalid={nameProblem !== null}
            aria-describedby={nameProblem ? "step-name-problem" : undefined}
            className="w-full bg-transparent border-none outline-none text-[13px] font-semibold"
            style={{ color: "var(--orchestr-ink)" }}
          />
          {nameProblem && (
            <p id="step-name-problem" className="text-[10px] m-0 mt-0.5" style={{ color: "var(--orchestr-warning)" }}>
              {nameProblem}
            </p>
          )}
          <div
            className="text-[10px] mt-0.5 flex items-center gap-1.5 min-w-0"
            style={{ color: "var(--orchestr-ink-subtle)" }}
          >
            <span className="truncate" title={schema?.support?.reason}>
              {nodeIsTrigger(node) ? triggerKindLabel(node.node_type) : getNodeTypeLabel(node.node_type ?? "")}
            </span>
            <SupportBadge support={schema?.support} />
            <span aria-hidden>·</span>
            {/* The node id IS the reference key, so it's shown to make `{{id}}` legible. */}
            <span className="font-mono truncate" title={`Reference this step as {{${node.id}}}`}>
              {node.id}
            </span>
          </div>
        </div>
        <button
          onClick={onClose}
          aria-label="Close step settings"
          className="bg-transparent border-none p-0 cursor-pointer"
          style={{ color: "var(--orchestr-ink-subtle)" }}
        >
          <X size={14} />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-3.5 pb-3 space-y-2.5 min-h-0">
        {/* A broken step's config below is suppressed, since none of it can run. */}
        {isBroken && (
          <div
            className="rounded-lg py-2 px-2.5 text-[11px] flex items-start gap-1.5"
            style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-danger)" }}
            role="alert"
            data-testid="node-broken-banner"
          >
            <AlertTriangle size={13} className="shrink-0 mt-[1px]" />
            <div className="min-w-0 flex-1">
              <span>
                <span className="font-semibold">
                  “{node.node_type}” isn’t in the action catalog — it can’t run.
                </span>{" "}
                It was likely removed or renamed. Delete this step and add the current action in its
                place.
              </span>
              <button
                type="button"
                onClick={() => {
                  deleteWorkflowNode(node.id);
                  onClose();
                }}
                className="mt-2 h-7 px-2.5 flex items-center gap-1 rounded-lg text-[11px] font-medium cursor-pointer"
                style={{ background: "var(--orchestr-danger)", border: "none", color: "var(--orchestr-surface-card)" }}
                data-testid="node-broken-delete"
              >
                <Trash2 size={12} /> Delete this step
              </button>
            </div>
          </div>
        )}
        <WarningsOfStep key={node.id} nodeId={node.id} />
        {schema?.description && !nodeIsTrigger(node) && (
          <p
            className="text-[11px] p-2 rounded-lg leading-relaxed"
            style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
          >
            {withoutAddresses(schema.description)}
          </p>
        )}
        {nodeIsTrigger(node) && (
          <TriggerTypeConfig
            node={node}
            workflowId={workflowId}
            updateIrNode={updateIrNode}
            samples={samples}
            triggerGiven={triggerGiven}
            onTriggerSample={onTriggerSample}
            onClearTriggerSample={() => clearSample("trigger")}
          />
        )}
        {needsConnection && (
          <ConnectionSelectField
            connections={connections}
            account={account}
            settling={settling}
            error={connectionsError ?? runAsError}
            onRetry={reloadAccounts}
            appSlug={appSlug}
            appName={appDisplayName(appSlug ?? "")}
            value={typeof params.connectionId === "string" ? params.connectionId : ""}
            onChange={chooseAccount}
            onConnected={handleConnected}
          />
        )}
        {isIf && (
          <IfEditor
            left={typeof params.left === "string" ? params.left : ""}
            op={typeof params.op === "string" ? params.op : "eq"}
            right={typeof params.right === "string" ? params.right : ""}
            onChange={(patch) => updateIrNode(node.id, { parameters: { ...params, ...patch } })}
            upstream={upstream}
            samples={samples}
            onTriggerSample={onTriggerSample}
          />
        )}
        {isSwitch && (
          <SwitchCasesEditor
            cases={normalizeCases(params.cases)}
            onCasesChange={(next) => commit("cases", next)}
            onAddCase={() => addSwitchCase(node.id)}
            onRemoveCase={(i) => removeSwitchCase(node.id, i)}
            upstream={upstream}
            samples={samples}
            onTriggerSample={onTriggerSample}
          />
        )}
        {isCode && (
          <CodeNodeEditor
            nodeId={node.id}
            language={params.language}
            languageSpec={schema?.parameters?.language}
            languagesLoaded={schemaResolved}
            code={codeValue}
            onLanguageChange={(language) => commit("language", language)}
            onCodeChange={(code) => commit("code", code)}
            upstream={upstream}
          />
        )}
        {isLoop && (
          <LoopEditor
            mode={loopMode}
            items={typeof params.items === "string" ? params.items : ""}
            itemVar={typeof params.item_var === "string" ? params.item_var : ""}
            condition={normalizeCondition(params.condition)}
            maxIterations={params.max_iterations}
            onModeChange={(m) => setLoopMode(node.id, m)}
            onItemsChange={(v) => commit("items", v)}
            onItemVarChange={(v) => commit("item_var", v)}
            onConditionChange={(c) => commit("condition", c)}
            onMaxIterationsChange={(v) => commit("max_iterations", v)}
            upstream={upstream}
            samples={samples}
            onTriggerSample={onTriggerSample}
          />
        )}
        {isAgent && (
          <AgentEditor
            systemPrompt={typeof params.system_prompt === "string" ? params.system_prompt : ""}
            model={agentModelParam(params.model)}
            maxSteps={params.max_steps}
            input={typeof params.input === "string" ? params.input : ""}
            connectionId={typeof params.connectionId === "string" ? params.connectionId : ""}
            onSystemPromptChange={(v) => commit("system_prompt", v)}
            onModelChange={(v) => {
              // Switching provider must clear the connection, or a Claude account rides an OpenAI call.
              const prevProvider = agentModelParam(params.model)?.provider;
              const next: Record<string, unknown> = { ...params, model: v };
              if (v.provider !== prevProvider && typeof next.connectionId === "string") {
                delete next.connectionId;
              }
              updateIrNode(node.id, { parameters: next });
            }}
            onMaxStepsChange={(v) => {
              // Omit the key when cleared, so the compiler applies its own default instead of a null.
              const next = { ...params };
              if (v === undefined) delete next.max_steps;
              else next.max_steps = v;
              updateIrNode(node.id, { parameters: next });
            }}
            onInputChange={(v) => {
              // Empty omits the key, so the compiler applies its whole-trigger-payload fallback.
              const next = { ...params };
              if (v.trim() === "") delete next.input;
              else next.input = v;
              updateIrNode(node.id, { parameters: next });
            }}
            onConnectionChange={chooseAccount}
            connections={connections}
            account={account}
            accountSettling={settling}
            accountsError={connectionsError ?? runAsError}
            onAccountsRetry={reloadAccounts}
            onConnected={handleConnected}
            upstream={upstream}
            samples={samples}
            onTriggerSample={onTriggerSample}
          />
        )}
        {isAgent && workflowJson && (
          <AgentTestPanel
            workflowId={workflowId}
            workflowJson={workflowJson as Record<string, unknown>}
            nodeId={node.id}
            samples={samples}
            onTriggerSample={onTriggerSample}
            onOpenStep={onOpenStep}
          />
        )}
        {isCallWorkflow && (
          <CallWorkflowEditor
            value={typeof params.workflow_id === "string" ? params.workflow_id : ""}
            input={paramsObject(params.input)}
            currentWorkflowId={workflowId}
            isAgentTool={isAgentTool}
            onChange={(id) => {
              // Empty clears the key, or an empty string reads as "configured" to the deploy gate.
              // Retargeting drops the old input: its field names belonged to the old workflow.
              const next = { ...params };
              delete next.input;
              if (id === "") delete next.workflow_id;
              else next.workflow_id = id;
              updateIrNode(node.id, { parameters: next });
            }}
            onInputChange={(input) => updateIrNode(node.id, { parameters: { ...params, input } })}
          />
        )}
        {!isBroken &&
          (keys.length === 0 ? (
          // Triggers are fully configured above, so a trailing "no inputs" line would contradict it.
          !nodeIsTrigger(node) &&
          !needsConnection &&
          !isIf &&
          !isSwitch &&
          !isCode &&
          !isLoop &&
          !isAgent &&
          !isCallWorkflow && (
            <div className="text-[12px]" style={{ color: "var(--orchestr-ink-muted)" }}>
              This step has no inputs.
            </div>
          )
        ) : (
          <>
            {keys.filter((key) => !isOptionalHidden(key)).map(renderParamField)}
            {hiddenOptionalCount > 0 && (
              <button
                type="button"
                onClick={() => setShowOptional(true)}
                className="w-full h-7 flex items-center justify-center gap-1 rounded-lg text-[11px] cursor-pointer bg-transparent"
                style={{ border: "1px dashed var(--orchestr-line)", color: "var(--orchestr-ink-subtle)" }}
                data-testid="show-optional-toggle"
              >
                <Plus size={11} /> Show {hiddenOptionalCount} optional field{hiddenOptionalCount === 1 ? "" : "s"}
              </button>
            )}
            {showOptional && optionalHideableCount > 0 && (
              <button
                type="button"
                onClick={() => setShowOptional(false)}
                className="w-full h-7 flex items-center justify-center rounded-lg text-[11px] cursor-pointer bg-transparent"
                style={{ border: "1px dashed var(--orchestr-line)", color: "var(--orchestr-ink-subtle)" }}
                data-testid="hide-optional-toggle"
              >
                Hide empty optional fields
              </button>
            )}
          </>
          ))}
        {nodeType === "orchestr:loop" && (
          <p
            className="text-[11px] m-0 p-2 rounded-lg leading-relaxed"
            style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
          >
            Wire the <strong>body</strong> (first output) to the steps that run each round, and any
            after-loop steps to the <strong>after</strong> output.{" "}
            {loopMode === "items" ? (
              <>
                In the body, reference the current element as{" "}
                <span className="font-mono">{`{{${loopItemVar}}}`}</span>{" "}and its index as{" "}
                <span className="font-mono">{`{{${loopItemVar}Index}}`}</span>.
              </>
            ) : (
              <>
                The body always runs at least once; after each round the condition is checked against
                that round&apos;s output and the loop repeats <strong>while it holds</strong>, up to{" "}
                <strong>max iterations</strong>. In the body reference the round index as{" "}
                <span className="font-mono">{`{{loopRound}}`}</span>{" "}(0-based) and the previous
                round&apos;s outputs as <span className="font-mono">{`{{loopPrev}}`}</span> (undefined
                on round 1).
              </>
            )}{" "}
            After the loop, this step&apos;s per-round outputs are{" "}
            <span className="font-mono">{`{{${node.id}}}`}</span>.
          </p>
        )}
        {/* Only explained when the {} button is actually on screen, i.e. when earlier steps or variables exist. */}
        {!isBroken && !isCode && (upstream.length > 0 || hasVariables) && !(keys.length > 0 && keys.every(isLiteral)) && (
          <p className="text-[10px] mt-2 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {/* Explicit {" "} required: SWC drops the boundary space in a multi-line JSX run
                containing an HTML entity (swc #11568). */}
            Use the <Braces size={11} className="inline align-[-1px]" />{" "}button on a field to insert{" "}
            {upstream.length > 0 ? (
              <>
                an earlier step&apos;s output{hasVariables && " or a variable"} — or type {"{{step_id.path}}"} yourself ({"{{trigger.path}}"} for
                the trigger).
              </>
            ) : (
              "a variable."
            )}
          </p>
        )}

        {/* The model picks this tool by name + description, so both are editable when it's wired. */}
        {isAgentTool && (
          <div className="pt-2.5 mt-1 space-y-2" style={{ borderTop: "1px solid var(--orchestr-line)" }} data-testid="agent-tool-fields">
            <div className="flex items-center gap-1.5">
              <Wrench size={12} style={{ color: "var(--orchestr-ai)" }} />
              <span className="text-[11px] font-medium" style={{ color: "var(--orchestr-ink)" }}>
                Used as an agent tool
              </span>
            </div>
            <StepField name="Tool name">
              <FieldInput
                type="text"
                value={typeof params.tool_name === "string" ? params.tool_name : ""}
                onChange={(e) => {
                  const next = { ...params };
                  if (e.target.value.trim() === "") delete next.tool_name;
                  else next.tool_name = e.target.value;
                  updateIrNode(node.id, { parameters: next });
                }}
                placeholder={defaultToolName}
                className={FIELD_CLASS}
                style={FIELD_STYLE}
                data-testid="tool-name-input"
              />
              <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
                What the model calls this tool (letters, digits, _ and - survive; empty uses{" "}
                <span className="font-mono">{defaultToolName}</span>).
              </FieldNote>
            </StepField>
            <StepField name="Tool description">
              <FieldTextarea
                value={typeof params.tool_description === "string" ? params.tool_description : ""}
                rows={2}
                onChange={(e) => {
                  const next = { ...params };
                  if (e.target.value.trim() === "") delete next.tool_description;
                  else next.tool_description = e.target.value;
                  updateIrNode(node.id, { parameters: next });
                }}
                placeholder="When should the agent reach for this tool?"
                className="w-full px-2 py-1.5 rounded-lg text-[12px] outline-none resize-y"
                style={FIELD_STYLE}
                data-testid="tool-description-input"
              />
              <FieldNote className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
                Shown to the model — a one-liner here is what makes it pick the right tool.
              </FieldNote>
            </StepField>
          </div>
        )}

        {/* Hidden where the engine wouldn't act on them; what the step holds stays in the document. */}
        {!isBroken && failure.catches && (
          <StepField name="On failure" className="pt-2.5 mt-1" style={{ borderTop: "1px solid var(--orchestr-line)" }}>
            <FieldSelect
              value={params.onError === "continue" ? "continue" : "stop"}
              onChange={(e) => {
                const next = { ...params };
                if (e.target.value === "continue") next.onError = "continue";
                else delete next.onError;
                updateIrNode(node.id, { parameters: next });
              }}
              disabled={hasErrorBranch}
              className="w-full h-8 px-2 rounded-lg text-[12px] outline-none disabled:opacity-45 disabled:cursor-not-allowed"
              style={{
                background: "var(--orchestr-field)",
                border: "1px solid var(--orchestr-line)",
                color: "var(--orchestr-ink)",
              }}
              data-testid="on-failure-select"
            >
              <option value="stop" style={{ background: "var(--orchestr-surface-card)" }}>
                Stop the run
              </option>
              <option value="continue" style={{ background: "var(--orchestr-surface-card)" }}>
                Continue — skip this step&apos;s error
              </option>
            </FieldSelect>
            <FieldNote className="text-[10px] mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {hasErrorBranch
                ? "This step's error output is wired, so the steps there run when it fails, and this setting doesn't apply."
                : params.onError === "continue"
                  ? `If this step errors, the run keeps going — later steps can read {{${node.id}.error.message}}.`
                  : "If this step errors, the run stops here."}
            </FieldNote>
          </StepField>
        )}

        {/* Retries run before the "On failure" policy applies. */}
        {!isBroken && failure.retries && (
          <StepField name="Retry on failure" className="pt-2.5" style={{ borderTop: "1px solid var(--orchestr-line)" }}>
            <div className="flex items-center gap-2">
              <FieldInput
                type="number"
                min={1}
                max={10}
                value={retryAttempts}
                onChange={(e) => setRetry(Math.max(1, Math.min(10, Number(e.target.value) || 1)), retryBackoffMs)}
                className="w-16 h-8 px-2 rounded-lg text-[12px] outline-none"
                style={{
                  background: "var(--orchestr-field)",
                  border: "1px solid var(--orchestr-line)",
                  color: "var(--orchestr-ink)",
                }}
                data-testid="retry-attempts"
              />
              <FieldWords className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                attempts
              </FieldWords>
              {retryAttempts > 1 && (
                <StepField look="after" name={<>ms wait{" "}<span className="sr-only">between tries</span></>}>
                  <FieldInput
                    type="number"
                    min={0}
                    max={60000}
                    step={100}
                    value={retryBackoffMs}
                    onChange={(e) => setRetry(retryAttempts, Math.max(0, Math.min(60000, Number(e.target.value) || 0)))}
                    className="w-20 h-8 px-2 rounded-lg text-[12px] outline-none"
                    style={{
                      background: "var(--orchestr-field)",
                      border: "1px solid var(--orchestr-line)",
                      color: "var(--orchestr-ink)",
                    }}
                    data-testid="retry-backoff"
                  />
                </StepField>
              )}
            </div>
            <FieldNote className="text-[10px] mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {retryHint(isAgent, retryAttempts)}
            </FieldNote>
          </StepField>
        )}

        {canTest && (
          <div className="pt-2.5 mt-1" style={{ borderTop: "1px solid var(--orchestr-line)" }}>
            <button
              type="button"
              onClick={() => test.phase !== "running" && void runTest()}
              disabled={isTestHeld && test.phase !== "running"}
              aria-disabled={test.phase === "running" || undefined}
              title={
                isBroken
                  ? "This step's type isn't in the action catalog, so it can't run."
                  : hasRequiredEmpty
                    ? `Fill the required field${requiredEmptyKeys.length === 1 ? "" : "s"} first: ${requiredEmptyNames}`
                    : (accountRefusal ?? undefined)
              }
              className="w-full h-8 flex items-center justify-center gap-1.5 rounded-lg text-[12px] font-medium cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              style={{
                background: "var(--orchestr-accent-tint)",
                border: "1px solid var(--orchestr-line)",
                color: "var(--orchestr-ink)",
              }}
              data-testid="test-step-button"
            >
              {test.phase === "running" ? (
                <>
                  <SaratiLoader size={13} /> Running…
                </>
              ) : (
                <>
                  <Play size={12} className="align-[-1px]" /> Test this step
                </>
              )}
            </button>
            {/* An empty required field would hit the provider blank and fail obscurely. */}
            {hasRequiredEmpty && (
              <p
                className="text-[10px] m-0 mt-1 leading-snug"
                style={{ color: "var(--orchestr-warning)" }}
                data-testid="test-step-required-block"
              >
                Fill {requiredEmptyNames} before testing this step.
              </p>
            )}
            {/* Without an account the real provider call can only fail, so say why, as the run would. */}
            {accountRefusal !== null && !hasRequiredEmpty && (
              <p
                className="text-[10px] m-0 mt-1 leading-snug"
                style={{ color: "var(--orchestr-warning)" }}
                data-testid="test-step-connection-block"
              >
                {accountRefusal}
              </p>
            )}
            {!isBroken && (
              <p className="text-[10px] m-0 mt-1 leading-snug" style={{ color: "var(--orchestr-ink-subtle)" }}>
                Runs just this step with its current inputs and shows the real output — its fields then
                appear in the data picker of later steps.
              </p>
            )}
            {/* A step test hits the provider for real, so say so, in the shared wording. */}
            {needsConnection && (
              <p
                className="text-[10px] m-0 mt-1 leading-snug flex items-start gap-1"
                style={{ color: "var(--orchestr-warning)" }}
                data-testid="test-step-real-effects"
              >
                <AlertTriangle size={11} className="shrink-0 mt-[1px]" />
                <span>{REAL_RUN_STEP_NOTE}</span>
              </p>
            )}

            {/* Captured output feeds later pickers; PINNING it also skips executing the step. */}
            {Object.prototype.hasOwnProperty.call(samples, node.id) && (
              <div
                className="flex items-center gap-1.5 mt-1.5 text-[10px]"
                style={{ color: "var(--orchestr-ink-muted)" }}
                data-testid="step-pinned-chip"
              >
                <Pin
                  size={10}
                  style={{ color: isPinned ? "var(--orchestr-ai)" : "var(--orchestr-ink-subtle)" }}
                />
                <span>
                  {isPinned
                    ? "Pinned — a run replays this data and does not execute this step."
                    : "Captured — later steps build against this step’s data."}
                </span>
                <button
                  type="button"
                  onClick={() => (isPinned ? unpinStep(node.id) : pinStep(node.id))}
                  className="ml-auto shrink-0 bg-transparent border-none cursor-pointer underline underline-offset-2 p-0"
                  style={{ color: isPinned ? "var(--orchestr-ink-subtle)" : "var(--orchestr-ai)" }}
                  data-testid="step-pin-toggle"
                >
                  {isPinned ? "Unpin" : "Pin for runs"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    clearSample(node.id);
                    setTest({ phase: "idle" });
                  }}
                  className="shrink-0 bg-transparent border-none cursor-pointer underline underline-offset-2 p-0"
                  style={{ color: "var(--orchestr-ink-subtle)" }}
                  data-testid="step-clear-sample"
                >
                  Clear
                </button>
              </div>
            )}

            {test.phase === "asking" && !isTestHeld && (
              <EmptyValuesQuestion
                doc={workflowJson ?? {}}
                missing={testData().missing}
                samples={samples}
                onTriggerSample={onTriggerSample}
                onOpenStep={onOpenStep}
                onRun={() => void runTest(true)}
                onObsolete={() => setTest({ phase: "idle" })}
              />
            )}

            {test.phase === "done" && (
              <div ref={showResult} className="mt-2">
                {test.missing.length > 0 && (
                  <p className="text-[10px] m-0 mb-1 leading-snug" style={{ color: "var(--orchestr-warning)" }}>
                    Empty values were used for {test.missing.map(missingLabel).join(", ")} — test{" "}
                    {test.missing.length === 1 ? "it" : "them"}{" "}first for a real preview.
                  </p>
                )}
                {/* Non-fatal: the step succeeded, so this reads amber rather than error-red. */}
                {test.warnings.length > 0 && (
                  <div
                    className="mb-1.5 rounded-lg px-2 py-1.5 flex items-start gap-1.5"
                    style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
                    data-testid="test-step-warnings"
                  >
                    <AlertTriangle size={12} className="shrink-0 mt-[2px]" />
                    <div className="min-w-0">
                      {test.warnings.map((w, i) => (
                        <p
                          key={i}
                          className={`text-[10.5px] leading-snug break-words m-0 ${i > 0 ? "mt-0.5" : ""}`}
                        >
                          {w}
                        </p>
                      ))}
                    </div>
                  </div>
                )}
                {/* Data panel: what this step received vs what it returned. */}
                <div
                  className="inline-flex p-0.5 rounded-lg mb-1.5"
                  style={{ background: "var(--orchestr-surface-raised)", border: "1px solid var(--orchestr-line)" }}
                  role="tablist"
                >
                  {(["input", "output"] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      role="tab"
                      aria-selected={dataTab === t}
                      onClick={() => setDataTab(t)}
                      className="px-2.5 h-6 rounded-md text-[10.5px] font-medium capitalize cursor-pointer border-none transition-colors"
                      style={
                        dataTab === t
                          ? { background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink)" }
                          : { background: "transparent", color: "var(--orchestr-ink-subtle)" }
                      }
                      data-testid={`test-step-tab-${t}`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
                <pre
                  className="text-[10.5px] font-mono m-0 p-2 rounded-lg overflow-auto whitespace-pre-wrap break-words"
                  style={{
                    background: "var(--orchestr-field)",
                    border: "1px solid var(--orchestr-line)",
                    color: "var(--orchestr-ink)",
                    maxHeight: 220,
                  }}
                  data-testid={dataTab === "input" ? "test-step-input" : "test-step-output"}
                >
                  {dataTab === "input"
                    ? Object.keys(test.input ?? {}).length === 0
                      ? "(this step reads no upstream data)"
                      : JSON.stringify(test.input ?? {}, null, 2)
                    : test.output === undefined
                      ? "(this step produced no output)"
                      : JSON.stringify(test.output, null, 2)}
                </pre>
              </div>
            )}

            {test.phase === "error" && (
              <div ref={showResult} role="alert" className="mt-2">
                {test.missing.length > 0 && (
                  <p
                    className="text-[10px] m-0 mb-1 leading-snug"
                    style={{ color: "var(--orchestr-warning)" }}
                    data-testid="test-step-missing-nudge"
                  >
                    {`This step reads ${test.missing.map((m) => `{{${m}}}`).join(", ")} but there's no sample for ${test.missing
                      .map(missingLabel)
                      .join(
                        ", ",
                      )} yet, so empty values were used — that's the usual cause of this failure. Open the data picker ({}) on any field and paste or catch a sample event, then test again.`}
                  </p>
                )}
                <p
                  className="text-[10.5px] m-0 p-2 rounded-lg leading-snug break-words"
                  style={{
                    background: "var(--orchestr-field)",
                    border: "1px solid var(--orchestr-danger)",
                    color: "var(--orchestr-danger)",
                  }}
                  data-testid="test-step-error"
                >
                  {test.message}
                </p>
                {/* The input shows even on failure — that's where the reason usually is. */}
                {Object.keys(test.input ?? {}).length > 0 && (
                  <>
                    <div className="text-[10px] mt-2 mb-1" style={{ color: "var(--orchestr-ink-muted)" }}>
                      Input the step received
                    </div>
                    <pre
                      className="text-[10.5px] font-mono m-0 p-2 rounded-lg overflow-auto whitespace-pre-wrap break-words"
                      style={{
                        background: "var(--orchestr-field)",
                        border: "1px solid var(--orchestr-line)",
                        color: "var(--orchestr-ink)",
                        maxHeight: 200,
                      }}
                      data-testid="test-step-error-input"
                    >
                      {JSON.stringify(test.input ?? {}, null, 2)}
                    </pre>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
