"use client";

import { useEffect, useState, type RefObject } from "react";
import { Building2, Plus } from "lucide-react";
import { orgLabel, useOrgs } from "@/store/useOrgs";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { MenuChoice, MenuChoices, MenuItem } from "@/components/ui/menu";

/** The account menu's organizations: the one you work in checked, switching to another, and creating one. */
export function OrgMenuSection({ onCreate }: { onCreate: () => void }) {
  const orgs = useOrgs((s) => s.orgs);
  const loaded = useOrgs((s) => s.loaded);
  const activeOrgId = useOrgs((s) => s.activeOrgId);
  const switchOrg = useOrgs((s) => s.switchOrg);
  const fetchOrgs = useOrgs((s) => s.fetchOrgs);

  // The menu can open from any screen; the store dedupes, so this is a no-op
  // when Layout already fetched.
  useEffect(() => {
    fetchOrgs();
  }, [fetchOrgs]);

  const active = orgs.find((o) => (activeOrgId ? o.id === activeOrgId : o.is_personal));

  return (
    <>
      <MenuChoices
        label="Organization"
        value={active?.id ?? ""}
        onChange={(id) => {
          // Switching hard-reloads at "/" (see useOrgs).
          if (id !== active?.id) switchOrg(id);
        }}
      >
        {!loaded && (
          <p className="px-3 py-1.5 m-0 text-[13px]" style={{ color: "var(--orchestr-ink-muted)" }}>
            Loading your organizations…
          </p>
        )}
        {orgs.map((o) => (
          <MenuChoice
            key={o.id}
            value={o.id}
            label={orgLabel(o)}
            mark={
              <span
                className="w-5 h-5 rounded-md flex items-center justify-center text-[10px] font-semibold"
                style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink)" }}
              >
                {o.is_personal ? "P" : (o.name.charAt(0) || "O").toUpperCase()}
              </span>
            }
          />
        ))}
      </MenuChoices>
      <MenuItem opensDialog onSelect={onCreate}>
        <Plus size={13} />
        Create organization
      </MenuItem>
    </>
  );
}

interface CreateOrgModalProps {
  open: boolean;
  onClose: () => void;
  /** Where focus goes on close, when the control that opened it is gone. Defaults to the element focused at open. */
  returnFocusTo?: RefObject<HTMLElement | null>;
}

export function CreateOrgModal({ open, ...body }: CreateOrgModalProps) {
  if (!open) return null;
  return <CreateOrgModalBody {...body} />;
}

// Body split out so the input state mounts fresh on every open.
function CreateOrgModalBody({ onClose, returnFocusTo }: Omit<CreateOrgModalProps, "open">) {
  const createAndSwitch = useOrgs((s) => s.createAndSwitch);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      // Success ends in a hard reload — the modal never needs to close itself.
      await createAndSwitch(trimmed);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create organization");
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      open
      lead={{ icon: <Building2 size={16} />, tone: "accent" }}
      title="Create organization"
      message="A shared workspace for your team. Every member sees its workflows, branches, reviews and runs, and what each step of a run returned."
      confirmLabel={busy ? "Creating..." : "Create"}
      confirmDisabled={!name.trim()}
      busy={busy}
      onConfirm={() => void submit()}
      onCancel={onClose}
      returnFocusTo={returnFocusTo && (() => returnFocusTo.current)}
    >
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          void submit();
        }}
        aria-label="Organization name"
        placeholder="Organization name"
        autoFocus
        className="w-full mt-4 py-2 px-3 rounded-lg text-sm outline-none"
        style={{
          background: "var(--orchestr-accent-tint)",
          border: "1px solid var(--orchestr-line)",
          color: "var(--orchestr-ink)",
        }}
      />
      {error && (
        <p role="alert" className="text-xs mt-2 m-0" style={{ color: "var(--orchestr-danger)" }}>
          {error}
        </p>
      )}
    </ConfirmDialog>
  );
}
