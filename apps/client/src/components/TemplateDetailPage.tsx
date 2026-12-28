"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeft } from "lucide-react";
import { ApiError } from "@/api/client";
import { BLOCKER_COPY, getTemplate, type TemplateAccountKind, type TemplateDetail } from "@/api/templates";
import FlowCanvas from "@/components/FlowCanvas";
import TwoFingerCanvas from "@/components/TwoFingerCanvas";
import NodeIcon from "@/components/NodeIcon";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { SaratiLoader } from "@/components/SaratiLogo";
import { appDisplayName } from "@/lib/connections";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useRetryHandBack } from "@/lib/useRetryHandBack";
import { useNodeIcons } from "@/store/useNodeIcons";
import { canMoveEnvPointers, useOrgs } from "@/store/useOrgs";

const ACCOUNT_COPY: Record<TemplateAccountKind, string> = {
  one_click: "a one-click account",
  own_credentials: "an account connected with its own key or token",
  either: "any account for it",
};

const SECTION_HEADING = "text-[13px] font-semibold m-0 mb-2";

function nodeNameOf(workflow: Record<string, unknown>, nodeId: string): string {
  const nodes = Array.isArray(workflow.nodes) ? (workflow.nodes as Array<Record<string, unknown>>) : [];
  const node = nodes.find((n) => n.id === nodeId);
  return typeof node?.name === "string" && node.name ? node.name : nodeId;
}

function SetupNotes({ template, notes }: { template: TemplateDetail; notes: TemplateDetail["setup"] }) {
  return (
    <ul className="m-0 pl-4 flex flex-col gap-1.5 text-[13px]" style={{ color: "var(--orchestr-ink-muted)" }}>
      {notes.map((note) => (
        <li key={`${note.node_id}.${note.field}`}>
          <span style={{ color: "var(--orchestr-ink)" }}>{nodeNameOf(template.workflow, note.node_id)}</span>
          {": "}
          {note.note}
        </li>
      ))}
    </ul>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-6">
      <h2 className={SECTION_HEADING} style={{ color: "var(--orchestr-ink)" }}>
        {title}
      </h2>
      {children}
    </section>
  );
}

