"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Bot } from "lucide-react";
import * as api from "@/api/client";
import { AgentChoiceGroup } from "@/components/AgentChoiceGroup";
import { AuthHeading, AuthShell } from "@/components/AuthShell";
import { ChoiceCard } from "@/components/ChoiceCard";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { SETTINGS_INPUT } from "@/components/ui/settings-section";
import { CHOICE_SCOPES, isAgentChoice, type AgentChoice } from "@/lib/mcpConnect";
import { resumeHref, takeResumeFlag, takeResumeParam } from "@/lib/resumeFlag";
import { canTick, FIRST_TICKS, keptTicks, TEAM_TICKS, teamScopes, TICKS, ticksFrom, toggled, type TeamTick } from "@/lib/teamAgent";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

/** The flag a confirm-it's-you round trip comes back with, to approve with the choice it carries. */
export const APPROVE_FLAG = "approve-agent";

const WHY_REVERIFY = "An assistant you approve acts as you until you revoke it, so approving one needs you to confirm it's you.";

const HEADLINE = "Let an assistant use Sarati?";
const SUBTITLE = "Approve only an assistant you started just now.";

const MUTED = { color: "var(--orchestr-ink-muted)" };
const INK = { color: "var(--orchestr-ink)" };

/** Why the service sent a person here without a request to answer. */
type Problem = "client" | "redirect" | "request" | "unavailable" | "missing" | "ended";

const PROBLEM: Record<Problem, { title: string; line: string }> = {
  client: {
    title: "This assistant can’t connect",
    line: "Sarati couldn’t confirm which assistant this is. Start again from your assistant, or connect it with an API key.",
  },
  redirect: {
    title: "This assistant can’t connect",
    line: "The assistant asked to send you somewhere it never registered. Start again from your assistant, or connect it with an API key.",
  },
  request: {
    title: "This assistant can’t connect",
    line: "The assistant sent a sign-in request Sarati can’t accept. Start again from your assistant, or connect it with an API key.",
  },
  unavailable: {
    title: "Assistant sign-in is off",
    line: "This Sarati has no public address set, so assistants connect to it with an API key.",
  },
  missing: { title: "This link is incomplete", line: "Start again from your assistant." },
  ended: { title: "This request has ended", line: "It was answered, or waited too long. Start again from your assistant." },
};

const isProblem = (value: string | null): value is Problem => value !== null && Object.hasOwn(PROBLEM, value);

type Load =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "problem"; problem: Problem }
  | { kind: "ready"; request: api.AgentRequest }
  | { kind: "leaving"; approved: boolean };

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const whereTo = (host: string): string => (LOOPBACK.has(host) ? `this computer (${host})` : host);

const messageOf = (e: unknown, fallback: string): string => (e instanceof Error ? e.message : fallback);

const ended = (e: unknown): boolean => e instanceof api.ApiError && e.code === "request_ended";

function Message({ title, line }: { title: string; line: string }) {
  return (
    <>
      <AuthHeading title={title} subtitle={line} focus />
      <Link href="/" className="block text-center text-sm underline underline-offset-[3px]" style={INK}>
        Go to Sarati
      </Link>
    </>
  );
}

function AgentCard({ request }: { request: api.AgentRequest }) {
  return (
    <div className="flex items-start gap-3 rounded-lg px-3 py-2.5 mb-5" style={{ border: "1px solid var(--orchestr-line)" }}>
      <Bot size={16} aria-hidden className="shrink-0 mt-0.5" style={MUTED} />
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 m-0 text-sm font-medium [overflow-wrap:anywhere]" style={INK}>
          {request.client_name ?? "An unnamed assistant"}
          <span
            className="rounded-full px-1.5 py-px text-[10px] font-medium"
            style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
          >
            Name not verified
          </span>
        </p>
        <p className="m-0 mt-0.5 text-xs [overflow-wrap:anywhere]" style={MUTED}>
          Returns you to {whereTo(request.redirect_host)}
        </p>
      </div>
    </div>
  );
}

interface Kept {
  choice?: AgentChoice;
  workspace?: string;
  ticks?: TeamTick[];
  confirmed: boolean;
}

/** What a confirm-it's-you round trip carried back, taken off the address. */
function takeKept(): Kept {
  const confirmed = takeResumeFlag(APPROVE_FLAG);
  const choice = takeResumeParam("choice");
  const workspace = takeResumeParam("workspace") ?? undefined;
  return { choice: isAgentChoice(choice) ? choice : undefined, workspace, ticks: ticksFrom(takeResumeParam("may")), confirmed };
}

