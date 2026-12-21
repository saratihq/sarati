"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { CodeInput } from "@/components/EmailedCode";
import { backupCodeAmiss, factorReady, TOTP_LENGTH, type FactorDraft } from "@/lib/secondFactor";

const BACKUP_FORMAT = "A backup code has 16 characters: the letters A–Z and the digits 2–7.";

const LINK_BUTTON =
  "mt-2 p-0 bg-transparent border-0 cursor-pointer text-xs underline underline-offset-2 disabled:cursor-default disabled:opacity-60";

export interface SecondFactorFieldProps {
  id: string;
  inputRef: RefObject<HTMLInputElement | null>;
  draft: FactorDraft;
  onDraftChange: (draft: FactorDraft) => void;
  /** Called on Enter, and as the last digit of an authenticator code lands; never as a backup code is typed. */
  onSubmit: (draft: FactorDraft) => void;
  busy: boolean;
  invalid: boolean;
  describedBy?: string;
  /** Takes focus as it mounts, as a dialog's only field does. */
  autoFocus?: boolean;
}

/** A code from the authenticator app, or a backup code instead: a letter typed or pasted into the code switches to the backup code, carrying it over. */
export function SecondFactorField({
  id,
  inputRef,
  draft,
  onDraftChange,
  onSubmit,
  busy,
  invalid,
  describedBy,
  autoFocus = false,
}: SecondFactorFieldProps) {
  const shownMode = useRef<FactorDraft["mode"] | null>(autoFocus ? null : draft.mode);
  const [sent, setSent] = useState(false);

  // In the commit that shows the input, as native autoFocus is: a passive effect runs a task later, and keys typed meanwhile miss it.
  useLayoutEffect(() => {
    if (shownMode.current === draft.mode) return;
    shownMode.current = draft.mode;
    inputRef.current?.focus();
  }, [draft.mode, inputRef]);

  const backup = draft.mode === "backup";
  const amiss = backup && backupCodeAmiss(draft.value, sent);
  const formatId = `${id}-format`;
  const change = (next: FactorDraft) => {
    setSent(false);
    onDraftChange(next);
  };
  const switchTo = (mode: FactorDraft["mode"]) => change({ mode, value: "" });

  return (
    <div
      onKeyDown={(e) => {
        if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
        e.preventDefault();
        if (!factorReady(draft)) setSent(true);
        onSubmit(draft);
      }}
    >
      <label htmlFor={id} className="block text-xs mb-1.5 font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
        {backup ? "Backup code" : "Authenticator code"}
      </label>
      {backup ? (
        <input
          ref={inputRef}
          id={id}
          type="text"
          value={draft.value}
          onChange={(e) => change({ mode: "backup", value: e.target.value.toUpperCase() })}
          readOnly={busy}
          maxLength={64}
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          aria-busy={busy || undefined}
          aria-invalid={invalid || amiss || undefined}
          aria-describedby={describedBy ? `${describedBy} ${formatId}` : formatId}
          placeholder="XXXX-XXXX-XXXX-XXXX"
          className="w-full py-2.5 px-3 rounded-lg text-sm font-mono tracking-wider outline-none read-only:opacity-60"
          style={{
            background: "var(--orchestr-accent-tint)",
            border: `1px solid ${invalid || amiss ? "var(--orchestr-danger)" : "var(--orchestr-line)"}`,
            color: "var(--orchestr-ink)",
          }}
        />
      ) : (
        <CodeInput
          id={id}
          inputRef={inputRef}
          value={draft.value}
          onChange={(digits) => {
            change({ mode: "totp", value: digits });
            if (digits.length === TOTP_LENGTH && digits !== draft.value) onSubmit({ mode: "totp", value: digits });
          }}
          onLetters={(typed) => change({ mode: "backup", value: typed.toUpperCase().trim() })}
          busy={busy}
          invalid={invalid}
          describedBy={describedBy ?? ""}
        />
      )}
      {backup && (
        <p
          id={formatId}
          aria-live="polite"
          className={amiss ? "text-[11px] mt-1.5 m-0" : "sr-only"}
          style={{ color: "var(--orchestr-danger)" }}
        >
          {amiss ? BACKUP_FORMAT : ""}
        </p>
      )}
      <button
        type="button"
        className={LINK_BUTTON}
        style={{ color: "var(--orchestr-ink-muted)" }}
        disabled={busy}
        onClick={() => switchTo(backup ? "totp" : "backup")}
      >
        {backup ? "Use your authenticator app instead" : "Use a backup code instead"}
      </button>
    </div>
  );
}