/** A template's page: what it does, a preview of its flow, what it needs, and the one way to start from it. */
export default function TemplateDetailPage() {
  const mayPublish = useOrgs(canMoveEnvPointers);
  const params = useParams();
  const slug = typeof params.slug === "string" ? params.slug : "";
  const router = useRouter();
  const [template, setTemplate] = useState<TemplateDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const fetchIcons = useNodeIcons((s) => s.fetchIcons);
  useDocumentTitle(template?.title ?? "Template");

  const asked = useRef(0);
  const load = useCallback(async () => {
    const ask = ++asked.current;
    try {
      const found = await getTemplate(slug);
      if (ask !== asked.current) return;
      setTemplate(found);
      setError(null);
    } catch (e) {
      if (ask !== asked.current) return;
      if (e instanceof ApiError && e.status === 404) {
        setMissing(true);
        setError(null);
      } else setError(e instanceof Error ? e.message : "Couldn't load this template.");
    }
  }, [slug]);
  const handBack = useRetryHandBack(error === null, () => headingRef.current);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() sets state only once it answers
    void load();
  }, [load]);

  useEffect(() => {
    if (!template) return;
    headingRef.current?.focus();
    if (template.node_types.length > 0) fetchIcons(template.node_types);
  }, [template, fetchIcons]);

  const back = (
    <Link
      href="/"
      className="inline-flex items-center gap-1.5 text-[12px] no-underline mb-5"
      style={{ color: "var(--orchestr-ink-muted)" }}
    >
      <ArrowLeft size={13} />
      Dashboard
    </Link>
  );

  if (missing) {
    return (
      <div className="max-w-[880px] mx-auto py-8 px-6">
        {back}
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="text-[20px] font-semibold m-0 mb-2 outline-none"
          style={{ color: "var(--orchestr-ink)" }}
        >
          Template not found
        </h1>
        <p className="text-[13px] m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
          This instance&apos;s release doesn&apos;t include a template called &ldquo;{slug}&rdquo;.
        </p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="max-w-[880px] mx-auto py-8 px-6">
        {back}
        <InlineError message={error} retry={{ handBack, load }} />
      </div>
    );
  }

  if (!template) {
    return (
      <div className="flex flex-col items-center justify-center py-24 gap-4">
        <SaratiLoader size={48} />
        <p className="text-sm m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
          Loading the template…
        </p>
      </div>
    );
  }

  const isModel = (app: string): boolean => template.ai_providers.includes(app);
  const apps = [...template.apps.filter((a) => isModel(a.app)), ...template.apps.filter((a) => !isModel(a.app))];
  const blanks = template.setup.filter((note) => note.blocks_save);
  const optional = template.setup.filter((note) => !note.blocks_save);

  return (
    <div className="max-w-[880px] mx-auto py-8 px-6">
      {back}
      <div className="flex flex-wrap items-start justify-between gap-4 mb-6">
        <div className="min-w-0 max-w-[600px]">
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="text-[22px] font-semibold m-0 outline-none"
            style={{ color: "var(--orchestr-ink)" }}
          >
            {template.title}
          </h1>
          <p className="text-[14px] mt-1.5 m-0 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
            {template.outcome}
          </p>
        </div>
        <Button
          variant="ai"
          disabled={!template.available}
          onClick={() => router.push(`/workflows/compose?template=${encodeURIComponent(template.slug)}`)}
        >
          Use template
        </Button>
      </div>

      {!template.available && (
        <div
          role="status"
          className="flex gap-2.5 py-3 px-4 rounded-xl mb-6"
          style={{ background: "var(--orchestr-warning-tint)" }}
        >
          <AlertTriangle size={15} className="shrink-0 mt-0.5" style={{ color: "var(--orchestr-warning)" }} />
          <div className="text-[12px] leading-relaxed" style={{ color: "var(--orchestr-ink)" }}>
            <p className="m-0 font-medium">This instance can&apos;t run it yet.</p>
            <ul className="m-0 mt-1 pl-4">
              {template.blocked_by.map((blocker) => (
                <li key={blocker}>{BLOCKER_COPY[blocker]}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <div
        className="rounded-xl overflow-hidden mb-6 h-[320px]"
        style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" }}
        aria-label="A preview of the template's steps"
      >
        <TwoFingerCanvas>
          <FlowCanvas workflowIr={template.workflow} fill transparent />
        </TwoFingerCanvas>
      </div>

      <Section title="What it shows">
        <p className="text-[13px] m-0 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
          {template.shows}
        </p>
      </Section>

      <Section title="What you'll connect">
        {template.apps.length === 0 ? (
          <p className="text-[13px] m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
            Nothing — it signs in to no app.
          </p>
        ) : (
          <ul className="m-0 p-0 list-none flex flex-col gap-2">
            {apps.map((need) => (
              <li key={need.app} className="flex items-center gap-2.5 text-[13px]">
                <span
                  className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                  style={{ background: "var(--orchestr-surface-raised)", border: "1px solid var(--orchestr-line)" }}
                >
                  <NodeIcon nodeType={template.node_types.find((t) => t.startsWith(`${need.app}.`)) ?? need.app} size={13} />
                </span>
                <span style={{ color: "var(--orchestr-ink)" }}>{appDisplayName(need.app)}</span>
                <span style={{ color: "var(--orchestr-ink-subtle)" }}>— {ACCOUNT_COPY[need.account]}</span>
              </li>
            ))}
          </ul>
        )}
        {template.apps.length > 0 && (
          <p className="text-[12px] mt-3 m-0 leading-relaxed" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Test runs use your own accounts.{" "}
            {mayPublish ? "When you publish it, you pick the accounts it runs with." : "An owner or admin publishes it, and picks the accounts it runs with."}
          </p>
        )}
      </Section>

      {blanks.length > 0 && (
        <Section title="What you'll fill in">
          <SetupNotes template={template} notes={blanks} />
          <p className="text-[12px] mt-2 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            It saves once {blanks.length === 1 ? "that is" : "those are"} filled in.
          </p>
        </Section>
      )}

      {optional.length > 0 && (
        <Section title="What you may want to change">
          <SetupNotes template={template} notes={optional} />
        </Section>
      )}

      {template.how_to_change.length > 0 && (
        <Section title="How to change it">
          <ul className="m-0 pl-4 flex flex-col gap-1.5 text-[13px]" style={{ color: "var(--orchestr-ink-muted)" }}>
            {template.how_to_change.map((tip) => (
              <li key={tip}>{tip}</li>
            ))}
          </ul>
        </Section>
      )}

      {template.verified_at && (
        <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Run for real against live apps on {template.verified_at} (revision {template.revision}).
        </p>
      )}
    </div>
  );
}
