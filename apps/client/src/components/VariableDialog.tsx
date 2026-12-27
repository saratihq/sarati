"use client";

import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { ApiError, isGone } from "@/api/client";
import {
  changeVariable,
  createVariable,
  deleteVariable,
  listLiveCodeSteps,
  usersOf,
  type LiveCodeStep,
  type ValueChanges,
  type Variable,
  type VariableType,
  type VariableUser,
  type VariableValue,
} from "@/api/variables";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RefusalNote } from "@/components/ui/refusal-note";
import { SETTINGS_INPUT } from "@/components/ui/settings-section";
import { takenFromCodeSteps } from "@/lib/codeSteps";
import { DEFAULT_PLACE, readTyped, valueIn, VARIABLE_NAME, type ValuePlace } from "@/lib/variableValue";

const TYPES: Array<{ value: VariableType; label: string }> = [
  { value: "text", label: "Text" },
  { value: "number", label: "Number" },
  { value: "boolean", label: "True or false" },
];

const QUIET = { color: "var(--orchestr-ink-subtle)" } as const;
const MUTED = { color: "var(--orchestr-ink-muted)" } as const;
const DANGER = { color: "var(--orchestr-danger)" } as const;
const WARNING = { color: "var(--orchestr-warning)" } as const;
const LINK = "bg-transparent border-none p-0 cursor-pointer text-[11px] underline underline-offset-2";

/** What was typed in each place, by the environment's id, Default's under ""; null where nothing is set. */
type Typed = Record<string, string | null>;
const keyOf = (place: ValuePlace) => place.id ?? "";

/** One choice of a few, side by side: native radios, so the arrow keys move between them. */
function Segments<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className="flex gap-1 rounded-lg p-1" style={{ background: "var(--orchestr-field)" }}>
      {options.map((option) => {
        const on = value === option.value;
        return (
          <label
            key={option.value}
            className="relative flex-1 h-7 px-1 grid place-items-center rounded-md text-xs font-medium cursor-pointer whitespace-nowrap has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-[var(--orchestr-focus)]"
            style={
              on
                ? { background: "var(--orchestr-surface-card)", color: "var(--orchestr-ink)", boxShadow: "0 1px 2px rgba(0,0,0,0.12)" }
                : MUTED
            }
          >
            <input type="radio" name={name} checked={on} onChange={() => onChange(option.value)} className="sr-only" />
            {option.label}
          </label>
        );
      })}
    </div>
  );
}

function ValueField(props: Parameters<typeof ValueInput>[0] & { warning: string | null }) {
  const { warning, ...input } = props;
  return (
    <div>
      <ValueInput {...input} />
      {warning && (
        <p role="status" className="text-[11px] mt-1.5 mb-0 wrap-anywhere" style={WARNING}>
          {warning}
        </p>
      )}
    </div>
  );
}

function ValueInput({
  place,
  type,
  typed,
  autoFocus,
  onChange,
}: {
  place: ValuePlace;
  type: VariableType;
  typed: string | null;
  autoFocus: boolean;
  onChange: (typed: string | null) => void;
}) {
  const id = useId();
  const read = readTyped(type, typed);
  const problem = "problem" in read ? read.problem : null;
  const isSet = problem !== null || ("value" in read && read.value !== null);
  if (type === "boolean") {
    return (
      <div>
        <p className="text-xs font-medium m-0 mb-1.5" style={MUTED}>
          {place.name}
        </p>
        <Segments
          label={place.name}
          options={[
            { value: "unset", label: "Not set" },
            { value: "true", label: "true" },
            { value: "false", label: "false" },
          ]}
          value={isSet ? typed! : "unset"}
          onChange={(next) => onChange(next === "unset" ? null : next)}
        />
      </div>
    );
  }
  const field = {
    id,
    autoFocus,
    value: typed ?? "",
    onChange: (e: { target: { value: string } }) => onChange(e.target.value),
    "aria-invalid": problem !== null || undefined,
    "aria-describedby": `${id}-state`,
    style: { borderStyle: isSet ? "solid" : "dashed" },
  };
  return (
    <div>
      <div className="flex items-baseline gap-2 mb-1.5">
        <label htmlFor={id} className="text-xs font-medium min-w-0 truncate" style={MUTED}>
          {place.name}
        </label>
        <span id={`${id}-state`} className="ml-auto text-[11px] text-right" style={problem ? DANGER : QUIET}>
          {problem ?? (!isSet ? "not set" : typed === "" ? "empty text" : "")}
        </span>
        {type === "text" && !isSet && (
          <button type="button" className={LINK} style={MUTED} aria-label={`Set ${place.name} to empty`} onClick={() => onChange("")}>
            Set to empty
          </button>
        )}
        {isSet && (
          <button type="button" className={LINK} style={MUTED} aria-label={`Remove the value for ${place.name}`} onClick={() => onChange(null)}>
            Remove
          </button>
        )}
      </div>
      {type === "text" ? (
        <textarea {...field} rows={1} className={`${SETTINGS_INPUT} font-mono block resize-none field-sizing-content max-h-40`} />
      ) : (
        <input {...field} inputMode="decimal" autoComplete="off" className={`${SETTINGS_INPUT} font-mono`} />
      )}
    </div>
  );
}

