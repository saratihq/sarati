"use client";

import { useRef, useState, type CSSProperties, type RefObject } from "react";
import Link from "next/link";
import { CornerDownRight, CornerUpLeft } from "lucide-react";
import * as api from "@/api/client";
import type { AgainOffer, AgainVersion, ListedRun, RunDetail, RunLink } from "@/api/client";
import { timeAgo } from "@/lib/format";
import { type AgainNote, type AgainWords, goesOnWith, goingOnWords, isAnythingOver, startingOverWords, versionLabel, whyNotAgain } from "@/lib/runAgain";
import { Button } from "./ui/button";
import { ChipGroup } from "./ui/chip-group";
import { ConfirmDialog } from "./ui/confirm-dialog";

/** How many steps are named before "and 26 more". */
const NAMED = 5;

/** What went wrong as it was started; only the service can know that nothing was. */
function whyNotStarted(e: unknown): string {
  if (e instanceof api.ApiError && (e.status < 500 || e.code === "run_again_not_started")) return e.message;
  return "It may have started already. Press Run again to check: it never starts twice.";
}

function Names({ names }: { names: string[] }) {
  const [all, setAll] = useState(false);
  const left = all ? 0 : names.length - NAMED;
  return (
    <>
      {(left > 1 ? names.slice(0, NAMED) : names).join(", ")}
      {left > 1 && (
        <>
          {" "}
          <button
            type="button"
            className="p-0 bg-transparent border-none cursor-pointer underline underline-offset-2"
            style={{ color: "inherit", font: "inherit" }}
            onClick={() => setAll(true)}
          >
            {`and ${left} more`}
          </button>
        </>
      )}
    </>
  );
}

function NoteLines({ notes, names: namesLook }: { notes: AgainNote[]; names: CSSProperties }) {
  return notes.map(({ text, names }) => (
    <span key={text} className="block break-words">
      {text}
      {names.length > 0 && (
        <span style={namesLook}>
          {" "}
          <Names names={names} />
        </span>
      )}
    </span>
  ));
}

// Spans, for they stand in the dialog's description: whoever hears it hears what happens twice before the button.
function Words({ words: { message, intro, done, notes, twice } }: { words: AgainWords }) {
  return (
    <>
      {message}
      {intro && <span className={message ? "block mt-2" : "block"}>{intro}</span>}
      {done.length > 0 && (
        <span className="block mt-1 max-h-[40vh] overflow-y-auto" style={{ color: "var(--orchestr-ink)" }}>
          <Names names={done} />
        </span>
      )}
      {notes.length > 0 && (
        <span className={`block space-y-1 ${message ? "mt-2" : ""}`} data-testid="run-again-notes">
          <NoteLines notes={notes} names={{ color: "var(--orchestr-ink)" }} />
        </span>
      )}
      {twice.length > 0 && (
        <span
          className="block mt-3 rounded-lg px-3 py-2 text-[12px] space-y-1.5 max-h-[40vh] overflow-y-auto"
          style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
          data-testid="run-again-twice"
        >
          <NoteLines notes={twice} names={{ fontWeight: 600 }} />
        </span>
      )}
    </>
  );
}

function VersionChoice({ versions, value, onChange }: { versions: AgainVersion[]; value: AgainVersion; onChange: (versionId: string | null) => void }) {
  const idOf = (version: AgainVersion): string => version.version_id ?? "";
  return (
    <div className="mt-4 flex items-center gap-2.5 text-[12px]" style={{ color: "var(--orchestr-ink-muted)" }}>
      <span aria-hidden>Version</span>
      <ChipGroup
        kind="filter"
        label="Version"
        chips={versions.map((version) => ({ value: idOf(version), label: versionLabel(version) }))}
        value={idOf(value)}
        onChange={(id) => onChange(versions.find((version) => idOf(version) === id)!.version_id)}
      />
    </div>
  );
}

