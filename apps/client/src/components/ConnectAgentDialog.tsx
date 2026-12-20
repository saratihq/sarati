"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Bot, Check, CircleAlert, Copy, Eye, EyeOff, ShieldCheck, TriangleAlert, Wrench } from "lucide-react";
import * as api from "@/api/client";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { Button } from "@/components/ui/button";
import { ChipGroup, chipPanelId, chipTabId, type Chip } from "@/components/ui/chip-group";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { InlineError } from "@/components/ui/inline-error";
import { ShownOnceFrame } from "@/components/ui/shown-once";
import { scopeLabel } from "@/lib/apiKeyScopes";
import { copyText, manualCopyOf, type ManualCopy } from "@/lib/clipboard";
import { abandonAttempt, beginAttempt, sendAttempt, type KeyAttempt, type KeyOutcome } from "@/lib/issueApiKey";
import {
  agentKeyName,
  CHOICE_SCOPES,
  clientSetup,
  mcpAddress,
  saratiBaseUrl,
  type AgentChoice,
  type AgentClient,
} from "@/lib/mcpConnect";
import { resumeHref } from "@/lib/resumeFlag";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { toast } from "@/lib/toast";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

/** The flag a confirm-it's-you round trip comes back with, to make the key it was confirming. */
export const RESUME_FLAG = "connect-agent";
/** The flag a confirm-it's-you that failed comes back with. */
export const BACK_FLAG = "connect-agent-back";

const KEPT_CHOICE = "sarati:connect-agent";

const isChoice = (value: unknown): value is AgentChoice => value === "build" || value === "invoke";

/** Keeps the choice across a confirm-it's-you round trip. */
export function keepChoice(choice: AgentChoice): void {
  try {
    window.sessionStorage.setItem(KEPT_CHOICE, JSON.stringify({ choice }));
  } catch {
    // Without storage the round trip comes back to the default choice, shown before it is made.
  }
}

/** The choice a round trip kept, forgotten as it is read. */
export function takeKeptChoice(): AgentChoice | undefined {
  try {
    const raw = window.sessionStorage.getItem(KEPT_CHOICE);
    window.sessionStorage.removeItem(KEPT_CHOICE);
    const kept: unknown = raw ? (JSON.parse(raw) as { choice?: unknown }).choice : undefined;
    return isChoice(kept) ? kept : undefined;
  } catch {
    return undefined;
  }
}

const forgetKeptChoice = () => void takeKeptChoice();

const DOCS_MCP = "https://docs.sarati.io/agents/mcp/";
const DOCS_PROTECT = "https://docs.sarati.io/version-control/branches/#protect-a-branch";
const WHY_REVERIFY = "A new API key acts as you until it is revoked, so creating one needs you to confirm it's you.";
const PLACEHOLDER = "ork_…";
const SLOT = "@@key@@";
const MASK = "••••••••••••";

const CLIENTS: readonly Chip<AgentClient>[] = [
  { value: "claude-code", label: "Claude Code" },
  { value: "cursor", label: "Cursor" },
  { value: "other", label: "Other clients", short: "Other" },
];

const CLIENT_NAME: Record<AgentClient, string> = { "claude-code": "Claude Code", cursor: "Cursor", other: "Other clients" };

const MUTED = { color: "var(--orchestr-ink-muted)" };
const INK = { color: "var(--orchestr-ink)" };
const LINK = "underline underline-offset-[3px] decoration-[var(--orchestr-line-strong)] text-[var(--orchestr-ink)]";

type Count = { kind: "loading" } | { kind: "failed"; message: string } | { kind: "ready"; n: number };

type Problem =
  | { kind: "dropped" }
  | { kind: "in_progress" }
  | { kind: "lost"; name: string }
  | { kind: "refused"; message: string };

function problemCopy(problem: Problem): string {
  switch (problem.kind) {
    case "dropped":
      return "The connection dropped, so the key didn’t reach you. Check your connection and try again — if a key was made anyway, it’s revoked first.";
    case "in_progress":
      return "Sarati is still making the key. Try again in a moment.";
    case "lost":
      return `A key named “${problem.name}” was made but never reached you, and another key has the same name, so neither was revoked. Revoke the one you don’t use in Settings › Keys.`;
    default:
      return problem.message;
  }
}