function InUse({ name, users }: { name: string; users: VariableUser[] }) {
  return (
    <>
      <code className="font-mono font-semibold">{name}</code> is in use by{" "}
      {users.map((user, i) => (
        <span key={`${user.workflow_id} ${user.environment}`}>
          {i > 0 && ", "}
          <a
            href={`/workflows/${user.workflow_id}/overview`}
            target="_blank"
            className="font-medium underline underline-offset-2"
            style={{ color: "inherit" }}
          >
            {user.workflow_name}
          </a>
          {` in ${user.environment}`}
        </span>
      ))}
      . First make a version live there that doesn&apos;t use it.
    </>
  );
}

function refusalOf(e: unknown, name: string): ReactNode {
  const users = usersOf(e);
  if (users.length > 0) return <InUse name={name} users={users} />;
  return e instanceof Error ? e.message : "Something went wrong. Try again.";
}

// One value refused refuses them all, so a refusal says that; any other failure may have saved them.
function unsavedOf(e: unknown, name: string): ReactNode {
  const why = refusalOf(e, name);
  if (!(e instanceof ApiError) || e.status < 400 || e.status >= 500) return why;
  return (
    <>
      {typeof why === "string" && !why.endsWith(".") ? `${why}.` : why} Nothing was saved.
    </>
  );
}

/** The values that differ from what `variable` had as the dialog opened: only these are sent, so two people changing two environments don't undo each other. */
function changesOf(variable: Variable | null, places: ValuePlace[], values: Array<VariableValue | null>): ValueChanges {
  const changed = places
    .map((place, i) => ({ place, value: values[i] }))
    .filter(({ place, value }) => value !== (variable ? valueIn(variable, place) : null));
  const inDefault = changed.find(({ place }) => place.id === null);
  const inEach = changed.flatMap(({ place, value }) => (place.id === null ? [] : [[place.id, value] as const]));
  return {
    ...(inDefault ? { default_value: inDefault.value } : {}),
    ...(inEach.length > 0 ? { values: Object.fromEntries(inEach) } : {}),
  };
}

