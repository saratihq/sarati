"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { listTemplates, type TemplateSummary } from "@/api/templates";
import { useNodeIcons } from "@/store/useNodeIcons";
import NodeIcon from "@/components/NodeIcon";
import { Tooltip } from "@/components/ui/term";

const SHOWN = 3;

/** A template that has a line. */
type LinedTemplate = TemplateSummary & { line: NonNullable<TemplateSummary["line"]> };

// One that only lacks a public address opens and runs with its example here, so it keeps its place.
const usable = (t: TemplateSummary) => t.blocked_by.every((blocker) => blocker === "needs_public_url");

/** The templates to offer in place of an empty canvas, at most three, once `wanted`; none until the list answers, or when it doesn't. */
export function useTemplateLines(wanted: boolean): LinedTemplate[] {
  const [templates, setTemplates] = useState<LinedTemplate[]>([]);
  const fetchIcons = useNodeIcons((s) => s.fetchIcons);

  useEffect(() => {
    if (!wanted) return;
    let left = false;
    listTemplates()
      .then((answer) => {
        const lined = answer.templates.filter((t): t is LinedTemplate => t.line !== null);
        lined.sort((a, b) => Number(usable(b)) - Number(usable(a)) || a.line.place - b.line.place);
        const shown = lined.slice(0, SHOWN);
        if (left || shown.length === 0) return;
        setTemplates(shown);
        fetchIcons(shown.map((t) => t.line.icon));
      })
      // New workflow works without them.
      .catch(() => undefined);
    return () => {
      left = true;
    };
  }, [wanted, fetchIcons]);

  return templates;
}

/** "or start from a template" and a line for each: its icon and its name, which opens it on an unsaved canvas. */
export default function TemplateLines({ templates }: { templates: LinedTemplate[] }) {
  if (templates.length === 0) return null;
  return (
    <nav aria-label="Templates" className="flex flex-col items-start text-left">
      <p className="text-[12.5px] m-0 mb-1.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
        or start from a template
      </p>
      {templates.map((template) => (
        // On a narrow screen there is no room beside the names, and it would make the page wider.
        <Tooltip key={template.slug} content={template.outcome} side="right" bubbleClassName="max-md:hidden">
          <Link
            href={`/workflows/compose?template=${encodeURIComponent(template.slug)}`}
            className="-mx-2 px-2 h-11 sm:h-8 flex items-center gap-2.5 rounded-lg text-[14px] whitespace-nowrap no-underline text-[var(--orchestr-ink-muted)] hover:text-[var(--orchestr-ink)] hover:bg-[var(--orchestr-accent-tint)] transition-colors"
          >
            <NodeIcon nodeType={template.line.icon} size={16} />
            {template.title}
          </Link>
        </Tooltip>
      ))}
    </nav>
  );
}