interface Issued {
  key: api.IssuedApiKey;
  choice: AgentChoice;
}

function StepHeading({ n, done = false, muted = false, id, children }: { n: number; done?: boolean; muted?: boolean; id?: string; children: ReactNode }) {
  return (
    <h3 id={id} className={`flex items-center gap-2 text-xs font-medium m-0 ${muted ? "" : "mb-2"}`} style={muted ? MUTED : INK}>
      <span
        aria-hidden
        className="grid place-items-center w-[18px] h-[18px] shrink-0 rounded-full text-[10px] font-semibold"
        style={
          done
            ? { background: "var(--orchestr-success-tint)", color: "var(--orchestr-success)" }
            : { background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }
        }
      >
        {done ? <Check size={11} strokeWidth={3} /> : n}
      </span>
      {children}
    </h3>
  );
}

function AddressStep({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!(await copyText(address))) return toast.error("Copy didn’t work here", "Select the address and copy it.");
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <section>
      <StepHeading n={1}>This Sarati’s address</StepHeading>
      <div className="flex items-center gap-2">
        <div
          className="flex-1 min-w-0 min-h-8 flex items-center px-2.5 py-[7px] rounded-lg text-xs leading-4 font-mono [overflow-wrap:anywhere]"
          style={{ background: "var(--orchestr-surface)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink)" }}
        >
          {address}
        </div>
        <Button variant="secondary" size="sm" aria-label={copied ? "Address copied" : "Copy address"} onClick={() => void copy()}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span className="max-sm:hidden">{copied ? "Copied" : "Copy"}</span>
        </Button>
      </div>
    </section>
  );
}

function ChoiceCard({
  value,
  choice,
  title,
  held,
  onChoose,
  children,
  extra,
}: {
  value: AgentChoice;
  choice: AgentChoice;
  title: string;
  held: boolean;
  onChoose: (choice: AgentChoice) => void;
  children: ReactNode;
  extra?: ReactNode;
}) {
  const checked = value === choice;
  const described = useId();
  return (
    <div
      className={`rounded-xl p-2.5 ${held && !checked ? "opacity-60" : ""}`}
      style={{
        background: checked ? "var(--orchestr-accent-tint)" : "transparent",
        border: `1px solid ${checked ? "var(--orchestr-line-strong)" : "var(--orchestr-line)"}`,
      }}
    >
      <label className={`block ${held ? "cursor-not-allowed" : "cursor-pointer"}`}>
        <span className="flex items-center gap-2">
          <span className="relative flex shrink-0">
            <input
              type="radio"
              name="connect-agent-choice"
              value={value}
              checked={checked}
              disabled={held}
              aria-describedby={described}
              onChange={() => onChoose(value)}
              className="peer appearance-none m-0 w-[15px] h-[15px] rounded-full border-[1.5px] border-[var(--orchestr-ink-subtle)] checked:border-[var(--orchestr-ink)] checked:bg-[var(--orchestr-ink)] cursor-[inherit]"
            />
            <Check
              size={10}
              strokeWidth={3}
              aria-hidden
              className="absolute inset-0 m-auto hidden peer-checked:block pointer-events-none"
              style={{ color: "var(--orchestr-surface)" }}
            />
          </span>
          <span className="text-xs leading-4 font-semibold" style={INK}>
            {title}
          </span>
        </span>
        <span id={described} className="block mt-1.5 pl-[23px] text-[11px] leading-4" style={MUTED}>
          {children}
        </span>
      </label>
      {extra && <div className="mt-1.5 pl-[23px]">{extra}</div>}
    </div>
  );
}