/** Asks how a failed run is run again, and does it; starting over is asked once more, for it does what is done again. */
function RunAgainDialog({
  runId,
  offer,
  opener,
  onStarted,
  onStale,
  onClose,
}: {
  runId: string;
  offer: AgainOffer;
  opener: RefObject<HTMLButtonElement | null>;
  onStarted: (newRunId: string) => void;
  /** What was offered no longer holds: asks anew. */
  onStale: () => void;
  onClose: () => void;
}) {
  const { versions } = offer;
  const going = goesOnWith(offer);
  const [isOver, setIsOver] = useState(false);
  // By its id: what the offer says of it may be another thing once it was asked anew.
  const [chosen, setChosen] = useState<string | null>();
  // With nothing done there is nothing to repeat, so it is asked once.
  const startsOver = isOver || (going === null && isAnythingOver(offer));
  const able = startsOver || !going ? versions : versions.filter(({ goes_on }) => goes_on);
  const version = able.find(({ version_id }) => version_id === chosen) ?? able[0];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (from: "failure" | "beginning") => {
    setBusy(true);
    setError(null);
    try {
      onStarted((await api.runAgain(runId, { version_id: version.version_id, from, variables: version.variables })).run_id);
    } catch (e) {
      const newer = e instanceof api.ApiError && e.code === "run_again_already" ? (e.body as { run_id?: string | null }).run_id : null;
      if (newer) return onStarted(newer);
      setBusy(false);
      setError(whyNotStarted(e));
      if (e instanceof api.ApiError && e.status === 409) onStale();
    }
  };

  const words = startsOver ? startingOverWords(offer, version) : goingOnWords(offer, version);
  const isChoice = startsOver ? versions.length > 1 : versions.length > 1 && versions.every(({ goes_on }) => Boolean(goes_on) === Boolean(going));
  const back = startsOver && going !== null;
  return (
    <ConfirmDialog
      key={startsOver ? "over" : "on"}
      open
      title={words.title}
      message={<Words words={words} />}
      confirmLabel={startsOver ? "Run all again" : "Run again"}
      cancelLabel={back ? "Back" : "Cancel"}
      landOnCancel={startsOver}
      confirmDisabled={version.cannot_start !== null}
      busy={busy}
      consequence={error ?? undefined}
      returnFocusTo={() => opener.current}
      alt={
        !startsOver && isAnythingOver(offer)
          ? {
              label: "From the beginning",
              onClick: () => {
                setError(null);
                // What the live version can't go on with it can start with.
                if (!isChoice) setChosen(undefined);
                setIsOver(true);
              },
            }
          : undefined
      }
      onConfirm={() => void start(!startsOver && version.goes_on ? "failure" : "beginning")}
      onCancel={() => {
        if (!back) return onClose();
        setError(null);
        setChosen(undefined);
        setIsOver(false);
      }}
    >
      {isChoice && <VersionChoice versions={versions} value={version} onChange={setChosen} />}
    </ConfirmDialog>
  );
}

/** Runs the failed run `runId` again; beside its row's own button, which it lies over on a wide screen. */
export function RunAgainButton({
  runId,
  offer,
  underSteps = false,
  quiet = false,
  onStarted,
  onStale,
}: {
  runId: string;
  offer: AgainOffer;
  /** Stands under the run's steps, not in the row's corner. */
  underSteps?: boolean;
  /** Whether something else comes first, without which it would only fail again. */
  quiet?: boolean;
  onStarted: (newRunId: string) => void;
  /** Asks what is offered now, which `offer` is once this settles. */
  onStale: () => Promise<void>;
}) {
  const [asking, setAsking] = useState<"no" | "soon" | "now">("no");
  const opener = useRef<HTMLButtonElement>(null);
  const ask = async () => {
    setAsking("soon");
    await onStale();
    setAsking("now");
  };
  return (
    <div className={underSteps ? "mt-3" : "max-md:px-3.5 max-md:pb-3 md:absolute md:right-10 md:top-2"}>
      <Button ref={opener} variant={quiet ? "ghost" : "secondary"} size="sm" className="md:h-7" pending={asking === "soon"} onClick={() => void ask()}>
        Run again
      </Button>
      {asking === "now" && (
        <RunAgainDialog {...{ runId, offer, opener, onStarted }} onStale={() => void onStale()} onClose={() => setAsking("no")} />
      )}
    </div>
  );
}

