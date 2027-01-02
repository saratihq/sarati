"use client";

import { Fragment, useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bot, Check, Copy, Eye, EyeOff, ShieldCheck, TriangleAlert, Wrench } from "lucide-react";
import * as api from "@/api/client";
import { AgentChoiceGroup } from "@/components/AgentChoiceGroup";
import { KeyProblemAlert } from "@/components/KeyProblemAlert";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { Button } from "@/components/ui/button";
import { ChipGroup, chipPanelId, chipTabId, type Chip } from "@/components/ui/chip-group";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { InlineError } from "@/components/ui/inline-error";
import { ShownOnceFrame } from "@/components/ui/shown-once";
import { scopeLabel } from "@/lib/apiKeyScopes";
import { copyText, manualCopyOf, type ManualCopy } from "@/lib/clipboard";
import { agentKeyName, CHOICE_SCOPES, clientSetup, isAgentChoice, mcpAddress, signInSetup, type AgentChoice, type AgentClient } from "@/lib/mcpConnect";
import { resumeHref } from "@/lib/resumeFlag";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { toast } from "@/lib/toast";
import { useWorkspace, type Workspace } from "@/store/useOrgs";
import { useKeyAttempt, type KeyProblem } from "@/lib/useKeyAttempt";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

/** The flag a confirm-it's-you round trip comes back with, to make the key it was confirming. */
export const RESUME_FLAG = "connect-agent";
/** The flag a confirm-it's-you that failed comes back with. */
export const BACK_FLAG = "connect-agent-back";

const KEPT_CHOICE = "sarati:connect-agent";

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
    return isAgentChoice(kept) ? kept : undefined;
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
  { value: "cursor", label: "Grok Build" },
  { value: "other", label: "Other assistants", short: "Other" },
];

const CLIENT_NAME: Record<AgentClient, string> = { "claude-code": "Claude Code", cursor: "Grok Build", other: "Other assistants" };

const MUTED = { color: "var(--orchestr-ink-muted)" };
const INK = { color: "var(--orchestr-ink)" };
const LINK = "underline underline-offset-[3px] decoration-[var(--orchestr-line-strong)] text-[var(--orchestr-ink)]";

type Count = { kind: "loading" } | { kind: "failed"; message: string } | { kind: "ready"; n: number };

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

type How = "sign-in" | "key";

function Footer({ mode }: { mode: AgentChoice | "existing" | "sign-in" }) {
  return (
    <p className="flex items-start gap-2 mt-4 pb-1 text-[11px] leading-4 m-0" style={MUTED}>
      <ShieldCheck size={13} aria-hidden className="shrink-0 mt-px" />
      {mode === "sign-in" && (
        <span>
          No assistant can merge, promote or publish, so nothing it does goes live without a person. Revoke it any time in Settings › Keys.{" "}
          <a className={LINK} href={DOCS_MCP} target="_blank" rel="noreferrer noopener">
            MCP guide
          </a>
        </span>
      )}
      {mode === "build" && (
        <span>
          No assistant can merge, promote or publish, so nothing it does goes live without a person.{" "}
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
          No MCP tool merges, promotes or publishes, but a key with “Publish, promote and merge” can over the API. What else it can do depends on the key’s scopes.{" "}
          <a className={LINK} href={DOCS_MCP} target="_blank" rel="noreferrer noopener">
            MCP guide
          </a>
        </span>
      )}
    </p>
  );
}

const signInHintOf = (client: AgentClient): string => {
  if (client === "cursor") return "Paste into ~/.cursor/mcp.json. Cursor is now called Grok Build.";
  if (client === "other") return "Add it as a remote MCP server in an assistant that signs in.";
  return "Paste both into a terminal and press Enter. The second one opens your browser.";
};

const hintOf = (client: AgentClient, existing: boolean): string => {
  if (client === "cursor") return "Paste into ~/.cursor/mcp.json. Cursor is now called Grok Build.";
  if (client === "other") return "For assistants that start a local command (stdio). Needs Node.";
  return existing ? "Replace ork_… with your key, then run it in a terminal." : "Run in a terminal. It loads in every project.";
};

