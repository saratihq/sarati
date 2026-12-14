"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "@/lib/toast";

/** The name a download of backup codes is saved under. */
export const BACKUP_CODES_FILE = "sarati-backup-codes.txt";

/** What a download of `codes` holds: the instance they sign in to and the day they were made, then one code per line. */
export function backupCodesText(codes: readonly string[], host: string, madeOn: Date): string {
  return [
    `Sarati backup codes for ${host}`,
    `Made on ${madeOn.toISOString().slice(0, 10)}. Each code signs in once; new codes replace all of these.`,
    "",
    ...codes,
    "",
  ].join("\n");
}

/** Backup codes shown once: selectable, copied all at once, or downloaded as a text file. */
export function BackupCodes({ codes }: { codes: readonly string[] }) {
  const [copied, setCopied] = useState(false);
  const copyButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    copyButton.current?.focus();
  }, [codes]);

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Copy failed — select the codes and copy them manually");
    }
  };

  const download = () => {
    const url = URL.createObjectURL(
      new Blob([backupCodesText(codes, window.location.host, new Date())], { type: "text/plain" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = BACKUP_CODES_FILE;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-[13px] m-0 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
        {
          "Each code signs you in once if you lose your authenticator app. Keep them somewhere safe — they're shown only now, and making new codes replaces all of these."
        }
      </p>
      <ol
        aria-label="Backup codes"
        className="m-0 grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-x-4 gap-y-1.5 rounded-lg px-4 py-3 list-none font-mono text-[13px] whitespace-nowrap tabular-nums select-text"
        style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink)" }}
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ol>
      <div className="flex gap-2">
        <Button ref={copyButton} variant="secondary" size="sm" onClick={() => void copyAll()}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? "Copied" : "Copy all"}
        </Button>
        <Button variant="secondary" size="sm" onClick={download}>
          <Download size={13} />
          Download
        </Button>
      </div>
    </div>
  );
}