function CountLine({ count, onRetry }: { count: Count; onRetry: () => Promise<void> }) {
  const line = useRef<HTMLDivElement>(null);
  const retry = useRetryHandBack(count.kind !== "failed", () => line.current);
  if (count.kind === "loading") {
    return (
      <p role="status" className="text-[11px] leading-4 m-0" style={MUTED}>
        Checking which workflows qualify…
      </p>
    );
  }
  if (count.kind === "failed") {
    return (
      <div ref={line}>
        <InlineError message={count.message} retry={{ handBack: retry, load: onRetry }} />
      </div>
    );
  }
  if (count.n === 0) {
    return (
      <p className="flex items-start gap-1.5 text-[11px] leading-4 m-0" style={MUTED}>
        <TriangleAlert size={11} aria-hidden className="shrink-0 mt-[2.5px]" style={{ color: "var(--orchestr-warning)" }} />
        <span>None qualify yet. Its tools appear as you publish workflows that start with that trigger and have a description.</span>
      </p>
    );
  }
  return (
    <p className="flex items-center gap-1.5 text-[11px] leading-4 m-0" style={MUTED}>
      <Wrench size={11} aria-hidden className="shrink-0" />
      {`${count.n} in your personal workspace ${count.n === 1 ? "qualifies" : "qualify"} today.`}
    </p>
  );
}

function ProblemRow({ problem }: { problem: Problem }) {
  return (
    <div role="alert" className="flex items-start gap-2 py-2 px-3 rounded-lg mt-2.5 text-xs leading-4" style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-ink)" }}>
      <CircleAlert size={13} aria-hidden className="shrink-0 mt-[1.5px]" style={{ color: "var(--orchestr-danger)" }} />
      <span>{problemCopy(problem)}</span>
    </div>
  );
}

function Footer({ mode }: { mode: AgentChoice | "existing" }) {
  return (
    <p className="flex items-start gap-2 mt-4 pb-1 text-[11px] leading-4 m-0" style={MUTED}>
      <ShieldCheck size={13} aria-hidden className="shrink-0 mt-px" />
      {mode === "build" && (
        <span>
          No agent can merge, promote or publish, so nothing it does goes live without a person.{" "}
          <a className={LINK} href={DOCS_PROTECT} target="_blank" rel="noreferrer noopener">
            Protect each workflow’s main
          </a>{" "}
          in its branch selector so every change waits for a review — new workflows start unprotected.{" "}
          <a className={LINK} href={DOCS_MCP} target="_blank" rel="noreferrer noopener">
            MCP guide
          </a>
        </span>
      )}
      {mode === "invoke" && (
        <span>
          Each call runs the live workflow and counts toward 20 live runs an hour. This key can’t read, edit or publish anything.{" "}
          <a className={LINK} href={DOCS_MCP} target="_blank" rel="noreferrer noopener">
            MCP guide
          </a>
        </span>
      )}
      {mode === "existing" && (
        <span>
          No agent can merge, promote or publish. What else it can do depends on the key’s scopes.{" "}
          <a className={LINK} href={DOCS_MCP} target="_blank" rel="noreferrer noopener">
            MCP guide
          </a>
        </span>
      )}
    </p>
  );
}

const hintOf = (client: AgentClient, existing: boolean): string => {
  if (client === "cursor") return "Paste into ~/.cursor/mcp.json.";
  if (client === "other") return "For clients that start a local command (stdio). Needs Node.";
  return existing ? "Replace ork_… with your key, then run it in a terminal." : "Run in a terminal. It loads in every project.";
};

const manualCopyCopy = (manual: ManualCopy): string =>
  manual.by === "touch"
    ? "Copy didn’t work here. The key is showing — touch and hold the command, then choose Copy."
    : `Copy didn’t work here. The command is selected — press ${manual.keys}.`;

function KeyText({ issued, shown }: { issued: api.IssuedApiKey | null; shown: boolean }) {
  if (!issued) return <span style={{ color: "var(--orchestr-warning)" }}>{PLACEHOLDER}</span>;
  if (shown) return issued.key;
  return (
    <>
      {issued.prefix}
      <span style={MUTED}>{MASK}</span>
    </>
  );
}

interface SetupProps {
  baseUrl: string;
  issued: api.IssuedApiKey | null;
  client: AgentClient;
  onClient: (client: AgentClient) => void;
  shown: boolean;
  onShown: (shown: boolean) => void;
  /** The client whose command was just copied. */
  copied: AgentClient | null;
  failed: ManualCopy | null;
  onCopy: () => void;
  copyRef: React.RefObject<HTMLButtonElement | null>;
  preRef: React.RefObject<HTMLPreElement | null>;
}