const manualCopyCopy = (manual: ManualCopy, withKey: boolean, several: boolean): string => {
  if (manual.by !== "touch") return `Copy didn’t work here. ${several ? "Both commands are" : "The command is"} selected — press ${manual.keys}.`;
  return withKey
    ? "Copy didn’t work here. The key is showing — touch and hold the command, then choose Copy."
    : `Copy didn’t work here. Touch and hold the ${several ? "commands" : "command"}, then choose Copy.`;
};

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

const FLAG = /(--[a-z]+)/;

function Unbroken({ text }: { text: string }) {
  return text.split(FLAG).map((part, i) =>
    i % 2 === 1 ? (
      <span key={i} className="whitespace-nowrap">
        {part}
      </span>
    ) : (
      <Fragment key={i}>{part}</Fragment>
    ),
  );
}

/** One command a row, so a long one that wraps isn't taken for two. */
function CommandRows({ text }: { text: string }) {
  return text.split("\n").map((command, i) => (
    <span
      key={i}
      className={`block px-3 py-2 pl-9 -indent-6 ${i > 0 ? "border-t border-[var(--orchestr-line)]" : ""}`}
    >
      <Unbroken text={command} />
    </span>
  ));
}

interface SetupProps {
  /** Each client's setup, with `SLOT` where a key goes. */
  setupOf: (client: AgentClient) => string;
  hintOf: (client: AgentClient) => string;
  issued: api.IssuedApiKey | null;
  /** A key just made, so the setup sits in the shown-once frame. */
  shownOnce: boolean;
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

function ClientSetup({ setupOf, hintOf, issued, shownOnce, client, onClient, shown, onShown, copied, failed, onCopy, copyRef, preRef }: SetupProps) {
  const idBase = useId();
  return (
    <>
      <ChipGroup kind="tabs" label="Client" idBase={idBase} chips={CLIENTS} value={client} onChange={onClient} className="inline-flex mb-2.5" />
      <SetupFrame shownOnce={shownOnce}>
        {CLIENTS.map(({ value }) => {
          const [before, after] = setupOf(value).split(SLOT);
          const active = value === client;
          const several = value === "claude-code" && before.includes("\n");
          return (
            <div key={value} role="tabpanel" id={chipPanelId(idBase, value)} aria-labelledby={chipTabId(idBase, value)} hidden={!active}>
              <div className="rounded-lg overflow-hidden" style={{ background: "var(--orchestr-surface)", border: "1px solid var(--orchestr-line)" }}>
                <pre
                  ref={active ? preRef : undefined}
                  tabIndex={-1}
                  className={`m-0 ${several ? "" : "px-3 py-2.5"} text-[11px] leading-[1.6] font-mono whitespace-pre-wrap [overflow-wrap:anywhere]`}
                  style={INK}
                >
                  {several ? <CommandRows text={before} /> : <Unbroken text={before} />}
                  {after !== undefined && (
                    <>
                      <KeyText issued={issued} shown={shown} />
                      <Unbroken text={after} />
                    </>
                  )}
                </pre>
                <div className="flex flex-col items-stretch gap-1.5 pt-2 pb-1.5 pr-1.5 pl-3 sm:flex-row sm:items-center sm:justify-between sm:gap-2 sm:pt-1.5" style={{ borderTop: "1px solid var(--orchestr-line)" }}>
                  {active && failed ? (
                    <p role="alert" className="flex items-start gap-1.5 text-[11px] leading-4 m-0 min-w-0" style={INK}>
                      <TriangleAlert size={13} aria-hidden className="shrink-0 mt-[1.5px]" style={{ color: "var(--orchestr-warning)" }} />
                      <span>{manualCopyCopy(failed, issued !== null, several)}</span>
                    </p>
                  ) : (
                    <p className="text-[11px] leading-4 m-0 min-w-0" style={MUTED}>
                      {hintOf(value)}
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
                      aria-label={copied === value ? undefined : several ? `Copy both ${CLIENT_NAME[value]} commands` : `Copy the ${CLIENT_NAME[value]} command`}
                      onClick={onCopy}
                    >
                      {copied === value ? <Check size={13} /> : <Copy size={13} />}
                      {copied === value ? "Copied" : several ? "Copy both" : "Copy"}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </SetupFrame>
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
  /** The MCP address an agent signs in to; absent while unknown, null where agent sign-in is off. */
  signInResource?: string | null;
}

/** What to choose on the page an agent signs in on: a team is named, since Personal is chosen there at first. */
function whatToChoose(workspace: Workspace, client: AgentClient): string {
  if (workspace.kind === "team") return `Under “Where may it work?” choose ${workspace.name ?? "this workspace"}`;
  return `Choose what ${client === "claude-code" ? "your assistant" : "it"} may do`;
}

/** Connect your AI assistant: the lines that let an agent sign in, or this Sarati's MCP address and a key made for what the agent may do, shown once inside each client's ready setup. */
export function ConnectAgentDialog(props: ConnectAgentDialogProps) {
  if (!props.open) return null;
  return <ConnectAgentBody {...props} />;
}

function ConnectAgentBody({ initialChoice, resumed = false, onClose, returnFocusTo, signInResource }: ConnectAgentDialogProps) {
  const router = useRouter();
  const workspace = useWorkspace();
  const [baseUrl] = useState(() => api.apiOrigin());
  const [how, setHow] = useState<How>(() => (signInResource && !resumed && initialChoice === undefined ? "sign-in" : "key"));
  const toKeyButton = useRef<HTMLButtonElement>(null);
  const toSignInButton = useRef<HTMLButtonElement>(null);
  const switchedHow = useRef(false);
  const [choice, setChoice] = useState<AgentChoice>(initialChoice ?? "build");
  const [existing, setExisting] = useState(false);
  const [issued, setIssued] = useState<Issued | null>(null);
  const attempt = useKeyAttempt();
  const [note, setNote] = useState(resumed);
  const [reverifying, setReverifying] = useState(false);
  const [guard, setGuard] = useState(false);
  const [client, setClient] = useState<AgentClient>("claude-code");
  const { count, reload } = useToolCount();
  const setupButton = useRef<HTMLButtonElement>(null);
  const newKeyButton = useRef<HTMLButtonElement>(null);
  const moved = useRef<"existing" | "choose" | null>(null);
  const key = issued?.key ?? null;
  const signingIn = how === "sign-in" && Boolean(signInResource);
  const command = (c: AgentClient) => (signingIn ? signInSetup(c, signInResource!) : clientSetup(c, baseUrl, key?.key ?? PLACEHOLDER));
  const copying = useCommandCopy(command, client, key);
  const busy = attempt.busy;

  useEffect(() => () => forgetKeptChoice(), []);

  useEffect(() => {
    if (key) copying.copyRef.current?.focus();
  }, [key, copying.copyRef]);

  useEffect(() => {
    if (!switchedHow.current) return;
    switchedHow.current = false;
    (how === "sign-in" ? toKeyButton : toSignInButton).current?.focus();
  }, [how]);

  useEffect(() => {
    const to = moved.current;
    moved.current = null;
    if (to === "existing") newKeyButton.current?.focus();
    if (to === "choose") setupButton.current?.focus();
  }, [existing]);

  const nameFor = (taken: ReadonlySet<string>) => agentKeyName(choice, new Date(), taken);

  const create = async () => {
    if (busy || attempt.final) return;
    setNote(false);
    const outcome = await attempt.send(nameFor, CHOICE_SCOPES[choice]);
    if (outcome?.kind === "issued") setIssued({ key: outcome.key, choice });
    if (outcome?.kind === "reauth") {
      keepChoice(choice);
      setReverifying(true);
    }
  };

  const close = () => void attempt.leave(onClose);

  const toSettings = (e: { preventDefault: () => void }) => {
    if (!attempt.pending) return;
    e.preventDefault();
    void attempt.leave(() => {
      onClose();
      router.push(SETTINGS_PAGE.keys);
    });
  };

  const done = () => (key && !copying.copiedKey ? setGuard(true) : onClose());

  const copyAndClose = async () => {
    if (await copying.copy()) return onClose();
    setGuard(false);
  };

  const switchTo = (to: "existing" | "choose") => {
    moved.current = to;
    setExisting(to === "existing");
  };

  const onClient = (next: AgentClient) => {
    copying.clearFailed();
    setClient(next);
  };

  const switchHow = (to: How) => {
    switchedHow.current = true;
    copying.clearFailed();
    setHow(to);
  };

  if (signingIn) {
    return (
      <ConfirmDialog
        open
        wide="Connection steps"
        title="Connect your AI assistant"
        lead={{ icon: <Bot size={16} />, tone: "accent" }}
        message="Use Sarati from Claude Code or any other assistant that supports MCP. It acts as you."
        confirmLabel="Done"
        cancelLabel={null}
        returnFocusTo={returnFocusTo}
        onConfirm={onClose}
        onCancel={onClose}
      >
        <div className="flex flex-col gap-5">
          <section>
            <StepHeading n={1}>Add Sarati to your assistant</StepHeading>
            <ClientSetup
              setupOf={(c) => signInSetup(c, signInResource!)}
              hintOf={signInHintOf}
              issued={null}
              shownOnce={false}
              client={client}
              onClient={onClient}
              shown={false}
              onShown={copying.setShown}
              copied={copying.flash}
              failed={copying.failed}
              onCopy={() => void copying.copy()}
              copyRef={copying.copyRef}
              preRef={copying.preRef}
            />
          </section>
          <section>
            <StepHeading n={2}>Approve it in your browser</StepHeading>
            <p className="text-[11px] leading-4 m-0" style={MUTED}>
              {`${client === "claude-code" ? "" : "Your assistant opens Sarati there. "}${whatToChoose(workspace, client)}, then approve.`}
            </p>
            {client === "claude-code" && (
              <p className="text-[11px] leading-4 m-0" style={MUTED}>
                No browser? Type{" "}
                <code className="font-mono" style={INK}>
                  /mcp
                </code>{" "}
                in Claude Code and pick sarati.
              </p>
            )}
          </section>
          {client === "claude-code" && (
            <section>
              <StepHeading n={3}>Try it</StepHeading>
              <p className="text-[11px] leading-4 m-0" style={MUTED}>
                Start a new Claude Code session and ask: “Show my Sarati workflows.”
              </p>
            </section>
          )}
          <p className="text-[11px] leading-4 m-0" style={MUTED}>
            Your assistant can’t sign in?{" "}
            <button ref={toKeyButton} type="button" className={`${LINK} bg-transparent border-none p-0 cursor-pointer text-[11px]`} onClick={() => switchHow("key")}>
              Use an API key
            </button>
          </p>
        </div>
        <Footer mode="sign-in" />
      </ConfirmDialog>
    );
  }

  const stage = key ? "issued" : existing ? "existing" : "choose";
  const footerMode = stage === "existing" ? "existing" : (issued?.choice ?? choice);

  return (
    <>
      <ConfirmDialog
        open
        wide="Connection steps"
        title="Connect your AI assistant"
        lead={{ icon: <Bot size={16} />, tone: "accent" }}
        message="Use Sarati from Claude Code or any other assistant that supports MCP. It acts as you, in your personal workspace."
        confirmLabel={stage === "choose" ? (attempt.sending ? "Creating…" : attempt.pending ? "Try again" : "Create key") : "Done"}
        cancelLabel={stage === "choose" ? "Cancel" : null}
        confirmDisabled={stage === "choose" && attempt.final}
        busy={busy}
        dismissible={!reverifying && !guard}
        returnFocusTo={returnFocusTo}
        onConfirm={() => void (stage === "choose" ? create() : stage === "issued" ? done() : close())}
        onCancel={() => void (stage === "issued" ? done() : close())}
      >
        <div inert={busy} className={busy ? "opacity-50" : undefined}>
        <div className="flex flex-col gap-5">
          <AddressStep address={mcpAddress(baseUrl)} />
          {stage === "choose" && (
            <ChooseStep
              choice={choice}
              onChoose={setChoice}
              held={busy || attempt.pending}
              count={count}
              reload={reload}
              note={note}
              problem={attempt.problem}
              hints={!attempt.final}
              setupButton={setupButton}
              signInButton={signInResource ? toSignInButton : null}
              onSignIn={() => switchHow("sign-in")}
              onExisting={() => switchTo("existing")}
              onSettings={toSettings}
            />
          )}
          {issued && <IssuedCard issued={issued} />}
          {stage === "existing" && (
            <section>
              <StepHeading n={2} done>
                Using a key you already have
              </StepHeading>
              <p className="text-[11px] leading-4 m-0" style={MUTED}>
                Its scopes decide the assistant’s tools.{" "}
                <button ref={newKeyButton} type="button" className={`${LINK} bg-transparent border-none p-0 cursor-pointer text-[11px]`} onClick={() => switchTo("choose")}>
                  Make a new key instead
                </button>
              </p>
            </section>
          )}
          {stage === "choose" ? (
            <StepHeading n={3} muted>
              Add Sarati to your assistant — ready once the key is made
            </StepHeading>
          ) : (
            <section>
              <StepHeading n={3}>Add Sarati to your assistant</StepHeading>
              <ClientSetup
                setupOf={(c) => clientSetup(c, baseUrl, SLOT)}
                hintOf={(c) => hintOf(c, !key)}
                issued={key}
                shownOnce={stage === "issued"}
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
        back={{ to: resumeHref(here(), BACK_FLAG), label: "Back to Connect your AI assistant" }}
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
  hints,
  setupButton,
  signInButton,
  onSignIn,
  onExisting,
  onSettings,
}: {
  choice: AgentChoice;
  onChoose: (choice: AgentChoice) => void;
  held: boolean;
  count: Count;
  reload: () => Promise<void>;
  note: boolean;
  problem: KeyProblem | null;
  /** Offers a key you already have, or one made in Settings. */
  hints: boolean;
  setupButton: React.RefObject<HTMLButtonElement | null>;
  /** Where agent sign-in is on, the way back to it. */
  signInButton: React.RefObject<HTMLButtonElement | null> | null;
  onSignIn: () => void;
  onExisting: () => void;
  onSettings: (e: { preventDefault: () => void }) => void;
}) {
  const heading = useId();
  return (
    <section>
      <StepHeading n={2} id={heading}>
        What may it do?
      </StepHeading>
      <AgentChoiceGroup
        labelledBy={heading}
        choice={choice}
        onChoose={onChoose}
        held={held}
        invokeExtra={<CountLine count={count} onRetry={reload} />}
      />
      {note && (
        <p className="flex items-start gap-2 mt-2.5 text-xs leading-4 m-0" style={MUTED}>
          <Check size={13} aria-hidden className="shrink-0 mt-[1.5px]" style={{ color: "var(--orchestr-success)" }} />
          <span>You confirmed it’s you. Press Create key to make it.</span>
        </p>
      )}
      {problem && <KeyProblemAlert problem={problem} className="mt-2.5" />}
      {hints && (
        <>
          {signInButton && (
            <p className="text-[11px] leading-4 mt-2 m-0" style={MUTED}>
              Rather not copy a key?{" "}
              <button ref={signInButton} type="button" className={`${LINK} bg-transparent border-none p-0 cursor-pointer text-[11px]`} onClick={onSignIn}>
                Let the assistant sign in
              </button>
            </p>
          )}
          <p className={`text-[11px] leading-4 ${signInButton ? "mt-0.5" : "mt-2"} m-0`} style={MUTED}>
            Already have a key?{" "}
            <button ref={setupButton} type="button" className={`${LINK} bg-transparent border-none p-0 cursor-pointer text-[11px]`} onClick={onExisting}>
              Set up with it
            </button>
          </p>
          <p className="text-[11px] leading-4 mt-0.5 m-0" style={MUTED}>
            Want a different mix? Make a key in{" "}
            <Link className={LINK} href={SETTINGS_PAGE.keys} onNavigate={onSettings}>
              Settings › Keys
            </Link>
            .
          </p>
        </>
      )}
    </section>
  );
}