function Labelled({ heading, title, children }: { heading: string; title: string; children: ReactNode }) {
  return (
    <>
      <h2 id={heading} className="text-xs font-medium m-0 mb-2" style={INK}>
        {title}
      </h2>
      {children}
    </>
  );
}

/** What an agent may do in a shared workspace, each its own tick. */
function TeamTicks({ ticked, onToggle, held }: { ticked: readonly TeamTick[]; onToggle: (tick: TeamTick) => void; held: boolean }) {
  const heading = useId();
  return (
    <Labelled heading={heading} title="What may it do there?">
      <div role="group" aria-labelledby={heading} className="grid gap-1.5">
        {TICKS.map((tick) => (
          <ChoiceCard
            key={tick}
            type="checkbox"
            name="may"
            value={tick}
            checked={ticked.includes(tick)}
            title={TEAM_TICKS[tick].title}
            held={held || !canTick(tick, ticked)}
            onChange={() => onToggle(tick)}
          >
            {TEAM_TICKS[tick].line}
          </ChoiceCard>
        ))}
      </div>
    </Labelled>
  );
}

/** Where an agent may work: your personal workspace, or a shared one of yours. */
function WorkspacePicker({
  workspaces,
  value,
  onPick,
}: {
  workspaces: readonly api.AgentWorkspace[];
  value: string;
  onPick: (id: string) => void;
}) {
  const id = useId();
  return (
    <div className="mb-5">
      <label htmlFor={id} className="block text-xs font-medium mb-2" style={INK}>
        Where may it work?
      </label>
      <select id={id} value={value} onChange={(e) => onPick(e.target.value)} className={`${SETTINGS_INPUT} cursor-pointer`}>
        <option value="">Personal</option>
        {workspaces.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}
          </option>
        ))}
      </select>
    </div>
  );
}

function useConsentLoad(handle: string | null, problem: string | null) {
  const [load, setLoad] = useState<Load>(() => {
    if (isProblem(problem)) return { kind: "problem", problem };
    return handle ? { kind: "loading" } : { kind: "problem", problem: "missing" };
  });
  const fetchIt = useCallback(async () => {
    if (!handle) return;
    try {
      setLoad({ kind: "ready", request: await api.readAgentRequest(handle) });
    } catch (e) {
      setLoad(ended(e) ? { kind: "problem", problem: "ended" } : { kind: "failed", message: messageOf(e, "Couldn’t load the assistant’s request") });
    }
  }, [handle]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the mount fetch; state is set after its await
    if (!isProblem(problem)) void fetchIt();
  }, [fetchIt, problem]);
  return { load, setLoad, reload: fetchIt };
}

