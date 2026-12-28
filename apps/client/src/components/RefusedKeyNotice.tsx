"use client";

import { useState } from "react";
import type { RefusedKey } from "@/api/client";
import { leaveFocusAround } from "@/lib/focusReturn";
import { refusedKeyText, REPLACED_SINCE } from "@/lib/refusedKey";
import { useRefusalNow } from "@/store/useNewKeys";
import ReplaceKeyDialog from "./ReplaceKeyDialog";
import { Button } from "./ui/button";

/** What the owner of a refused key reads where it failed, with the way to a new one. In the colour of what it stands in. */
export default function RefusedKeyNotice({
  refused,
  where,
  asButton = false,
}: {
  refused: RefusedKey;
  /** Where it was refused, for a trigger live in more than one environment. */
  where?: string;
  /** Whether a new key is what to do next here, and not one way of several. */
  asButton?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const now = useRefusalNow(refused);

  return (
    <div ref={leaveFocusAround} className="wrap-anywhere" data-testid="refused-key">
      {where && `${where}: `}
      {refusedKeyText(now)}
      {now.replaced && <span style={{ color: "var(--orchestr-ink-muted)" }}>{` ${REPLACED_SINCE}`}</span>}
      {!now.replaced && !asButton && (
        <>
          {" "}
          <button
            ref={leaveFocusAround}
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
      {!now.replaced && asButton && (
        <Button ref={leaveFocusAround} variant="secondary" size="sm" className="flex mt-2" onClick={() => setOpen(true)}>
          Replace key
        </Button>
      )}
      {open && (
        <ReplaceKeyDialog connectionId={refused.connection_id} appName={refused.app} account={refused.account} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}
