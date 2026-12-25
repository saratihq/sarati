"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft } from "lucide-react";
import * as api from "@/api/client";
import type { Connection, KeyQuestion } from "@/api/client";
import { connectionUse, type ConnectionUse } from "@/api/environments";
import { shapeDirectCredential, type ByoApp } from "@/lib/byoConnect";
import { pointAt } from "@/lib/replaceConnection";
import { keyQuestionText, keyReplacedText, whereUsed } from "@/lib/replaceKey";
import { toast } from "@/lib/toast";
import { useShown } from "@/lib/useShown";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { CredentialFields, CredentialForm, Hint, NOTHING_ENTERED, OutcomeNote, type Outcome } from "./CredentialForm";
import NodeIcon from "./NodeIcon";

const QUESTIONS = new Set<string | undefined>(["KEY_UNCHECKED", "CONFIRM_ACCOUNT", "KEY_MODE", "ACCOUNT_UNKNOWN"]);

const questionIn = (e: unknown): KeyQuestion | null =>
  e instanceof api.ApiError && e.status === 409 && QUESTIONS.has(e.code) ? (e.body as KeyQuestion) : null;

/** Puts a new pasted key in a connection's place: it stays the same connection, so whatever uses it goes on. */
export default function ReplaceKeyForm({
  app,
  connection,
  onReplaced,
  onChanged,
  onBack,
}: {
  app: ByoApp;
  connection: Connection;
  onReplaced: () => void;
  /** It isn't as it was last listed. */
  onChanged: () => void;
  onBack: () => void;
}) {
  const [entered, setEntered] = useState(NOTHING_ENTERED);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [question, setQuestion] = useState<KeyQuestion | null>(null);
  const [use, setUse] = useState<ConnectionUse | "unknown" | null>(null);
  const shown = useShown();
  const { id } = connection;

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
      onReplaced();
      setEntered(NOTHING_ENTERED);
      say(keyReplacedText(replaced));
    } catch (e) {
      const asked = questionIn(e);
      if (asked && shown.current) return setQuestion(asked);
      const why = e instanceof Error ? e.message.replace(/([^.!?])$/, "$1.") : "";
      say({
        kind: "error",
        title: `The key of ${pointAt(connection)} wasn’t replaced`,
        text: asked ? `${why} Replace it again to go on.` : why,
      });
      if (api.isGone(e) || (e instanceof api.ApiError && e.code === "KEY_CHANGED")) onChanged();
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

  return (
    <div className="flex flex-col gap-3">
      <button
        onClick={onBack}
        className="self-start inline-flex items-center gap-1 text-[12px] bg-transparent border-none cursor-pointer px-0"
        style={{ color: "var(--orchestr-ink-muted)" }}
      >
        <ChevronLeft size={13} /> Connect an app
      </button>
      <div className="flex items-center gap-2">
        <NodeIcon nodeType={`${app.slug}.connection`} size={22} />
        <div className="text-[14px] font-semibold" style={{ color: "var(--orchestr-ink)" }}>
          Replace {app.name} key
        </div>
      </div>
      <Hint>
        Paste a new key of the same account, and everything that uses {pointAt(connection)} goes on with it. For another
        account, connect it as a new one.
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
            {...keyQuestionText(question, app.name)}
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