/** Adds a variable, or changes what it holds in each place; the service's refusal is said inside, and what was typed stays. */
export default function VariableDialog({
  variable,
  environments,
  workspace,
  onClose,
  onSaved,
  onDeleted,
  onStale,
  returnFocusTo,
}: {
  /** Null adds one. */
  variable: Variable | null;
  environments: ValuePlace[];
  /** Whose members all read the values; null for a personal workspace, which has only you. */
  workspace: string | null;
  onClose: () => void;
  onSaved: (saved: Variable) => void;
  onDeleted: (name: string) => void;
  /** The variable or an environment it was to be changed in is gone. */
  onStale: () => void;
  returnFocusTo?: () => HTMLElement | null | undefined;
}) {
  const places = [DEFAULT_PLACE, ...environments];
  const [name, setName] = useState(variable?.name ?? "");
  const [type, setType] = useState<VariableType>(variable?.type ?? "text");
  const [typed, setTyped] = useState<Typed>(() =>
    Object.fromEntries(
      places.map((place) => {
        const value = variable && valueIn(variable, place);
        return [keyOf(place), value === null ? null : String(value)];
      }),
    ),
  );
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<ReactNode>(null);
  const [deleting, setDeleting] = useState(false);
  const [codeSteps, setCodeSteps] = useState<LiveCodeStep[] | "failed">([]);
  const nameId = useId();

  const adding = variable === null;
  useEffect(() => {
    if (adding) return;
    let closed = false;
    listLiveCodeSteps()
      .catch(() => "failed" as const)
      .then((steps) => {
        if (!closed) setCodeSteps(steps);
      });
    return () => {
      closed = true;
    };
  }, [adding]);

  const read = places.map((place) => readTyped(type, typed[keyOf(place)] ?? null));
  const values = read.flatMap((one) => ("value" in one ? [one.value] : []));
  const nameFits = VARIABLE_NAME.test(name);
  const ready = values.length === places.length && (variable !== null || nameFits);

  const warningOf = (place: ValuePlace, i: number): string | null => {
    const now = read[i];
    if (!variable || place.id === null || valueIn(variable, place) === null || !("value" in now) || now.value !== null) return null;
    return takenFromCodeSteps(codeSteps === "failed" ? codeSteps : codeSteps.filter((step) => step.environment_id === place.id));
  };

  const send = async (request: () => Promise<void>, refused = refusalOf) => {
    setBusy(true);
    setRefusal(null);
    try {
      await request();
    } catch (e) {
      setRefusal(refused(e, name));
      setBusy(false);
      if (isGone(e)) onStale();
    }
  };

  const save = () => {
    if (!ready || busy) return;
    const changes = changesOf(variable, places, values);
    if (variable && Object.keys(changes).length === 0) onClose();
    else void send(async () => onSaved(await (variable ? changeVariable(name, changes) : createVariable(name, type, changes))), unsavedOf);
  };

  const remove = () =>
    send(async () => {
      try {
        await deleteVariable(name);
      } catch (e) {
        if (!isGone(e)) throw e;
      }
      onDeleted(name);
    });

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const inText = e.target instanceof HTMLTextAreaElement;
    if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement || (inText && (e.metaKey || e.ctrlKey)))) return;
    e.preventDefault();
    save();
  };

  if (deleting) {
    const unchecked = takenFromCodeSteps(codeSteps);
    return (
      <ConfirmDialog
        key="delete"
        open
        title={`Delete ${name}?`}
        message={
          <>
            Its values in every environment go too. Runs that used it keep their copy.
            {unchecked && (
              <span className="block mt-2" style={WARNING}>
                {unchecked}
              </span>
            )}
          </>
        }
        confirmLabel={busy ? "Deleting…" : "Delete variable"}
        destructive
        busy={busy}
        refusal={refusal && <RefusalNote>{refusal}</RefusalNote>}
        onConfirm={() => void remove()}
        onCancel={() => {
          setRefusal(null);
          setDeleting(false);
        }}
        returnFocusTo={returnFocusTo}
      />
    );
  }
  return (
    <ConfirmDialog
      key="edit"
      open
      scrolls
      title={variable ? name : "New variable"}
      message={
        <>
          {workspace === null
            ? "Runs keep a copy of the values they use."
            : `Everyone in ${workspace} can read these. Runs keep a copy of the values they use.`}
          {" For passwords and keys, use a "}
          <a href="/integrations" target="_blank" className="underline underline-offset-2" style={{ color: "var(--orchestr-ink)" }}>
            connection
          </a>
          .
        </>
      }
      confirmLabel={busy ? (variable ? "Saving…" : "Adding…") : variable ? "Save" : "Add variable"}
      confirmDisabled={!ready}
      busy={busy}
      refusal={refusal && <RefusalNote>{refusal}</RefusalNote>}
      alt={
        variable
          ? {
              label: "Delete",
              destructive: true,
              onClick: () => {
                setRefusal(null);
                setDeleting(true);
              },
            }
          : undefined
      }
      onConfirm={save}
      onCancel={onClose}
      returnFocusTo={returnFocusTo}
    >
      <div className="pt-4 pb-1 space-y-4" onKeyDown={onKeyDown}>
        {!variable && (
          <>
            <div>
              <label htmlFor={nameId} className="block text-xs mb-1.5 font-medium" style={MUTED}>
                Name
              </label>
              <input
                id={nameId}
                autoFocus
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={name}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={(name !== "" && !nameFits) || undefined}
                aria-describedby={`${nameId}-rule`}
                className={`${SETTINGS_INPUT} font-mono`}
              />
              <p id={`${nameId}-rule`} className="text-[11px] mt-1.5 mb-0" style={QUIET}>
                <span style={name !== "" && !nameFits ? DANGER : undefined}>Small letters, digits and _, a letter first.</span>{" "}
                The name and type can&apos;t be changed later.
              </p>
            </div>
            <Segments label="Type" options={TYPES} value={type} onChange={setType} />
          </>
        )}
        {places.map((place, i) => (
          <ValueField
            key={keyOf(place)}
            place={place}
            type={type}
            typed={typed[keyOf(place)] ?? null}
            autoFocus={variable !== null && i === 0}
            warning={warningOf(place, i)}
            onChange={(next) => setTyped((all) => ({ ...all, [keyOf(place)]: next }))}
          />
        ))}
      </div>
    </ConfirmDialog>
  );
}
