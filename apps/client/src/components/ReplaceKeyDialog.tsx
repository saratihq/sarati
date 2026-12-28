"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "framer-motion";
import { X } from "lucide-react";
import * as api from "@/api/client";
import type { Connection } from "@/api/client";
import { loadByoApps, unlistedApp, type ByoApp } from "@/lib/byoConnect";
import { rememberOpener } from "@/lib/focusReturn";
import { useDialogKeys } from "@/lib/useDialogKeys";
import { useNodeIcons } from "@/store/useNodeIcons";
import NodeIcon from "./NodeIcon";
import ReplaceKeyForm, { KeyGone } from "./ReplaceKeyForm";
import { SaratiLoader } from "./SaratiLogo";
import { RetryRegion } from "./ui/retry-region";

/** The form for a new key of one connection, opened where its old key was refused, so nobody leaves what they were doing. */
export default function ReplaceKeyDialog({
  connectionId,
  appName,
  account,
  onClose,
}: {
  connectionId: string;
  appName: string;
  /** Whose key was refused, where the reader was just told so. */
  account?: string | null;
  onClose: () => void;
}) {
  const [found, setFound] = useState<{ connection: Connection | null; app: ByoApp } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const [{ connections }, apps] = await Promise.all([api.listConnections(), loadByoApps()]);
      const connection = connections.find((c) => c.id === connectionId) ?? null;
      const slug = connection?.provider ?? "";
      if (connection) void useNodeIcons.getState().fetchIcons([`${slug}.connection`]);
      setFound({ connection, app: apps.find((app) => app.slug === slug) ?? { ...unlistedApp(slug), name: appName } });
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t load this connection");
    }
  }, [connectionId, appName]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() sets state only once it answers
    void load();
  }, [load]);

  const [focusOpener] = useState(rememberOpener);
  useEffect(() => {
    if (!dialog.current?.contains(document.activeElement)) dialog.current?.focus();
    return () => focusOpener();
  }, [focusOpener]);
  useDialogKeys(dialog, () => {
    const modal = document.activeElement?.closest('[aria-modal="true"]');
    // A question opened over this one is answered first.
    if (!modal || modal === dialog.current) onClose();
  });

  const title = `Replace ${appName} key`;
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
        aria-label={title}
        tabIndex={-1}
        initial={{ opacity: 0, scale: 0.97 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.15 }}
        className="rounded-2xl w-full max-w-[480px] max-h-[85vh] flex flex-col overflow-hidden outline-none"
        style={{
          background: "var(--orchestr-surface-raised)",
          border: "1px solid var(--orchestr-line-strong)",
          boxShadow: "0 16px 48px rgba(0,0,0,0.6)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-5 pt-4 pb-3">
          {found?.connection && <NodeIcon nodeType={`${found.connection.provider}.connection`} size={18} />}
          <h2 className="flex-1 min-w-0 text-[15px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="bg-transparent border-none cursor-pointer p-1 rounded-lg shrink-0"
            style={{ color: "var(--orchestr-ink-subtle)" }}
          >
            <X size={16} />
          </button>
        </div>
        <div className="px-5 pb-5 overflow-y-auto min-h-0">
          <RetryRegion error={error} onRetry={load}>
            {found === null ? (
              <div className="flex justify-center py-10">
                <SaratiLoader size={28} />
              </div>
            ) : found.connection ? (
              <ReplaceKeyForm app={found.app} connection={found.connection} called={account ?? undefined} onDone={onClose} />
            ) : (
              <KeyGone app={appName} onDone={onClose} />
            )}
          </RetryRegion>
        </div>
      </motion.div>
    </div>,
    document.body,
  );
}
