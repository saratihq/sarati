"use client";

import { BookOpen, Bug, CircleHelp, Play } from "lucide-react";
import { GithubMark } from "@/components/ProviderMarks";
import { SaratiLoader } from "@/components/SaratiLogo";
import { Menu, MenuItem, MenuLink } from "@/components/ui/menu";
import { useOpenExample } from "@/lib/useOpenExample";

/** THE quiet outline pill of the header: as tall as its icon buttons, never the page's primary. */
export const HEADER_PILL =
  "inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-full text-xs font-medium whitespace-nowrap no-underline cursor-pointer bg-transparent transition-colors border border-[var(--orchestr-line)] text-[var(--orchestr-ink-muted)] hover:text-[var(--orchestr-ink)] hover:border-[var(--orchestr-line-strong)]";

/** Sarati's repository. */
export const REPO_URL = "https://github.com/saratihq/sarati";

/** Where a problem is reported: a new issue on the repository, which has no issue templates. */
export const REPORT_PROBLEM_URL = `${REPO_URL}/issues/new`;

/** The public documentation. */
export const DOCS_URL = "https://docs.sarati.io";

/** "Star on GitHub" to the repository, in a new tab; it shows no count, so it never calls GitHub. */
export function GitHubStarLink() {
  return (
    <a
      href={REPO_URL}
      target="_blank"
      rel="noreferrer noopener"
      aria-label="Star on GitHub (opens in a new tab)"
      className={`${HEADER_PILL} max-[430px]:w-7 max-[430px]:px-0`}
    >
      <GithubMark className="size-3.5 shrink-0" />
      <span className="max-sm:hidden">Star on GitHub</span>
      <span className="hidden min-[430px]:max-sm:inline">Star</span>
    </a>
  );
}

/** The header's Help: the example, the documentation, and where to report a problem. */
export function HelpMenu() {
  const example = useOpenExample();
  return (
    <Menu
      trigger={
        <button
          type="button"
          aria-label="Help"
          aria-busy={example.opening}
          className="flex items-center justify-center w-7 h-7 rounded-md p-0 border-none bg-transparent cursor-pointer transition-colors text-[var(--orchestr-ink-muted)] hover:bg-[var(--orchestr-accent-tint)] data-[state=open]:bg-[var(--orchestr-accent-tint)] data-[state=open]:text-[var(--orchestr-ink)]"
        >
          {example.opening ? <SaratiLoader size={15} ariaLabel="Opening the example" /> : <CircleHelp size={15} aria-hidden />}
        </button>
      }
    >
      <MenuItem onSelect={example.open}>
        <Play size={13} aria-hidden />
        Open the example
      </MenuItem>
      <MenuLink href={DOCS_URL} label="Documentation" icon={<BookOpen size={13} />} />
      <MenuLink href={REPORT_PROBLEM_URL} label="Report a problem" icon={<Bug size={13} />} />
    </Menu>
  );
}
