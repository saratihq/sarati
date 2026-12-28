"use client";

import type { ReactNode } from "react";
import { keyHintOf, personalTokenOf, type ByoApp } from "@/lib/byoConnect";
import type { ToastKind } from "@/lib/toast";
import { Input } from "@/components/ui/input";
import LinkedText from "./LinkedText";

/** What was typed into {@link CredentialFields}. */
export interface CredentialEntered {
  token: string;
  username: string;
  password: string;
}

export const NOTHING_ENTERED: CredentialEntered = { token: "", username: "", password: "" };

/** How a try went, said in the form itself. */
export interface Outcome {
  kind: ToastKind;
  title: string;
  text?: string;
  /** What `text` is about, one by one. */
  each?: string[];
}

export function CredentialForm({ onSubmit, children }: { onSubmit: () => Promise<void>; children: ReactNode }) {
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void onSubmit();
      }}
    >
      {children}
    </form>
  );
}

/** The key an app takes, as its scheme has it: a username and password, or one secret. */
export function CredentialFields({
  app,
  entered,
  onChange,
}: {
  app: ByoApp;
  entered: CredentialEntered;
  onChange: (entered: CredentialEntered) => void;
}) {
  const { scheme } = app;
  if (scheme.type === "basic") {
    return (
      <>
        <Field label="Username">
          <Input
            autoFocus
            value={entered.username}
            onChange={(e) => onChange({ ...entered, username: e.target.value })}
            aria-describedby={scheme.usernameHint ? "byo-username-hint" : undefined}
            data-testid="byo-username"
          />
        </Field>
        {scheme.usernameHint && <Hint id="byo-username-hint">{scheme.usernameHint}</Hint>}
        <Field label="Password">
          <Input
            type="password"
            value={entered.password}
            onChange={(e) => onChange({ ...entered, password: e.target.value })}
            aria-describedby={scheme.passwordHint ? "byo-password-hint" : undefined}
            autoComplete="off"
            data-testid="byo-password"
          />
        </Field>
        {scheme.passwordHint && <Hint id="byo-password-hint">{scheme.passwordHint}</Hint>}
      </>
    );
  }
  const personalToken = personalTokenOf(app);
  const keyHint = keyHintOf(app);
  return (
    <>
      <Field label={personalToken?.label ?? (scheme.type === "apiKey" ? "API key" : "Secret")}>
        <Input
          type="password"
          autoFocus
          value={entered.token}
          onChange={(e) => onChange({ ...entered, token: e.target.value })}
          placeholder={personalToken ? "Paste your token" : "Paste your key"}
          aria-describedby={personalToken || keyHint ? "byo-token-hint" : undefined}
          autoComplete="off"
          data-testid="byo-token"
        />
      </Field>
      {personalToken && (
        <Hint id="byo-token-hint">
          {personalToken.where} It works for triggers and for Sarati’s own {app.name} steps. Steps that need a one-click
          account say so.
        </Hint>
      )}
      {keyHint && (
        <Hint id="byo-token-hint">
          <LinkedText text={keyHint} />
        </Hint>
      )}
      {scheme.type === "apiKey" && !keyHint && (
        <Hint>
          Sent as the <code>{scheme.name}</code> {scheme.in === "query" ? "query parameter" : "header"}
          {scheme.prefix ? ` with the “${scheme.prefix}” prefix` : ""}.
        </Hint>
      )}
    </>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[11px] font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
        {label}
      </span>
      {children}
    </label>
  );
}

export function Hint({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
      {children}
    </p>
  );
}

const OUTCOME_COLOR: Record<ToastKind, string> = {
  success: "var(--orchestr-success)",
  error: "var(--orchestr-danger)",
  warning: "var(--orchestr-warning)",
  info: "var(--orchestr-ink)",
};

export function OutcomeNote({ kind, title, text, each = [] }: Outcome) {
  return (
    <div role={kind === "error" ? "alert" : "status"} data-testid="byo-outcome" className="text-[12px] wrap-anywhere">
      <p className="m-0 font-medium" style={{ color: OUTCOME_COLOR[kind] }}>
        {title}
      </p>
      {text && (
        <p className="m-0 mt-0.5" style={{ color: "var(--orchestr-ink-muted)" }}>
          {text}
        </p>
      )}
      {each.length > 0 && (
        <ul className="m-0 mt-0.5 pl-4 list-disc" style={{ color: "var(--orchestr-ink-muted)" }}>
          {each.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
