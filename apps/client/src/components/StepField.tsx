"use client";

import { createContext, useCallback, useContext, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

/** What ties a control to its field: the visible name points at `id`, the notes under it are its description. */
export interface FieldProps {
  id?: string;
  "aria-describedby"?: string;
  "aria-required"?: true;
}

const Field = createContext<{
  control: FieldProps;
  nameId?: string;
  belongs: (note: HTMLElement) => () => void;
}>({ control: {}, belongs: () => () => {} });

/** Spread onto the control of the `StepField` around it. */
export const useFieldProps = (): FieldProps => useContext(Field).control;
/** The id of the visible name, for a control a `<label>` can't point at. */
export const useFieldNameId = (): string | undefined => useContext(Field).nameId;

const LOOKS = {
  plain: { className: "text-[11px]", gap: "mb-1", color: "var(--orchestr-ink-muted)" },
  small: { className: "text-[10px]", gap: "mb-1", color: "var(--orchestr-ink-muted)" },
  /** In a box that has a heading of its own. */
  inner: { className: "text-[10px]", gap: "mb-0.5", color: "var(--orchestr-ink-subtle)" },
  /** The name comes after its control, as a unit does. */
  after: { className: "text-[11px]", gap: "", color: "var(--orchestr-ink-subtle)" },
};

const inPageOrder = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);

/**
 * One field of a step's settings: its visible words name the control inside and reach it when pressed, and
 * every `FieldNote` inside is read with it. A field within a field is read with the outer one's notes too.
 */
export function StepField({
  name,
  required = false,
  look = "plain",
  action,
  children,
  ...box
}: {
  name: ReactNode;
  required?: boolean;
  look?: keyof typeof LOOKS;
  /** Shown across from the name. */
  action?: ReactNode;
} & ComponentProps<"div">) {
  const id = useId();
  const nameId = `${id}name`;
  const outer = useFieldProps()["aria-describedby"];
  const [notes, setNotes] = useState<HTMLElement[]>([]);
  const belongs = useCallback((note: HTMLElement) => {
    setNotes((all) => [...all, note].sort(inPageOrder));
    return () => setNotes((all) => all.filter((n) => n !== note));
  }, []);
  const describedBy = [...notes.map((n) => n.id), outer].filter(Boolean).join(" ") || undefined;
  const field = useMemo(
    () => ({
      control: { id, "aria-describedby": describedBy, "aria-required": required || undefined } as FieldProps,
      nameId,
      belongs,
    }),
    [id, nameId, describedBy, required, belongs],
  );
  const { className, gap, color } = LOOKS[look];
  const words = (
    <label
      id={nameId}
      htmlFor={id}
      // A code editor isn't a control a label reaches by itself.
      onClick={() => document.getElementById(id)?.focus()}
      className={`block ${className}`}
      style={{ color }}
    >
      {name}
      {required && <span aria-hidden> *</span>}
    </label>
  );
  return (
    <Field value={field}>
      {look === "after" ? (
        <div className="flex items-center gap-2" {...box}>
          {children}
          {words}
        </div>
      ) : (
        <div {...box}>
          <div className={`flex items-center justify-between ${gap}`}>
            {words}
            {action}
          </div>
          {children}
        </div>
      )}
    </Field>
  );
}

/** Further words for the field around it, such as a unit after it. */
export function FieldWords(props: ComponentProps<"label">) {
  return <label htmlFor={useFieldProps().id} {...props} />;
}

/** A hint or an error under a field, read with it. */
export function FieldNote({ ref, ...props }: ComponentProps<"p">) {
  const id = useId();
  const note = useRef<HTMLParagraphElement>(null);
  const { belongs } = useContext(Field);
  useLayoutEffect(() => (note.current ? belongs(note.current) : undefined), [belongs]);
  useImperativeHandle(ref, () => note.current!, []);
  return <p ref={note} id={id} {...props} />;
}

export function FieldInput(props: ComponentProps<"input">) {
  return <input {...useFieldProps()} {...props} />;
}

export function FieldTextarea(props: ComponentProps<"textarea">) {
  return <textarea {...useFieldProps()} {...props} />;
}

export function FieldSelect(props: ComponentProps<"select">) {
  return <select {...useFieldProps()} {...props} />;
}
