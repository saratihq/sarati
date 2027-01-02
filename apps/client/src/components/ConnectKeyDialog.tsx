"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "framer-motion";
import { X } from "lucide-react";
import type { Connection } from "@/api/client";
import { AppCredentialForm } from "@/components/ByoConnectForm";
import type { ByoApp } from "@/lib/byoConnect";
import { rememberOpener } from "@/lib/focusReturn";
import { toast } from "@/lib/toast";
import { useDialogKeys } from "@/lib/useDialogKeys";
import { usePlaceHeld } from "@/lib/usePlaceHeld";
import { reloadStepAccounts } from "@/store/useStepAccounts";

const NONE: Connection[] = [];
const NONE_SETTLED = new Set<string>();

/** Where an app's key is entered, over whatever asked for it: a key that works closes it, one that doesn't is told in it. */
export default function ConnectKeyDialog({ app, onClose, onConnected }: { app: ByoApp; onClose: () => void; onConnected?: (connectionId: string) => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useDialogKeys(dialog, onClose);
  usePlaceHeld(dialog);
  // In the first render: by an effect of this one the form has taken the focus.
  const [giveBack] = useState(rememberOpener);
  useEffect(() => () => giveBack(), [giveBack]);
  // What asked for the key goes once its step has an account, and this window with it: so that is asked only as it closes, or when a key's answer comes later.
  const open = useRef(false);
  const saved = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
      if (saved.current) void reloadStepAccounts();
    };
  }, []);
  const keySaved = () => {
    saved.current = true;
    if (!open.current) void reloadStepAccounts();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[300] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.6)", backdropFilter: "blur(4px)" }}
      onClick={onClose}
    >
      <motion.div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label={`Connect ${app.name}`}
        initial={{ opacity: 0, scale: 0.97 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.15 }}
        className="relative rounded-2xl p-5 w-full max-w-[420px] max-h-[calc(100dvh-2rem)] overflow-y-auto"
        style={{
          background: "var(--orchestr-surface-raised)",
          border: "1px solid var(--orchestr-line-strong)",
          boxShadow: "0 16px 48px rgba(0,0,0,0.6)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <AppCredentialForm
          app={app}
          hasEnvProvider={false}
          connections={NONE}
          settled={NONE_SETTLED}
          onConnected={keySaved}
          onDone={(connection, { kind, title, text }) => {
            toast[kind](title, text);
            onClose();
            onConnected?.(connection.id);
          }}
        />
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute top-4 right-4 bg-transparent border-none cursor-pointer p-1 rounded-lg"
          style={{ color: "var(--orchestr-ink-subtle)" }}
        >
          <X size={16} />
        </button>
      </motion.div>
    </div>,
    document.body,
  );
}
