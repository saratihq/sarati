"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { listTemplates, type TemplateSummary } from "@/api/templates";
import { useNodeIcons } from "@/store/useNodeIcons";
import NodeIcon from "@/components/NodeIcon";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { SaratiLoader } from "@/components/SaratiLogo";
import { appDisplayName } from "@/lib/connections";

const FIRST_ROWS = 6;
const MAX_STACK_ICONS = 4;

const CATEGORY_LABELS: Record<string, string> = {
  "start-here": "Start here",
  "ai-agents": "AI agents",
  engineering: "Engineering",
  "it-ops": "IT ops",
  support: "Support",
  sales: "Sales",
  marketing: "Marketing",
  commerce: "Commerce",
  finance: "Finance",
  hr: "People",
  productivity: "Productivity",
  data: "Data",
  approvals: "Approvals",
  ml: "ML",
};

/** The short facts a card carries: what it needs, in a few words each. */
export function requirementChips(template: TemplateSummary): string[] {
  const apps = template.apps.filter((a) => !template.ai_providers.includes(a.app));
  const chips: string[] = [];
  if (template.apps.length === 0) chips.push("No account needed");
  if (template.ai_providers.length > 0) chips.push("AI key");
  if (apps.length > 0) chips.push(apps.map((a) => appDisplayName(a.app)).join(", "));
  if (template.needs_public_url) chips.push("Needs a public URL");
  return chips;
}

function TemplateCard({ template }: { template: TemplateSummary }) {
  const types = template.node_types.slice(0, MAX_STACK_ICONS);
  return (
    <Link
      href={`/templates/${template.slug}`}
      className="group h-full flex flex-col rounded-xl p-5 no-underline border border-[var(--orchestr-line)] hover:border-[var(--orchestr-line-strong)] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--orchestr-accent-tint-strong)]"
      style={{ background: "var(--orchestr-surface-card)" }}
    >
      <div className="flex items-center mb-3.5">
        {types.map((t, i) => (
          <div
            key={t}
            className={`w-7 h-7 rounded-lg flex items-center justify-center ${i > 0 ? "-ml-1.5" : ""}`}
            style={{
              background: "var(--orchestr-surface-raised)",
              border: "1px solid var(--orchestr-line-strong)",
              zIndex: types.length - i,
            }}
          >
            <NodeIcon nodeType={t} size={15} />
          </div>
        ))}
      </div>
      <h4 className="text-[15px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
        {template.title}
      </h4>
      <p className="text-[12px] mt-1 mb-3 m-0 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
        {template.outcome}
      </p>
      <div className="mt-auto flex flex-wrap gap-1.5">
        {requirementChips(template).map((chip) => (
          <span
            key={chip}
            className="text-[10px] py-[2px] px-1.5 rounded"
            style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
          >
            {chip}
          </span>
        ))}
        {!template.available && (
          <span
            className="text-[10px] py-[2px] px-1.5 rounded font-medium"
            style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
          >
            Can&apos;t run on this instance yet
          </span>
        )}
      </div>
    </Link>
  );
}

/** The dashboard's template gallery: every template this release ships, the ones this workspace can't use flagged and last. */
export default function TemplatesSection() {
  const [templates, setTemplates] = useState<TemplateSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const fetchIcons = useNodeIcons((s) => s.fetchIcons);

  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    listTemplates()
      .then((r) => {
        if (live) setTemplates(r.templates);
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : "Couldn't load the templates.");
      });
    return () => {
      live = false;
    };
  }, [attempt]);

  const retry = () => {
    setError(null);
    setAttempt((n) => n + 1);
  };

  useEffect(() => {
    const types = Array.from(new Set((templates ?? []).flatMap((t) => t.node_types)));
    if (types.length > 0) fetchIcons(types);
  }, [templates, fetchIcons]);

  const categories = useMemo(
    () => Array.from(new Set((templates ?? []).flatMap((t) => t.categories))),
    [templates],
  );
  const shown = useMemo(() => {
    const inCategory = (templates ?? []).filter((t) => !category || t.categories.includes(category));
    return [...inCategory.filter((t) => t.available), ...inCategory.filter((t) => !t.available)];
  }, [templates, category]);

  if (templates !== null && templates.length === 0) return null;

  return (
    <section aria-labelledby="templates-heading" className="mt-12">
      <h3 id="templates-heading" className="text-[17px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
        Start from a template
      </h3>
      <p className="text-[13px] mt-1 mb-4 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
        Workflows that have run for real. Connect your apps, fill in the blanks, and publish.
      </p>

      {error && <InlineError message={error} onRetry={retry} />}

      {!error && templates === null && (
        <div className="flex justify-center py-10">
          <SaratiLoader size={36} />
        </div>
      )}

      {templates !== null && (
        <>
          {categories.length > 1 && (
            <div className="flex flex-wrap gap-1.5 mb-4" role="group" aria-label="Filter templates by category">
              {[null, ...categories].map((key) => (
                <button
                  key={key ?? "all"}
                  onClick={() => setCategory(key)}
                  aria-pressed={category === key}
                  className="px-3 h-7 rounded-lg text-xs font-medium cursor-pointer border-none transition-colors"
                  style={{
                    background: category === key ? "var(--orchestr-accent-tint-strong)" : "transparent",
                    color: category === key ? "var(--orchestr-ink)" : "var(--orchestr-ink-muted)",
                  }}
                >
                  {key ? (CATEGORY_LABELS[key] ?? key) : "All"}
                </button>
              ))}
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {(showAll ? shown : shown.slice(0, FIRST_ROWS)).map((template) => (
              <TemplateCard key={template.slug} template={template} />
            ))}
          </div>
          {!showAll && shown.length > FIRST_ROWS && (
            <div className="flex justify-center mt-6">
              <Button variant="secondary" onClick={() => setShowAll(true)}>
                Show all {shown.length} templates
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
