"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as api from "@/api/client";
import type { Connection, KeyQuestion } from "@/api/client";
import { connectionUse, type ConnectionUse } from "@/api/environments";
import { shapeDirectCredential, type ByoApp } from "@/lib/byoConnect";
import { pointAt } from "@/lib/replaceConnection";
import { keyQuestionText, keyReplacedText, startsTriggers, whereUsed } from "@/lib/replaceKey";
import { toast } from "@/lib/toast";
import { useShown } from "@/lib/useShown";
import { announceNewKey } from "@/store/useNewKeys";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { CredentialFields, CredentialForm, Hint, NOTHING_ENTERED, OutcomeNote, type Outcome } from "./CredentialForm";

const QUESTIONS = new Set<string | undefined>(["KEY_UNCHECKED", "CONFIRM_ACCOUNT", "KEY_MODE", "ACCOUNT_UNKNOWN"]);

const questionIn = (e: unknown): KeyQuestion | null =>
  e instanceof api.ApiError && e.status === 409 && QUESTIONS.has(e.code) ? (e.body as KeyQuestion) : null;

/** All there is left to read, and the way out. */
function Ended({ outcome, onDone }: { outcome: Outcome; onDone: () => void }) {
  return (
    <div className="flex flex-col gap-3">
      <OutcomeNote {...outcome} />
      <div className="flex justify-end pt-1">
        <Button autoFocus variant="ai" size="sm" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

const goneText = (app: string): Outcome => ({
  kind: "warning",
  title: "This connection was removed",
  text: `So its key can’t be replaced. To go on, connect ${app} as a new one under Integrations.`,
});

/** Stands in the form's place once its connection was removed elsewhere. */
export function KeyGone({ app, onDone }: { app: string; onDone: () => void }) {
  return <Ended outcome={goneText(app)} onDone={onDone} />;
}

/** Puts a new pasted key in a connection's place: it stays the same connection, so whatever uses it goes on. Once it did, only what became of it is left. */
export default function ReplaceKeyForm({
  app,
  connection,
  called = pointAt(connection),
  onReplaced,
  onChanged,
  onDone,
}: {
  app: ByoApp;
  connection: Connection;
  /** What the reader was just told its account is called, where that isn't the connection's own name. */
  called?: string;
  /** At once, for what stands behind the form and stays there. */
  onReplaced?: () => void;
  /** It isn't as it was last listed. */
  onChanged?: () => void;
  onDone: () => void;
}) {
  const [entered, setEntered] = useState(NOTHING_ENTERED);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [ended, setEnded] = useState(false);
  const [question, setQuestion] = useState<KeyQuestion | null>(null);
  const [use, setUse] = useState<ConnectionUse | "unknown" | null>(null);
  const shown = useShown();
  const { id } = connection;

  // Told as the form is left: a place it was opened from drops its refusal on hearing this, and the form with it.
  const untold = useRef<number | null>(null);
  const tell = useCallback(() => {
    if (untold.current !== null) announceNewKey(id, untold.current);
    untold.current = null;
  }, [id]);
  useEffect(() => tell, [tell]);

  useEffect(() => {
    let left = false;
    connectionUse(id).then(
      (answer) => !left && setUse(answer),
      () => !left && setUse("unknown"),
    );
    return () => {
      left = true;
    };
  }, [id]);

  // The answer can come after the dialog was closed.
  const say = (said: Outcome) => {
    setOutcome(said);
    if (!shown.current) toast.about(id, said.kind, said.title, [said.text, ...(said.each ?? [])].filter(Boolean).join(" ") || undefined);
  };

  const credential = shapeDirectCredential(app.scheme, entered);

  const replace = async (confirmed?: string) => {
    if (!credential || busy) return;
    setBusy(true);
    setOutcome(null);
    setQuestion(null);
    try {
      const replaced = await api.replaceKey(id, { credential, confirmed });
      untold.current = replaced.key_revision;
      if (!shown.current) tell();
      onReplaced?.();
      setEnded(true);
      say(keyReplacedText(replaced, called));
    } catch (e) {
      const asked = questionIn(e);
      if (asked && shown.current) return setQuestion(asked);
      if (api.isGone(e)) {
        setEnded(true);
        say(goneText(app.name));
        return onChanged?.();
      }
      const why = e instanceof Error ? e.message.replace(/([^.!?])$/, "$1.") : "";
      say({
        kind: "error",
        title: `The key of ${called} wasn’t replaced`,
        text: asked ? `${why} Replace it again to go on.` : why,
      });
      if (e instanceof api.ApiError && e.code === "KEY_CHANGED") onChanged?.();
    } finally {
      setBusy(false);
    }
  };

  const places = use && use !== "unknown" ? whereUsed(use) : [];
  const usedIn = places.length > 0 && (
    <div className="text-[11px] wrap-anywhere" style={{ color: "var(--orchestr-ink-muted)" }} data-testid="key-used-in">
      Used in
      <ul className="m-0 mt-0.5 pl-4 list-disc">
        {places.map((place) => (
          <li key={place}>{place}</li>
        ))}
      </ul>
    </div>
  );

  if (ended && outcome) return <Ended outcome={outcome} onDone={onDone} />;

  return (
    <div className="flex flex-col gap-3">
      <Hint>
        Paste a new key for {called}. Everything that uses this account goes on with it. For another account, connect it as
        a new one.
      </Hint>
      {usedIn}
      {use === "unknown" && <Hint>Couldn’t load which environments use it.</Hint>}
      <CredentialForm onSubmit={() => replace()}>
        <CredentialFields app={app} entered={entered} onChange={setEntered} />
        {outcome && !busy && <OutcomeNote {...outcome} />}
        <div className="flex justify-end pt-1">
          <Button type="submit" variant="ai" size="sm" disabled={!credential} focusableWhenDisabled pending={busy}>
            {busy ? "Replacing…" : "Replace key"}
          </Button>
        </div>
      </CredentialForm>
      {question &&
        // The dialog's backdrop blur would hold a fixed overlay inside it.
        createPortal(
          <ConfirmDialog
            open
            {...keyQuestionText(question, app.name, !use || use === "unknown" || startsTriggers(use))}
            confirmLabel="Replace key"
            cancelLabel="Keep the old key"
            landOnCancel
            onConfirm={() => void replace(question.confirm)}
            onCancel={() => setQuestion(null)}
          >
            {usedIn && <div className="mt-3">{usedIn}</div>}
          </ConfirmDialog>,
          document.body,
        )}
    </div>
  );
}