function ClientSetup({ baseUrl, issued, client, onClient, shown, onShown, copied, failed, onCopy, copyRef, preRef }: SetupProps) {
  const idBase = useId();
  return (
    <>
      <ChipGroup kind="tabs" label="Client" idBase={idBase} chips={CLIENTS} value={client} onChange={onClient} className="inline-flex mb-2.5" />
      {CLIENTS.map(({ value }) => {
        const [before, after] = clientSetup(value, baseUrl, SLOT).split(SLOT);
        const active = value === client;
        return (
          <div key={value} role="tabpanel" id={chipPanelId(idBase, value)} aria-labelledby={chipTabId(idBase, value)} hidden={!active}>
            <div className="rounded-lg overflow-hidden" style={{ background: "var(--orchestr-surface)", border: "1px solid var(--orchestr-line)" }}>
              <pre
                ref={active ? preRef : undefined}
                tabIndex={-1}
                className="m-0 px-3 py-2.5 text-[11px] leading-[1.6] font-mono whitespace-pre-wrap [overflow-wrap:anywhere]"
                style={INK}
              >
                {before}
                <KeyText issued={issued} shown={shown} />
                {after}
              </pre>
              <div className="flex flex-col items-stretch gap-1.5 pt-2 pb-1.5 pr-1.5 pl-3 sm:flex-row sm:items-center sm:justify-between sm:gap-2 sm:pt-1.5" style={{ borderTop: "1px solid var(--orchestr-line)" }}>
                {active && failed ? (
                  <p role="alert" className="flex items-start gap-1.5 text-[11px] leading-4 m-0 min-w-0" style={INK}>
                    <TriangleAlert size={13} aria-hidden className="shrink-0 mt-[1.5px]" style={{ color: "var(--orchestr-warning)" }} />
                    <span>{manualCopyCopy(failed)}</span>
                  </p>
                ) : (
                  <p className="text-[11px] leading-4 m-0 min-w-0" style={MUTED}>
                    {hintOf(value, !issued)}
                  </p>
                )}
                <div className="flex justify-end gap-1 shrink-0">
                  {issued && (
                    <Button variant="ghost" size="sm" aria-label={shown ? "Hide key" : "Show key"} onClick={() => onShown(!shown)}>
                      {shown ? <EyeOff size={13} /> : <Eye size={13} />}
                      {shown ? "Hide" : "Show"}
                    </Button>
                  )}
                  <Button
                    ref={active ? copyRef : undefined}
                    variant="secondary"
                    size="sm"
                    aria-label={copied === value ? undefined : `Copy the ${CLIENT_NAME[value]} command`}
                    onClick={onCopy}
                  >
                    {copied === value ? <Check size={13} /> : <Copy size={13} />}
                    {copied === value ? "Copied" : "Copy"}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}

function selectAll(node: HTMLElement) {
  node.focus();
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

const here = (): string => {
  const url = new URL(window.location.href);
  url.searchParams.delete(RESUME_FLAG);
  url.searchParams.delete(BACK_FLAG);
  return url.pathname + url.search + url.hash;
};

function useToolCount() {
  const [count, setCount] = useState<Count>({ kind: "loading" });
  const load = useCallback(async () => {
    try {
      const { workflows } = await api.listCallableWorkflows({ workspace: null });
      setCount({ kind: "ready", n: workflows.filter((w) => !w.name_shared).length });
    } catch (e) {
      setCount({ kind: "failed", message: e instanceof Error ? e.message : "Couldn't check which workflows qualify" });
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the open's fetch; state is set after its await
    void load();
  }, [load]);
  return { count, reload: load };
}

function useCommandCopy(command: (client: AgentClient) => string, client: AgentClient, issued: api.IssuedApiKey | null) {
  const [copiedKey, setCopiedKey] = useState(false);
  const [flash, setFlash] = useState<AgentClient | null>(null);
  const [failed, setFailed] = useState<ManualCopy | null>(null);
  const [shown, setShown] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const copyRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (failed && preRef.current) selectAll(preRef.current);
  }, [failed]);

  useEffect(() => {
    if (!issued || !shown) return;
    const onCopy = () => {
      if (window.getSelection()?.toString().includes(issued.key)) setCopiedKey(true);
    };
    document.addEventListener("copy", onCopy);
    return () => document.removeEventListener("copy", onCopy);
  }, [issued, shown]);

  const copy = async (): Promise<boolean> => {
    if (await copyText(command(client))) {
      if (issued) setCopiedKey(true);
      setFailed(null);
      setFlash(client);
      setTimeout(() => setFlash(null), 1500);
      return true;
    }
    if (issued) setShown(true);
    setFailed(manualCopyOf(navigator.userAgent, window.matchMedia?.("(pointer: coarse)").matches ?? false));
    return false;
  };

  return { copiedKey, flash, failed, clearFailed: () => setFailed(null), shown, setShown, copy, preRef, copyRef };
}

interface ConnectAgentDialogProps {
  open: boolean;
  /** The choice a confirm-it's-you round trip carried back. */
  initialChoice?: AgentChoice;
  /** Back from confirming it's you: says so, and waits for Create key. */
  resumed?: boolean;
  onClose: () => void;
  /** Where focus goes on close, when the control that opened it is gone. */
  returnFocusTo?: () => HTMLElement | null | undefined;
}

/** Connect an agent: this Sarati's MCP address, a key made for what the agent may do, shown once inside each client's ready setup. */
export function ConnectAgentDialog(props: ConnectAgentDialogProps) {
  if (!props.open) return null;
  return <ConnectAgentBody {...props} />;
}

function ConnectAgentBody({ initialChoice, resumed = false, onClose, returnFocusTo }: ConnectAgentDialogProps) {
  const [baseUrl] = useState(() => saratiBaseUrl());
  const [choice, setChoice] = useState<AgentChoice>(initialChoice ?? "build");
  const [existing, setExisting] = useState(false);
  const [issued, setIssued] = useState<Issued | null>(null);
  const [creating, setCreating] = useState(false);
  const [abandoning, setAbandoning] = useState(false);
  const [pending, setPending] = useState<KeyAttempt | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [note, setNote] = useState(resumed);
  const [reverifying, setReverifying] = useState(false);
  const [guard, setGuard] = useState(false);
  const [client, setClient] = useState<AgentClient>("claude-code");
  const { count, reload } = useToolCount();
  const setupButton = useRef<HTMLButtonElement>(null);
  const newKeyButton = useRef<HTMLButtonElement>(null);
  const moved = useRef<"existing" | "choose" | null>(null);
  const key = issued?.key ?? null;
  const command = (c: AgentClient) => clientSetup(c, baseUrl, key?.key ?? PLACEHOLDER);
  const copying = useCommandCopy(command, client, key);
  const busy = creating || abandoning;

  useEffect(() => () => forgetKeptChoice(), []);

  useEffect(() => {
    if (key) copying.copyRef.current?.focus();
  }, [key, copying.copyRef]);

  useEffect(() => {
    const to = moved.current;
    moved.current = null;
    if (to === "existing") newKeyButton.current?.focus();
    if (to === "choose") setupButton.current?.focus();
  }, [existing]);

  const nameFor = (taken: ReadonlySet<string>) => agentKeyName(choice, new Date(), taken);

  const settle = (outcome: KeyOutcome) => {
    setPending(outcome.kind === "unanswered" || outcome.kind === "in_progress" ? outcome.attempt : null);
    if (outcome.kind === "issued") return setIssued({ key: outcome.key, choice });
    if (outcome.kind === "unanswered") return setProblem({ kind: "dropped" });
    if (outcome.kind === "in_progress") return setProblem({ kind: "in_progress" });
    if (outcome.kind === "lost") return setProblem({ kind: "lost", name: outcome.name });
    if (outcome.kind === "refused") return setProblem({ kind: "refused", message: outcome.message });
    keepChoice(choice);
    setReverifying(true);
  };

  const create = async () => {
    if (busy) return;
    setCreating(true);
    setProblem(null);
    setNote(false);
    try {
      settle(await sendAttempt(pending ?? (await beginAttempt(nameFor, CHOICE_SCOPES[choice])), nameFor));
    } catch (e) {
      setProblem({ kind: "refused", message: e instanceof Error ? e.message : "Couldn't reach Sarati. Try again." });
    } finally {
      setCreating(false);
    }
  };

  const cancel = async () => {
    if (!pending) return onClose();
    setAbandoning(true);
    if ((await abandonAttempt(pending)) === "unsettled") {
      toast.error("A key may have been made", `If “${pending.name}” is in Settings › Keys, revoke it there.`);
    }
    onClose();
  };

  const done = () => (key && !copying.copiedKey ? setGuard(true) : onClose());

  const copyAndClose = async () => {
    if (await copying.copy()) return onClose();
    setGuard(false);
  };

  const switchTo = (to: "existing" | "choose") => {
    moved.current = to;
    setProblem(null);
    setExisting(to === "existing");
  };

  const onClient = (next: AgentClient) => {
    copying.clearFailed();
    setClient(next);
  };

  const stage = key ? "issued" : existing ? "existing" : "choose";
  const footerMode = stage === "existing" ? "existing" : (issued?.choice ?? choice);

  return (
    <>
      <ConfirmDialog
        open
        wide="Connection steps"
        title="Connect an agent"
        lead={{ icon: <Bot size={16} />, tone: "accent" }}
        message="Use Sarati from Claude Code, Cursor or any MCP client. The agent acts as you, in your personal workspace."
        confirmLabel={stage === "choose" ? (creating ? "Creating…" : pending ? "Try again" : "Create key") : "Done"}
        cancelLabel={stage === "choose" ? "Cancel" : null}
        busy={busy}
        dismissible={!reverifying && !guard}
        returnFocusTo={returnFocusTo}
        onConfirm={() => void (stage === "choose" ? create() : stage === "issued" ? done() : onClose())}
        onCancel={() => void (stage === "choose" ? cancel() : stage === "issued" ? done() : onClose())}
      >
        <div inert={busy} className={busy ? "opacity-50" : undefined}>
        <div className="flex flex-col gap-5">
          <AddressStep address={mcpAddress(baseUrl)} />
          {stage === "choose" && (
            <ChooseStep
              choice={choice}
              onChoose={setChoice}
              held={busy || pending !== null}
              count={count}
              reload={reload}
              note={note}
              problem={problem}
              setupButton={setupButton}
              onExisting={() => switchTo("existing")}
            />
          )}
          {issued && <IssuedCard issued={issued} />}
          {stage === "existing" && (
            <section>
              <StepHeading n={2} done>
                Using a key you already have
              </StepHeading>
              <p className="text-[11px] leading-4 m-0" style={MUTED}>
                Its scopes decide the agent’s tools.{" "}
                <button ref={newKeyButton} type="button" className={`${LINK} bg-transparent border-none p-0 cursor-pointer text-[11px]`} onClick={() => switchTo("choose")}>
                  Make a new key instead
                </button>
              </p>
            </section>
          )}
          {stage === "choose" ? (
            <StepHeading n={3} muted>
              Add Sarati to your client — ready once the key is made
            </StepHeading>
          ) : (
            <section>
              <StepHeading n={3}>Add Sarati to your client</StepHeading>
              <SetupFrame shownOnce={stage === "issued"}>
                <ClientSetup
                  baseUrl={baseUrl}
                  issued={key}
                  client={client}
                  onClient={onClient}
                  shown={copying.shown}
                  onShown={copying.setShown}
                  copied={copying.flash}
                  failed={copying.failed}
                  onCopy={() => void copying.copy()}
                  copyRef={copying.copyRef}
                  preRef={copying.preRef}
                />
              </SetupFrame>
            </section>
          )}
        </div>
        <Footer mode={footerMode} />
        </div>
      </ConfirmDialog>

      <ReverifyDialog
        open={reverifying}
        why={WHY_REVERIFY}
        returnTo={resumeHref(here(), RESUME_FLAG)}
        back={{ to: resumeHref(here(), BACK_FLAG), label: "Back to Connect an agent" }}
        onConfirmed={() => {
          forgetKeptChoice();
          setReverifying(false);
          void create();
        }}
        onCancel={() => {
          forgetKeptChoice();
          setReverifying(false);
        }}
      />

      <ConfirmDialog
        open={guard}
        alert
        title="Close without copying?"
        message={`The key can’t be shown again. Copy the ${CLIENT_NAME[client]} command now, or later revoke this key in Settings › Keys and make another.`}
        confirmLabel="Copy and close"
        confirmIcon={<Copy size={13} />}
        cancelLabel="Go back"
        alt={{ label: "Close anyway", onClick: onClose }}
        onConfirm={() => void copyAndClose()}
        onCancel={() => setGuard(false)}
      />
    </>
  );
}

function SetupFrame({ shownOnce, children }: { shownOnce: boolean; children: ReactNode }) {
  return shownOnce ? <ShownOnceFrame>{children}</ShownOnceFrame> : <div>{children}</div>;
}

function IssuedCard({ issued }: { issued: Issued }) {
  return (
    <section>
      <StepHeading n={2} done>
        Key made
      </StepHeading>
      <div className="py-2.5 px-3 rounded-lg" style={{ border: "1px solid var(--orchestr-line)" }}>
        <p className="text-xs leading-4 font-medium m-0" style={INK}>
          {issued.key.name}
        </p>
        <p className="text-[11px] leading-4 mt-0.5 m-0" style={MUTED}>
          {CHOICE_SCOPES[issued.choice].map(scopeLabel).join(" · ")}
        </p>
        <p className="text-[11px] leading-4 mt-0.5 m-0" style={MUTED}>
          <span className="font-mono">{issued.key.prefix}…</span> · revoke it any time in Settings › Keys
        </p>
      </div>
    </section>
  );
}

function ChooseStep({
  choice,
  onChoose,
  held,
  count,
  reload,
  note,
  problem,
  setupButton,
  onExisting,
}: {
  choice: AgentChoice;
  onChoose: (choice: AgentChoice) => void;
  held: boolean;
  count: Count;
  reload: () => Promise<void>;
  note: boolean;
  problem: Problem | null;
  setupButton: React.RefObject<HTMLButtonElement | null>;
  onExisting: () => void;
}) {
  const heading = useId();
  return (
    <section>
      <StepHeading n={2} id={heading}>
        What may the agent do?
      </StepHeading>
      <div role="radiogroup" aria-labelledby={heading} className="grid gap-1.5">
        <ChoiceCard value="build" choice={choice} title="Build with an agent" held={held} onChoose={onChoose}>
          Read, create and edit workflows, and test them with dry runs. Reads in a dry run are real.
        </ChoiceCard>
        <ChoiceCard
          value="invoke"
          choice={choice}
          title="Only call my workflow tools"
          held={held}
          onChoose={onChoose}
          extra={<CountLine count={count} onRetry={reload} />}
        >
          Workflows you publish that start with the “Called by another workflow” trigger and have a description become its tools. Each call runs the live workflow for real. It can’t read or edit anything.
        </ChoiceCard>
      </div>
      {note && (
        <p className="flex items-start gap-2 mt-2.5 text-xs leading-4 m-0" style={MUTED}>
          <Check size={13} aria-hidden className="shrink-0 mt-[1.5px]" style={{ color: "var(--orchestr-success)" }} />
          <span>You confirmed it’s you. Press Create key to make it.</span>
        </p>
      )}
      {problem && <ProblemRow problem={problem} />}
      <p className="text-[11px] leading-4 mt-2 m-0" style={MUTED}>
        Already have a key?{" "}
        <button ref={setupButton} type="button" className={`${LINK} bg-transparent border-none p-0 cursor-pointer text-[11px]`} onClick={onExisting}>
          Set up with it
        </button>
      </p>
      <p className="text-[11px] leading-4 mt-0.5 m-0" style={MUTED}>
        Want a different mix? Make a key in{" "}
        <Link className={LINK} href={SETTINGS_PAGE.keys}>
          Settings › Keys
        </Link>
        .
      </p>
    </section>
  );
}