function Consent({
  handle,
  request,
  kept,
  onLeave,
  onEnded,
}: {
  handle: string;
  request: api.AgentRequest;
  kept: Kept;
  onLeave: (approved: boolean) => void;
  onEnded: () => void;
}) {
  const [choice, setChoice] = useState<AgentChoice>(kept.choice ?? "build");
  const [workspaceId, setWorkspaceId] = useState(kept.workspace ?? "");
  const [ticked, setTicked] = useState<readonly TeamTick[]>(kept.ticks ?? FIRST_TICKS);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [reverifying, setReverifying] = useState(false);
  const [note, setNote] = useState(kept.confirmed);
  const choiceHeading = useId();
  const shared = request.workspaces.find((w) => w.id === workspaceId) ?? null;
  const cannotApprove = shared !== null && (shared.agents_paused || ticked.length === 0);

  const answer = async (approved: boolean) => {
    setBusy(approved ? "approve" : "deny");
    setProblem(null);
    setNote(false);
    try {
      const { redirect_to } = approved
        ? await (shared
            ? api.approveAgentRequest(handle, teamScopes(ticked), shared.id)
            : api.approveAgentRequest(handle, CHOICE_SCOPES[choice]))
        : await api.denyAgentRequest(handle);
      onLeave(approved);
      window.location.assign(redirect_to);
    } catch (e) {
      if (ended(e)) return onEnded();
      if (e instanceof api.ApiError && e.code === "reauth_required") return setReverifying(true);
      setProblem(messageOf(e, approved ? "Couldn’t approve the assistant" : "Couldn’t deny the assistant"));
    } finally {
      setBusy(null);
    }
  };

  const here = `${window.location.pathname}${window.location.search}`;

  return (
    <>
      <AuthHeading title={HEADLINE} subtitle={SUBTITLE} />
      <AgentCard request={request} />
      <fieldset disabled={busy !== null} className="border-none p-0 m-0 min-w-0">
        {request.workspaces.length > 0 && (
          <WorkspacePicker
            workspaces={request.workspaces}
            value={shared?.id ?? ""}
            onPick={(id) => {
              setWorkspaceId(id);
              setProblem(null);
            }}
          />
        )}
        {shared === null && (
          <Labelled heading={choiceHeading} title="What may it do?">
            <AgentChoiceGroup labelledBy={choiceHeading} choice={choice} onChoose={setChoice} held={busy !== null} />
          </Labelled>
        )}
        {shared?.agents_paused && (
          <p role="status" className="text-xs m-0" style={MUTED}>
            An owner or admin of {shared.name} has turned assistants off there, so none can be let in.
          </p>
        )}
        {shared && !shared.agents_paused && (
          <>
            <TeamTicks ticked={ticked} onToggle={(tick) => setTicked((now) => toggled(now, tick))} held={busy !== null} />
            {ticked.length === 0 && (
              <p role="status" className="text-xs m-0 mt-2" style={MUTED}>
                Tick at least one.
              </p>
            )}
          </>
        )}
      </fieldset>
      {note && (
        <p role="status" className="text-xs m-0 mt-4" style={MUTED}>
          You confirmed it’s you. Press Approve to connect the assistant.
        </p>
      )}
      {problem && (
        <p role="alert" className="text-xs m-0 mt-4" style={{ color: "var(--orchestr-danger)" }}>
          {problem}
        </p>
      )}
      <div className="flex flex-col gap-2 mt-5">
        <Button variant="ai" className="w-full" pending={busy === "approve"} disabled={cannotApprove} onClick={() => void answer(true)}>
          {busy === "approve" ? "Approving…" : "Approve"}
        </Button>
        <Button variant="ghost" className="w-full" pending={busy === "deny"} disabled={busy === "approve"} onClick={() => void answer(false)}>
          {busy === "deny" ? "Denying…" : "Deny"}
        </Button>
      </div>
      {!shared?.agents_paused && (
        <p className="text-[11px] leading-4 text-center m-0 mt-4" style={MUTED}>
          {shared
            ? `Everyone in ${shared.name} sees its name and that it’s yours. You, an owner or an admin can revoke it.`
            : "It acts as you in your personal workspace until you revoke it in Settings › Keys."}
        </p>
      )}
      <ReverifyDialog
        open={reverifying}
        why={WHY_REVERIFY}
        returnTo={resumeHref(here, APPROVE_FLAG, shared ? { workspace: shared.id, may: keptTicks(ticked) } : { choice })}
        back={{ to: here, label: "Back to the assistant’s request" }}
        onConfirmed={() => {
          setReverifying(false);
          void answer(true);
        }}
        onCancel={() => setReverifying(false)}
      />
    </>
  );
}

/** Where a person answers an agent asking to connect to Sarati's MCP endpoint: where it may work, what it may do there, then Approve or Deny. */
export default function AgentConsentPage() {
  const params = useSearchParams();
  const handle = params.get("request");
  const { load, setLoad, reload } = useConsentLoad(handle, params.get("problem"));
  const [kept, setKept] = useState<Kept>({ confirmed: false });
  const body = useRef<HTMLDivElement>(null);
  const handBack = useRetryHandBack(load.kind !== "failed", () => body.current);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read from this tab's address, which the prerender has not got
    setKept(takeKept());
  }, []);

  const leave = (approved: boolean) => setLoad({ kind: "leaving", approved });
  const end = () => setLoad({ kind: "problem", problem: "ended" });

  return (
    <AuthShell title="Connect your AI assistant">
      <div ref={body}>
        {load.kind === "loading" && (
          <p role="status" className="text-sm text-center m-0" style={MUTED}>
            Loading the assistant’s request…
          </p>
        )}
        {load.kind === "failed" && (
          <>
            <AuthHeading title={HEADLINE} subtitle={SUBTITLE} />
            <InlineError message={load.message} retry={{ handBack, load: reload }} />
          </>
        )}
        {load.kind === "problem" && <Message {...PROBLEM[load.problem]} />}
        {load.kind === "leaving" && (
          <AuthHeading
            title={load.approved ? "Approved" : "Denied"}
            subtitle="Taking you back to your assistant. You can close this tab once it says it’s done."
            focus
          />
        )}
        {load.kind === "ready" && handle && (
          <Consent
            key={kept.confirmed ? "kept" : "fresh"}
            handle={handle}
            request={load.request}
            kept={kept}
            onLeave={leave}
            onEnded={end}
          />
        )}
      </div>
    </AuthShell>
  );
}