/** In place of the button while it isn't known whether the run can be run again. */
export function AgainUnknown({ onRetry }: { onRetry: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const retry = async () => {
    setPending(true);
    await onRetry();
    setPending(false);
  };
  return (
    <p role="status" className="text-[12px] m-0 my-2" style={{ color: "var(--orchestr-ink-muted)" }}>
      Couldn&apos;t check whether this can run again.{" "}
      <Button variant="link" className="h-auto p-0 text-[12px] underline underline-offset-2" pending={pending} onClick={() => void retry()}>
        Check again
      </Button>
    </p>
  );
}

/** Why a failed run has no button, in its place; nothing where that goes without saying. */
export function WhyNotAgain({ offer, run }: { offer: AgainOffer; run: ListedRun }) {
  const switchedOff = offer.refusal === "switched_off";
  const why = whyNotAgain(offer, run);
  if (!why && !switchedOff) return null;
  return (
    <p className="text-[12px] m-0 my-2" style={{ color: "var(--orchestr-ink-muted)" }}>
      {why}
      {switchedOff && (
        <>
          This workflow is switched off.{" "}
          <Link href={`/workflows/${run.workflow_id}/overview`} className="underline underline-offset-2" style={{ color: "var(--orchestr-ink)" }}>
            Switch it on
          </Link>{" "}
          to run this again.
        </>
      )}
    </p>
  );
}

const howItEnded: Record<api.RunStatus, string> = {
  completed: "completed",
  error: "failed",
  cancelled: "was cancelled",
  running: "is running",
  waiting: "is waiting",
};

/** The run this one runs again, and the one that runs this one again. */
export function RunAgainLinks({ detail, onOpen }: { detail: RunDetail; onOpen: (runId: string) => boolean }) {
  const { again_of: earlier, run_again: newer } = detail;
  if (!earlier && !newer) return null;
  const linkTo = ({ run_id }: RunLink, words: string) =>
    run_id === null ? (
      words
    ) : (
      <Link
        href={`/workflows/${detail.workflow_id}/runs?run=${encodeURIComponent(run_id)}`}
        className="underline underline-offset-2"
        style={{ color: "var(--orchestr-ink)" }}
        onClick={(e) => {
          if (onOpen(run_id)) e.preventDefault();
        }}
      >
        {words}
      </Link>
    );
  const wentOn = detail.steps.some(({ taken_over }) => taken_over);
  const neverBegan = detail.steps.length === 0 && (detail.status === "error" || detail.status === "cancelled");
  const line = "text-[12px] m-0 mt-2 flex items-center gap-1.5";
  return (
    <div style={{ color: "var(--orchestr-ink-muted)" }} data-testid="run-again-links">
      {earlier && (
        <p className={line}>
          <CornerUpLeft size={12} className="shrink-0" />
          <span>
            {wentOn ? "Goes on from" : neverBegan ? "Meant to run again" : "Started over after"}{" "}
            {earlier.status ? linkTo(earlier, `the run that ${howItEnded[earlier.status]} ${timeAgo(earlier.started_at)}`) : "a run that was deleted"}
          </span>
        </p>
      )}
      {newer?.status && (
        <p className={line}>
          <CornerDownRight size={12} className="shrink-0" />
          <span>
            Run again in{" "}
            {linkTo(newer, `a new run, which ${howItEnded[newer.status]}${newer.status === "running" || newer.status === "waiting" ? "" : ` ${timeAgo(newer.started_at)}`}`)}
          </span>
        </p>
      )}
    </div>
  );
}
