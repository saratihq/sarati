"use client";

import { createContext, useContext, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { DropdownMenu } from "radix-ui";
import { Check, ExternalLink } from "lucide-react";

const ITEM =
  "w-full flex items-center gap-2 px-3 py-2 text-xs cursor-pointer select-none text-[var(--orchestr-ink-muted)] data-[highlighted]:bg-[var(--orchestr-accent-tint-strong)] data-[highlighted]:text-[var(--orchestr-ink)] data-[disabled]:opacity-50 data-[disabled]:cursor-not-allowed";

const SEARCH_FOR_MS = 1000;

const OpenAfterClose = createContext<(open: () => void) => void>(() => {});

const nameOf = (item: HTMLElement) => (item.dataset.label ?? item.textContent ?? "").toLowerCase();

function nextMatch(items: HTMLElement[], search: string, current: Element | null): HTMLElement | undefined {
  const prefix = [...search].every((letter) => letter === search[0]) ? search[0] : search;
  const from = Math.max(items.indexOf(current as HTMLElement), 0);
  const order = [...items.slice(from), ...items.slice(0, from)];
  return (prefix.length === 1 ? order.filter((item) => item !== current) : order).find((item) => nameOf(item).startsWith(prefix));
}

/** Typing in a list of `menuitem` rows moves the focus to the one whose `data-label`, or text, starts with what was typed. */
export function useTypeahead() {
  const search = useRef("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const reset = () => {
    clearTimeout(timer.current);
    search.current = "";
  };
  // In capture, ahead of each item's own keys: a space typed mid-name is part of the name, not a choice.
  const onKeyDownCapture = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key.length !== 1 || e.ctrlKey || e.altKey || e.metaKey || (e.key === " " && search.current === "")) return;
    // Radix's own typed search loses its buffer to the production minifier, so each key would start over.
    e.preventDefault();
    clearTimeout(timer.current);
    search.current += e.key.toLowerCase();
    timer.current = setTimeout(reset, SEARCH_FOR_MS);
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([data-disabled])'));
    nextMatch(items, search.current, document.activeElement)?.focus();
  };
  return { reset, onKeyDownCapture };
}

/** THE menu behind a button: arrows, Home/End and typing move through it, the choice they reach ringed; Escape, Tab or a choice closes it, focus back on its button. */
export function Menu({
  trigger,
  children,
}: {
  /** The button that opens it, and names it. */
  trigger: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const afterClose = useRef<(() => void) | null>(null);
  const typeahead = useTypeahead();
  const openChange = (next: boolean) => {
    typeahead.reset();
    setOpen(next);
  };
  return (
    <DropdownMenu.Root open={open} onOpenChange={openChange}>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={8}
          collisionPadding={8}
          onPointerMove={(e) => (e.currentTarget.dataset.menuPointer = "")}
          onKeyDownCapture={(e) => {
            delete e.currentTarget.dataset.menuPointer;
            typeahead.onKeyDownCapture(e);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Tab") return;
            e.preventDefault();
            openChange(false);
          }}
          onCloseAutoFocus={(e) => {
            const next = afterClose.current;
            if (!next) return;
            afterClose.current = null;
            e.preventDefault();
            next();
          }}
          className="w-56 max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto rounded-lg py-1 z-[200] outline-none"
          style={{ background: "var(--orchestr-surface-raised)", border: "1px solid var(--orchestr-line)" }}
        >
          <OpenAfterClose.Provider value={(next) => (afterClose.current = next)}>{children}</OpenAfterClose.Provider>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** One choice in a {@link Menu}. */
export function MenuItem({
  onSelect,
  opensDialog = false,
  children,
}: {
  onSelect: () => void;
  /** It opens a dialog, which takes focus and hands it back itself: it opens once the menu has let go of focus, which then stays put. */
  opensDialog?: boolean;
  children: ReactNode;
}) {
  const openAfterClose = useContext(OpenAfterClose);
  return (
    <DropdownMenu.Item data-menu-item className={ITEM} onSelect={() => (opensDialog ? openAfterClose(onSelect) : onSelect())}>
      {children}
    </DropdownMenu.Item>
  );
}

/** A choice in a {@link Menu} that opens `href` in a new tab, named by `label` alone, which is what typing matches. */
export function MenuLink({ href, label, icon }: { href: string; label: string; icon: ReactNode }) {
  return (
    <DropdownMenu.Item asChild data-menu-item data-label={label} className={`${ITEM} no-underline`}>
      <a href={href} target="_blank" rel="noreferrer noopener">
        <span aria-hidden className="flex shrink-0">
          {icon}
        </span>
        <span className="flex-1">
          {label}
          <span className="sr-only"> (opens in a new tab)</span>
        </span>
        <ExternalLink size={11} aria-hidden className="shrink-0 opacity-70" />
      </a>
    </DropdownMenu.Item>
  );
}

/** Choices of which one is current, like the workspace you work in, under a heading. */
export function MenuChoices({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenu.RadioGroup aria-label={label} value={value} onValueChange={onChange}>
      <DropdownMenu.Label
        className="px-3 pt-1.5 pb-1 m-0 text-[10px] font-semibold uppercase tracking-wider"
        style={{ color: "var(--orchestr-ink-subtle)" }}
      >
        {label}
      </DropdownMenu.Label>
      {children}
    </DropdownMenu.RadioGroup>
  );
}

/** One of {@link MenuChoices}, named by `label` alone, which is what typing matches; checked when it is the current one. */
export function MenuChoice({
  value,
  label,
  mark,
}: {
  value: string;
  label: string;
  /** Shown before the label, never read as part of it. */
  mark: ReactNode;
}) {
  return (
    <DropdownMenu.RadioItem
      value={value}
      data-menu-item
      data-label={label}
      className={`${ITEM} data-[state=checked]:text-[var(--orchestr-ink)]`}
    >
      <span aria-hidden className="flex shrink-0">
        {mark}
      </span>
      <span className="flex-1 truncate">{label}</span>
      <DropdownMenu.ItemIndicator className="ml-auto flex">
        <Check size={12} style={{ color: "var(--orchestr-success)" }} />
      </DropdownMenu.ItemIndicator>
    </DropdownMenu.RadioItem>
  );
}

/** What the menu is about, above its choices; not one of them. */
export function MenuHeading({ children }: { children: ReactNode }) {
  return <DropdownMenu.Label className="px-3 py-2">{children}</DropdownMenu.Label>;
}

/** A line between groups of choices. */
export function MenuSeparator() {
  return <DropdownMenu.Separator className="h-px my-1" style={{ background: "var(--orchestr-line)" }} />;
}
