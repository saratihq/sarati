"use client";

import { useRef, useState } from "react";
import type { RefusedKey } from "@/api/client";
import { leaveFocusAround } from "@/lib/focusReturn";
import { refusedKeyText } from "@/lib/refusedKey";
import { useShown } from "@/lib/useShown";
import { reloadStepAccounts } from "@/store/useStepAccounts";
import ReplaceKeyDialog from "./ReplaceKeyDialog";

/** What the owner of a refused key reads where it failed, with the way to a new one. In the colour of what it stands in. */
export default function RefusedKeyNotice({
  refused,
  where,
  onReplaced,
}: {
  refused: RefusedKey;
  /** Where it was refused, for a trigger live in more than one environment. */
  where?: string;
  /** Called once the person has read that the key was replaced. */
  onReplaced?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [replacedHere, setReplacedHere] = useState(false);
  const done = useRef(false);
  const shown = useShown();
  const now: RefusedKey = replacedHere ? { ...refused, account: null, replaced: true } : refused;

  const tell = () => {
    if (!done.current) return;
    done.current = false;
    if (shown.current) setReplacedHere(true);
    void reloadStepAccounts();
    onReplaced?.();
  };

  return (
    <div ref={leaveFocusAround} className="wrap-anywhere" data-testid="refused-key">
      {where && `${where}: `}
      {refusedKeyText(now)}
      {!now.replaced && (
        <>
          {" "}
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="bg-transparent border-none p-0 cursor-pointer font-medium underline underline-offset-2"
            style={{ color: "var(--orchestr-ink)" }}
          >
            Replace key
          </button>
        </>
      )}
      {now.note && !now.replaced && (
        <div className="mt-0.5" style={{ color: "var(--orchestr-ink-muted)" }}>
          {now.note}
        </div>
      )}
      {open && (
        <ReplaceKeyDialog
          connectionId={refused.connection_id}
          appName={refused.app}
          onReplaced={() => {
            done.current = true;
            if (!shown.current) tell();
          }}
          onClose={() => {
            setOpen(false);
            tell();
          }}
        />
      )}
    </div>
  );
}
