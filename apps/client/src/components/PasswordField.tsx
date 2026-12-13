"use client";

import { useState, type ReactNode } from "react";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@/api/client";

const INPUT_STYLE = {
  background: "var(--orchestr-accent-tint)",
  border: "1px solid var(--orchestr-line)",
  color: "var(--orchestr-ink)",
} as const;

const charactersShort = (password: string): number => Math.max(0, MIN_PASSWORD_LENGTH - password.length);

const charactersOver = (password: string): number => Math.max(0, password.length - MAX_PASSWORD_LENGTH);

const plural = (n: number) => (n === 1 ? "" : "s");

/** "Password needs 3 more characters" or "Password is 5 characters too long", or null once a new password's length is right. */
export function lengthBlocker(password: string): string | null {
  const short = charactersShort(password);
  if (short > 0) return `Password needs ${short} more character${plural(short)}`;
  const over = charactersOver(password);
  return over > 0 ? `Password is ${over} character${plural(over)} too long` : null;
}

const RULE = `At least ${MIN_PASSWORD_LENGTH} characters — length beats symbols.`;

/** What a new password's hint says, and in which color: green only while nothing refuses it. */
function hintOf(password: string, refused: boolean): { text: string; color: string } {
  if (charactersOver(password) > 0) return { text: `At most ${MAX_PASSWORD_LENGTH} characters.`, color: "var(--orchestr-danger)" };
  if (charactersShort(password) > 0 || refused) return { text: RULE, color: "var(--orchestr-ink-subtle)" };
  return { text: "Long enough.", color: "var(--orchestr-success)" };
}

/** A password input with a Show toggle; a `fresh` one is a new password and says whether its length is right. */
export function PasswordField({
  id,
  label,
  value,
  onChange,
  fresh,
  readOnly,
  autoFocus,
  invalid,
  describedBy,
  placeholder,
  labelAside,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  fresh: boolean;
  readOnly?: boolean;
  autoFocus?: boolean;
  invalid?: boolean;
  /** Ids of anything else describing it, such as an error. */
  describedBy?: string;
  placeholder?: string;
  /** Beside the label, such as a "Forgot password?" link; it comes after the input in tab order. */
  labelAside?: ReactNode;
}) {
  const [shown, setShown] = useState(false);
  const hint = hintOf(value, invalid === true);
  const hintId = `${id}-hint`;
  const described = [fresh && hintId, describedBy].filter(Boolean).join(" ") || undefined;
  return (
    <div className="grid grid-cols-[1fr_auto] items-center gap-y-1.5">
      <label
        htmlFor={id}
        className="col-start-1 row-start-1 block text-xs font-medium"
        style={{ color: "var(--orchestr-ink-muted)" }}
      >
        {label}
      </label>
      <div className="relative col-span-2 row-start-2">
        <input
          id={id}
          type={shown ? "text" : "password"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          readOnly={readOnly}
          required
          autoFocus={autoFocus}
          minLength={fresh ? MIN_PASSWORD_LENGTH : undefined}
          autoComplete={fresh ? "new-password" : "current-password"}
          aria-invalid={invalid || undefined}
          aria-describedby={described}
          className="w-full py-2.5 pl-3 pr-16 rounded-lg text-sm outline-none read-only:opacity-60"
          style={INPUT_STYLE}
          placeholder={placeholder ?? (fresh ? `At least ${MIN_PASSWORD_LENGTH} characters` : "Enter your password")}
        />
        <button
          type="button"
          aria-pressed={shown}
          aria-label="Show password"
          onClick={() => setShown(!shown)}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 h-7 px-2 rounded-md text-xs bg-transparent border-0 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[var(--orchestr-accent-tint-strong)] hover:bg-[var(--orchestr-accent-tint)] aria-pressed:bg-[var(--orchestr-accent-tint-strong)]"
          style={{ color: shown ? "var(--orchestr-ink)" : "var(--orchestr-ink-muted)" }}
        >
          Show
        </button>
      </div>
      {labelAside && <div className="col-start-2 row-start-1 justify-self-end">{labelAside}</div>}
      {fresh && (
        <p id={hintId} className="col-span-2 row-start-3 text-[11px] m-0" style={{ color: hint.color }}>
          {hint.text}
        </p>
      )}
    </div>
  );
}
