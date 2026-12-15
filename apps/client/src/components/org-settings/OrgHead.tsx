"use client";

import { useEffect, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import * as api from "@/api/client";
import type { OrgMember, OrgSummary } from "@/api/client";
import { Button } from "@/components/ui/button";
import { useFormPrimary } from "@/components/ui/primary-action";
import { SETTINGS_INPUT, SettingsCard, SettingsPageHead } from "@/components/ui/settings-section";
import { toast } from "@/lib/toast";
import { useOrgs } from "@/store/useOrgs";

function RenameForm({ org, onDone }: { org: OrgSummary; onDone: () => void }) {
  const fetchOrgs = useOrgs((s) => s.fetchOrgs);
  const [draft, setDraft] = useState(org.name);
  const [saving, setSaving] = useState(false);
  const commit = useFormPrimary(true);

  const save = async () => {
    const trimmed = draft.trim();
    if (!trimmed || trimmed === org.name) return onDone();
    setSaving(true);
    try {
      await api.renameOrg(org.id, trimmed);
      toast.success("Organization renamed", `Now "${trimmed}"`);
      await fetchOrgs({ force: true });
      onDone();
    } catch (e) {
      toast.error("Rename failed", e instanceof Error ? e.message : undefined);
      setSaving(false);
    }
  };

  return (
    <form
      className="-mt-4 mb-8"
      onFocus={commit.onFocus}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) onDone();
      }}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <SettingsCard>
        <label htmlFor="org-name" className="block text-xs font-medium mb-1.5" style={{ color: "var(--orchestr-ink-muted)" }}>
          Organization name
        </label>
        <input id="org-name" value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus className={SETTINGS_INPUT} />
        <div className="flex items-center justify-end gap-2 mt-3">
          <Button type="button" variant="ghost" size="sm" disabled={saving} focusableWhenDisabled onClick={onDone}>
            Cancel
          </Button>
          <Button type="submit" variant={commit.variant} size="sm" disabled={!draft.trim()} pending={saving}>
            {saving ? "Saving..." : "Save name"}
          </Button>
        </div>
      </SettingsCard>
    </form>
  );
}

/** The organization page's head: its name, your role and how many are in it, and Rename for an owner or admin. */
export function OrgHead({ org, members }: { org: OrgSummary; members: OrgMember[] | null }) {
  const canManage = org.role === "owner" || org.role === "admin";
  const [renaming, setRenaming] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);

  useEffect(() => {
    if (renaming || !refocus.current) return;
    refocus.current = false;
    opener.current?.focus();
  }, [renaming]);

  const count = members ? ` · ${members.length} ${members.length === 1 ? "member" : "members"}` : "";
  return (
    <>
      <SettingsPageHead
        lead={
          <div
            aria-hidden
            className="w-10 h-10 rounded-lg flex items-center justify-center text-sm font-semibold shrink-0"
            style={{ background: "var(--orchestr-accent-tint-strong)", color: "var(--orchestr-ink)" }}
          >
            {(org.name.charAt(0) || "O").toUpperCase()}
          </div>
        }
        title={org.name}
        description={`Your role: ${org.role}${count}. Everyone in it shares these settings.`}
        aside={
          canManage &&
          !renaming && (
            <Button ref={opener} variant="secondary" size="sm" onClick={() => setRenaming(true)}>
              <Pencil size={12} />
              Rename
            </Button>
          )
        }
      />
      {renaming && (
        <RenameForm
          org={org}
          onDone={() => {
            refocus.current = true;
            setRenaming(false);
          }}
        />
      )}
    </>
  );
}
