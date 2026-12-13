"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { KeyRound, Palette, Plus, Shield, User, type LucideIcon } from "lucide-react";
import { CreateOrgModal } from "@/components/OrgSwitcher";
import { RetryLink } from "@/components/ui/retry-link";
import { orgSettingsPage, SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { useRetryHandBack } from "@/lib/useRetryHandBack";
import { activeOrgOf, useOrgs } from "@/store/useOrgs";

const ACCOUNT: Array<{ href: string; label: string; Icon: LucideIcon }> = [
  { href: SETTINGS_PAGE.profile, label: "Profile", Icon: User },
  { href: SETTINGS_PAGE.security, label: "Security", Icon: Shield },
  { href: SETTINGS_PAGE.keys, label: "Keys", Icon: KeyRound },
  { href: SETTINGS_PAGE.preferences, label: "Preferences", Icon: Palette },
];

const ITEM =
  "flex items-center gap-2.5 px-2.5 py-1.5 rounded-[10px] text-[13px] font-medium no-underline bg-transparent border-none cursor-pointer text-left min-w-0 shrink-0 max-md:max-w-[60vw] md:shrink scroll-m-1 " +
  "text-[var(--orchestr-ink-muted)] hover:bg-[var(--orchestr-accent-tint)] hover:text-[var(--orchestr-ink)] " +
  "aria-[current=page]:bg-[var(--orchestr-accent-tint)] aria-[current=page]:text-[var(--orchestr-ink)] " +
  "outline-none focus-visible:ring-2 focus-visible:ring-[var(--orchestr-ai)]";

const GROUP =
  "flex flex-row md:flex-col gap-1 md:gap-0.5 shrink-0 md:shrink scroll-m-1 [&+&]:ml-2 [&+&]:pl-2 [&+&]:border-l [&+&]:border-[var(--orchestr-line)] md:[&+&]:m-0 md:[&+&]:p-0 md:[&+&]:border-l-0";

const GROUP_LABEL =
  "max-md:sr-only text-[11px] font-semibold uppercase tracking-wider px-2.5 m-0 mb-1.5";

function Group({ label, ref, children }: { label: string; ref?: React.Ref<HTMLDivElement>; children: React.ReactNode }) {
  const id = useId();
  return (
    <div ref={ref} role="group" aria-labelledby={id} className={GROUP}>
      <p id={id} className={GROUP_LABEL} style={{ color: "var(--orchestr-ink-subtle)" }}>
        {label}
      </p>
      {children}
    </div>
  );
}

function OrganizationGroup({ pathname }: { pathname: string }) {
  const loaded = useOrgs((s) => s.loaded);
  const fetchOrgs = useOrgs((s) => s.fetchOrgs);
  const active = useOrgs(activeOrgOf);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const { retrying, run } = useRetryHandBack(loaded, () => group.current);

  useEffect(() => {
    let live = true;
    void fetchOrgs().then(() => {
      if (live) setFailed(!useOrgs.getState().loaded);
    });
    return () => {
      live = false;
    };
  }, [fetchOrgs]);

  const retry = () => void run(() => fetchOrgs({ force: true }));

  if (!loaded) {
    return (
      <Group label="Organization">
        {failed ? (
          <p className="text-xs m-0 px-2.5 py-1.5 whitespace-nowrap" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {"Couldn't load it. "}
            <RetryLink retrying={retrying} onRetry={retry} className="text-xs" />
          </p>
        ) : (
          <div role="status" aria-label="Loading your organization" className="flex items-center gap-2.5 px-2.5 py-1.5">
            <span className="w-5 h-5 rounded-md shrink-0 animate-pulse" style={{ background: "var(--orchestr-accent-tint)" }} />
            <span className="h-3 w-24 rounded animate-pulse" style={{ background: "var(--orchestr-accent-tint)" }} />
          </div>
        )}
      </Group>
    );
  }

  if (active && !active.is_personal) {
    const href = orgSettingsPage(active.id);
    return (
      <Group label="Organization" ref={group}>
        <NavLink href={href} current={pathname === href}>
          <span
            aria-hidden
            className="w-5 h-5 rounded-md flex items-center justify-center text-[10px] font-semibold shrink-0"
            style={{ background: "var(--orchestr-accent-tint-strong)", color: "var(--orchestr-ink)" }}
          >
            {(active.name.charAt(0) || "O").toUpperCase()}
          </span>
          <span className="truncate">{active.name}</span>
        </NavLink>
      </Group>
    );
  }

  return (
    <>
      <Group label="Organization" ref={group}>
        <div className="flex flex-col max-md:items-start">
          <button type="button" className={`${ITEM} text-xs`} onClick={() => setCreating(true)}>
            <Plus size={13} aria-hidden className="shrink-0" />
            New organization
          </button>
          <p className="text-[11px] leading-4 m-0 mt-1 px-2.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Switch organizations from your account menu.
          </p>
        </div>
      </Group>
      <CreateOrgModal open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

function NavLink({ href, current, children }: { href: string; current: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    const link = ref.current;
    const strip = link?.closest("nav");
    if (!current || !link || !strip || strip.scrollWidth <= strip.clientWidth) return;
    strip.scrollLeft = link.offsetLeft - Math.max(0, (strip.clientWidth - link.offsetWidth) / 2);
  }, [current]);
  return (
    <Link ref={ref} href={href} aria-current={current ? "page" : undefined} className={ITEM}>
      {children}
    </Link>
  );
}

/** Settings' two groups — Account, and the Organization you're working in — as a column, or a strip that scrolls sideways on a phone. */
export default function SettingsNav() {
  const pathname = usePathname() ?? "";
  return (
    <nav
      aria-label="Settings"
      className="relative flex flex-row max-md:items-start md:flex-col gap-0 md:gap-6 overflow-x-auto md:overflow-visible -mx-1 p-1 md:mx-0 md:p-0 md:w-[200px] md:shrink-0 md:sticky md:top-[calc(var(--orchestr-page-header-height)+2.5rem)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      // The browser's focus scroll leaves a keyboard-focused item the phone strip shows in part still part hidden; a press must not slide it from under the pointer.
      onFocus={(e) => e.target.matches(":focus-visible") && e.target.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
    >
      <Group label="Account">
        {ACCOUNT.map(({ href, label, Icon }) => (
          <NavLink key={href} href={href} current={pathname === href}>
            <Icon size={15} aria-hidden className="shrink-0" />
            <span className="truncate">{label}</span>
          </NavLink>
        ))}
      </Group>
      <OrganizationGroup pathname={pathname} />
    </nav>
  );
}
