"use client";

import { useRef, useState, type RefObject } from "react";
import Link from "next/link";
import { CornerDownRight, CornerUpLeft } from "lucide-react";
import * as api from "@/api/client";
import type { AgainOffer, AgainVersion, RunDetail, RunLink } from "@/api/client";
import { timeAgo } from "@/lib/format";
import { type AgainNote, goesOnWith, goingOnWords, isAnythingDone, startingOverWords, versionLabel } from "@/lib/runAgain";
import { Button } from "./ui/button";
import { ChipGroup } from "./ui/chip-group";
import { ConfirmDialog } from "./ui/confirm-dialog";

/** How many finished steps are named before "and 26 more". */
const NAMED = 5;

function DoneNames({ names }: { names: string[] }) {
  const [all, setAll] = useState(false);
  if (names.length === 0) return null;
  const left = all ? 0 : names.length - NAMED;
  const shown = left > 1 ? names.slice(0, NAMED) : names;
  return (
    <p className="text-[13px] m-0 mt-1 leading-relaxed break-words max-h-[40vh] overflow-y-auto" style={{ color: "var(--orchestr-ink)" }}>
      {shown.join(", ")}
      {left > 1 && (
        <>
          {" "}
          <button
            type="button"
            className="p-0 bg-transparent border-none cursor-pointer underline underline-offset-2"
            style={{ color: "var(--orchestr-ink)", font: "inherit" }}
            onClick={() => setAll(true)}
          >
            {`and ${left} more`}
          </button>
        </>
      )}
    </p>
  );
}

function Notes({ notes }: { notes: AgainNote[] }) {
  if (notes.length === 0) return null;
  return (
    <div
      className="mt-3 rounded-lg px-3 py-2 text-[12px] leading-relaxed space-y-1.5 max-h-[40vh] overflow-y-auto"
      style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
      data-testid="run-again-notes"
    >
      {notes.map(({ text, names }) => (
        <p key={text} className="m-0 break-words">
          {text}
          {names.length > 0 && <span className="font-semibold">{` ${names.join(", ")}`}</span>}
        </p>
      ))}
    </div>
  );
}

function VersionChoice({ versions, value, onChange }: { versions: AgainVersion[]; value: AgainVersion; onChange: (version: AgainVersion) => void }) {
  const idOf = (version: AgainVersion): string => version.version_id ?? "";
  return (
    <div className="mt-4 flex items-center gap-2.5 text-[12px]" style={{ color: "var(--orchestr-ink-muted)" }}>
      <span aria-hidden>Version</span>
      <ChipGroup
        kind="filter"
        label="Version"
        chips={versions.map((version) => ({ value: idOf(version), label: versionLabel(version) }))}
        value={idOf(value)}
        onChange={(id) => onChange(versions.find((version) => idOf(version) === id)!)}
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
  // With nothing done there is nothing to repeat, so it is asked once.
  const [startsOver, setStartsOver] = useState(going === null && isAnythingDone(offer));
  const [version, setVersion] = useState(going ?? versions[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (from: "failure" | "beginning") => {
    setBusy(true);
    setError(null);
    try {
      onStarted((await api.runAgain(runId, { version_id: version.version_id, from })).run_id);
    } catch (e) {
      const newer = e instanceof api.ApiError && e.code === "run_again_already" ? (e.body as { run_id?: string | null }).run_id : null;
      if (newer) return onStarted(newer);
      setBusy(false);
      setError(e instanceof Error ? e.message : "Couldn't run it again.");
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
      message={words.message}
      confirmLabel={startsOver ? "Run all again" : "Run again"}
      cancelLabel={back ? "Back" : "Cancel"}
      landOnCancel={startsOver}
      confirmDisabled={version.cannot_start !== null}
      busy={busy}
      consequence={error ?? undefined}
      returnFocusTo={() => opener.current}
      alt={
        !startsOver && isAnythingDone(offer)
          ? {
              label: "From the beginning",
              onClick: () => {
                setError(null);
                // What the live version can't go on with it can start with.
                if (!isChoice) setVersion(versions[0]);
                setStartsOver(true);
              },
            }
          : undefined
      }
      onConfirm={() => void start(!startsOver && version.goes_on ? "failure" : "beginning")}
      onCancel={() => {
        if (!back) return onClose();
        setError(null);
        setVersion(going);
        setStartsOver(false);
      }}
    >
      {words.intro && (
        <p className="text-[13px] m-0 mt-2 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
          {words.intro}
        </p>
      )}
      <DoneNames names={words.done} />
      <Notes notes={words.notes} />
      {isChoice && <VersionChoice versions={versions} value={version} onChange={setVersion} />}
    </ConfirmDialog>
  );
}

/** Runs the failed run `runId` again; beside its row's own button, which it lies over on a wide screen. */
export function RunAgainButton({
  runId,
  offer,
  onStarted,
  onStale,
}: {
  runId: string;
  offer: AgainOffer;
  onStarted: (newRunId: string) => void;
  onStale: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <div className="max-md:px-3.5 max-md:pb-3 md:absolute md:right-10 md:top-1.5">
      <Button ref={opener} variant="secondary" size="sm" className="md:h-7" onClick={() => setAsking(true)}>
        Run again
      </Button>
      {asking && (
        <RunAgainDialog
          key={offer.versions.map(({ version_id }) => version_id).join()}
          {...{ runId, offer, opener, onStarted, onStale }}
          onClose={() => setAsking(false)}
        />
      )}
    </div>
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
  const line = "text-[12px] m-0 mt-2 flex items-center gap-1.5";
  return (
    <div style={{ color: "var(--orchestr-ink-muted)" }} data-testid="run-again-links">
      {earlier && (
        <p className={line}>
          <CornerUpLeft size={12} className="shrink-0" />
          <span>
            {wentOn ? "Goes on from" : "Started over after"}{" "}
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
