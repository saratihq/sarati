"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Check, ChevronDown, GitBranch, GitMerge, MessageSquare, Plus, Rocket, X } from "lucide-react";
import * as api from "@/api/client";
import type {
  ConflictInfo,
  EnvPointer,
  MergeConflicts,
  MergeResolution,
  MergeResultResponse,
  ChangesRequest,
  ReviewApproval,
  ReviewDetail,
  ReviewSummary,
  ReviewTestSummary,
  ShownVersions,
  StepLeftAlone,
  WorkflowVersionSummary,
} from "@/api/client";
import { listEnvironments, removeEnvPointer } from "@/api/environments";
import type { EnvironmentSummary } from "@/api/environments";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { InlineError } from "@/components/ui/inline-error";
import { RetryRegion } from "@/components/ui/retry-region";
import { GLOSSARY, Tooltip } from "@/components/ui/term";
import { canMoveEnvPointers, ENV_POINTER_GATE, useOrgs } from "@/store/useOrgs";
import { newestVersion } from "@/lib/branchChanges";
import { timeAgo } from "@/lib/format";
import { getTagColor, isProtectedEnv, OFF_TAG_COLOR } from "@/lib/envPresentation";
import { goneBranches } from "@/lib/goneBranch";
import { EMPTY_CARD, isOpenReview, movedBranches, reviewCard } from "@/lib/reviewCard";
import { warnSaved } from "@/lib/save-warnings";
import { toast } from "@/lib/toast";
import { FOCUS_ROWS } from "@/lib/useKeepFocus";
import { useRetryHandBack } from "@/lib/useRetryHandBack";
import ActedThrough from "./ActedThrough";
import ConflictResolver from "./ConflictResolver";
import BranchVariables, { type WorkflowPlace } from "./BranchVariables";
import DiffView from "./DiffView";
import { SaratiLoader } from "./SaratiLogo";
import MergeBlockedNote from "./MergeBlockedNote";
import PromoteDialog from "./PromoteDialog";
import ReviewTestPanel from "./ReviewTestPanel";

// Review status pills.
const STATUS_STYLES: Record<string, { bg: string; text: string }> = {
  open: { bg: "var(--orchestr-info-tint)", text: "var(--orchestr-info)" },
  approved: { bg: "var(--orchestr-success-tint)", text: "var(--orchestr-success)" },
  rejected: { bg: "var(--orchestr-danger-tint)", text: "var(--orchestr-danger)" },
  merged: { bg: "var(--orchestr-accent-tint)", text: "var(--orchestr-ink-muted)" },
  closed: { bg: "var(--orchestr-accent-tint)", text: "var(--orchestr-ink-subtle)" },
};

// Reviewer verdicts — attribution shown in the review's conversation.
const APPROVAL_STYLES: Record<string, { label: string; text: string }> = {
  approved: { label: "approved", text: "var(--orchestr-success)" },
  rejected: { label: "requested changes", text: "var(--orchestr-danger)" },
  commented: { label: "commented", text: "var(--orchestr-ink-muted)" },
};

const LAPSED_BECAUSE: Record<NonNullable<ReviewApproval["lapsed"]>, string> = {
  moved: "the branch has changed since",
  unversioned: "it was given before approvals covered one exact version",
  replaced: "a later decision took its place",
  left: "they can't decide reviews here any more",
};

function mergedDetail(source: string, target: string, result: MergeResultResponse): string {
  return result.cleaned_up
    ? `"${source}" merged into "${target}" and was deleted`
    : `"${source}" merged into "${target}" and was kept`;
}

const CARD_STYLE = {
  background: "var(--orchestr-surface-card)",
  border: "1px solid var(--orchestr-line)",
} as const;

// Nested controls own their own clicks — the card must not navigate on top of them.
const NESTED_CONTROL_SELECTOR = "button, a, select, input, [role='menu']";

// Card-as-link behaviour shared by every clickable feed card, so pointer and keyboard agree.
function cardLinkProps(href: string, label: string, navigate: (to: string) => void) {
  return {
    role: "link",
    tabIndex: 0,
    "aria-label": label,
    onClick: (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest(NESTED_CONTROL_SELECTOR)) return;
      navigate(href);
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && e.target === e.currentTarget) navigate(href);
    },
  } as const;
}

/** Who still holds a review by asking for changes, first the person reading it, and what clears it; null when nobody does. */
function changesRequestedText(requests: ChangesRequest[]): string | null {
  if (requests.length === 0) return null;
  const reviewers = requests.filter((r) => !r.cleared_by_others).sort((a, b) => Number(b.is_you) - Number(a.is_you));
  const names = reviewers.map((r) => (r.is_you ? "You" : r.reviewer_name || "Someone"));
  if (names.length > 1) {
    return `${names.slice(0, -1).join(", ")} and ${names.at(-1)} asked for changes — each clears theirs by approving.`;
  }
  const [{ is_you: isYou, is_author: isAuthor, reviewer_name: name }] = reviewers.length === 1 ? reviewers : requests;
  if (reviewers.length === 1) return `${names[0]} asked for changes — ${isYou ? "your" : "their"} approval clears it.`;
  const own = isAuthor ? "review" : "work";
  return isYou
    ? `You asked for changes on your own ${own} — the next approval clears it.`
    : `${name || (isAuthor ? "The author" : "Someone")} asked for changes on their own ${own} — the next approval clears it.`;
}

function itemTime(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : t;
}

type FeedItem =
  | { kind: "version"; ts: number; version: WorkflowVersionSummary }
  | { kind: "review"; ts: number; review: ReviewSummary };

function TagChip({ tag, inactive }: { tag: string; inactive: boolean }) {
  const color = getTagColor(tag);
  return (
    <Tooltip content={inactive ? "Deployed but not active — credentials may need configuring at the source" : GLOSSARY.tag}>
      <span
        className="text-[9px] py-[1px] px-1.5 rounded font-semibold uppercase inline-flex items-center gap-1"
        style={{ background: color.bg, color: color.text }}
      >
        {tag}
        {inactive && (
          <span
            className="w-1 h-1 rounded-full"
            style={{ background: "var(--orchestr-warning)", boxShadow: "0 0 4px var(--orchestr-warning)" }}
          />
        )}
      </span>
    </Tooltip>
  );
}

interface ConfirmOptions {
  title?: string;
  message: string;
  consequence?: string;
  confirmLabel?: string;
  /** Solid-danger confirm CTA (pointer removals). */
  destructive?: boolean;
  /** Focus opens on Cancel, so pressing Enter twice confirms nothing. */
  landOnCancel?: boolean;
  /** Where focus goes on close, when the control that opened it is gone. */
  returnFocusTo?: () => HTMLElement | null | undefined;
}

// One reviewer verdict line — who approved / requested changes, plus their note; one that no longer counts has no colour and says why.
function ApprovalRow({ approval }: { approval: ReviewApproval }) {
  const { label, text } = APPROVAL_STYLES[approval.decision] || APPROVAL_STYLES.commented;
  const color = approval.lapsed ? "var(--orchestr-ink-subtle)" : text;
  const Icon = approval.decision === "rejected" ? X : Check;
  return (
    <div className="flex items-start gap-2 text-[12px]">
      <Icon size={13} className="mt-0.5 shrink-0" style={{ color }} />
      <div className="min-w-0">
        <span className="font-semibold" style={{ color: "var(--orchestr-ink)" }}>
          {approval.reviewer_name || "Someone"}
        </span>{" "}
        <span style={{ color }}>{label}</span>
        <span className="ml-1.5 text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {timeAgo(approval.created_at)}
          {approval.nobody_else_could && " · everybody’s work is in it"}
          {approval.lapsed && ` · no longer counts: ${LAPSED_BECAUSE[approval.lapsed]}`}
        </span>
        {approval.comment && (
          <div className="mt-0.5 whitespace-pre-wrap break-words" style={{ color: "var(--orchestr-ink-muted)" }}>
            {approval.comment}
          </div>
        )}
      </div>
    </div>
  );
}

/** Whether a test result covers what the branches hold now: the service's content answer once the detail has caught up with it. */
function testIsCurrent(result: ReviewTestSummary | null, detail: ReviewDetail | null): boolean {
  if (!detail || !result) return true;
  if (result.tested_at === detail.last_test?.tested_at) return detail.last_test_current !== false;
  return (
    result.source_version_id === detail.source_head_version_id &&
    result.target_version_id === detail.target_head_version_id
  );
}

/** A merge refused for conflicts, which the source takes and resolves first; it takes the place of the button that asked. */
interface UpdateOffer {
  source: string;
  target: string;
  /** Null for a merge asked for on the branch itself. */
  reviewId: string | null;
  refusal: string;
}

interface ReviewFeedCardProps {
  workflowId: string;
  review: ReviewSummary;
  initiallyExpanded: boolean;
  busy: boolean;
  /** Where the workflow lives: its environments for the pre-merge test, and the values of the variables the branch reads. */
  place: WorkflowPlace;
  /** `shownVersionId` is the source head the card showed, so a branch that moved since is refused rather than approved unseen; answers whether it was recorded. */
  onApproval: (
    review: ReviewSummary,
    decision: "approved" | "rejected",
    comment: string | undefined,
    shownVersionId: string | null,
  ) => Promise<boolean>;
  onMergeRequest: (review: ReviewSummary, shown: ShownVersions) => void;
  updateOffer: UpdateOffer | null;
  onUpdate: (offer: UpdateOffer) => void;
  onCloseReview: (review: ReviewSummary) => void;
  /** Bumped after any pre-merge test in the feed: a test on one review can change whether another may merge. */
  testEpoch: number;
  /** A test was pressed; what the last press was refused for no longer stands. */
  onTestStart: () => void;
  /** A test refused because a branch has changed since the card was loaded. */
  onTestMoved: (refusal: unknown) => void;
  onTested: () => void;
  /** Bumped by the page after any change — a protection toggle or a merge can change the gate's answer too. */
  refreshKey: number;
  /** Bumped when a refusal said this review's branches have changed, or the person changed them from here: its next answer's versions go on the card. */
  told: number;
}

function UpdateLabel({ offer }: { offer: UpdateOffer }) {
  return (
    <span className="truncate">
      Update {offer.source} from {offer.target}
    </span>
  );
}

/** What a merge changed on its target, whatever either branch did since; nothing when no version of it is left to compare. */
function MergedChanges({ workflowId, target, versionId }: { workflowId: string; target: string; versionId: string }) {
  const [pair, setPair] = useState<{ before: WorkflowVersionSummary; merged: WorkflowVersionSummary } | "gone" | "failed" | null>(null);
  useEffect(() => {
    let current = true;
    api
      .listVersions(workflowId, target)
      .then(({ versions }) => {
        if (!current) return;
        const merged = versions.find((v) => v.id === versionId);
        const before = merged && versions.find((v) => v.id === merged.parent_id);
        setPair(merged && before ? { before, merged } : "gone");
      })
      .catch(() => {
        if (current) setPair("failed");
      });
    return () => {
      current = false;
    };
  }, [workflowId, target, versionId]);

  if (pair === "gone") return null;
  if (pair === "failed") return <p className="text-[12px] text-[var(--orchestr-ink-subtle)] m-0 py-2">Couldn&apos;t load what this merge changed. Reopen to retry.</p>;
  if (!pair) return <DetailsLoading />;
  return (
    <>
      <p className="text-[12px] text-[var(--orchestr-ink-muted)] m-0 mb-1 wrap-anywhere">What the merge changed on {target}:</p>
      <DiffView
        workflowId={workflowId}
        fromVersion={pair.before.version_number}
        toVersion={pair.merged.version_number}
        fromVersionId={pair.before.id}
        toVersionId={pair.merged.id}
        fromBranch={target}
        toBranch={target}
      />
    </>
  );
}

/** That a branch has changed since the versions on the card, which stay until the person asks for the newer ones. */
function MovedLine({ branches, onShow }: { branches: string[]; onShow: () => void }) {
  const moved = branches.length > 0;
  return (
    <div
      className={moved ? "flex flex-wrap items-center justify-between gap-x-3 gap-y-2 mb-3 py-2 px-3 rounded-md" : undefined}
      style={moved ? { background: "var(--orchestr-warning-tint)" } : undefined}
    >
      <p role="status" className="text-[12px] m-0 min-w-0 wrap-anywhere" style={{ color: "var(--orchestr-ink)" }}>
        {moved &&
          `${branches.map((name) => `'${name}'`).join(" and ")} ${branches.length > 1 ? "have" : "has"} changed since you loaded this review.`}
      </p>
      {moved && (
        <Button variant="secondary" size="sm" onClick={onShow}>
          Show the changes
        </Button>
      )}
    </div>
  );
}

function DetailsLoading() {
  return (
    <div className="flex items-center justify-center py-4">
      <SaratiLoader size={24} />
    </div>
  );
}

function ReviewFeedCard({
  workflowId,
  review,
  initiallyExpanded,
  busy,
  place,
  onApproval,
  onMergeRequest,
  updateOffer,
  onUpdate,
  onCloseReview,
  testEpoch,
  onTestStart,
  onTestMoved,
  onTested,
  refreshKey,
  told,
}: ReviewFeedCardProps) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  // Each branch's newest version, resolved once on first expand.
  const [diffVersions, setDiffVersions] = useState<{ from: number; to: number } | null>(null);
  const [diffUnavailable, setDiffUnavailable] = useState(false);
  const [resolved, setResolved] = useState(false);

  const [card, update] = useReducer(reviewCard, EMPTY_CARD);
  const { detail, shown, test: testResult, failed: detailError } = card;
  const moved = movedBranches(card);
  const changesRef = useRef<HTMLDivElement>(null);
  const [commentBody, setCommentBody] = useState("");
  const [postingComment, setPostingComment] = useState(false);
  const [note, setNote] = useState("");

  useEffect(() => {
    if (!expanded || resolved || review.status === "merged") return;
    let cancelled = false;
    Promise.all([
      api.listVersions(workflowId, review.target_branch),
      api.listVersions(workflowId, review.source_branch),
    ])
      .then(([tv, sv]) => {
        if (cancelled) return;
        const from = newestVersion(tv.versions)?.version_number;
        const to = newestVersion(sv.versions)?.version_number;
        if (from === undefined || to === undefined) setDiffUnavailable(true);
        else setDiffVersions({ from, to });
        setResolved(true);
      })
      .catch(() => {
        if (cancelled) return;
        setDiffUnavailable(true);
        setResolved(true);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, resolved, workflowId, review.status, review.target_branch, review.source_branch]);

  // A change made to a branch in another tab is said on the card once this one has focus back.
  const [focused, setFocused] = useState(0);
  useEffect(() => {
    if (!expanded) return;
    const askAgain = () => setFocused((n) => n + 1);
    window.addEventListener("focus", askAgain);
    return () => window.removeEventListener("focus", askAgain);
  }, [expanded]);

  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    api
      .getReview(workflowId, review.id)
      .then((d) => {
        if (!cancelled) update({ type: "answered", detail: d, told });
      })
      .catch(() => {
        if (!cancelled) update({ type: "failed" });
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, workflowId, review.id, review.updated_at, testEpoch, refreshKey, told, focused]);

  // Open, the card refetches its detail with the list, and the detail answered the gate; folded, only the list is kept up to date.
  const standing = (expanded && detail) || review;
  const { status } = standing;
  const actionable = isOpenReview(status);
  const nothingToReview = actionable && moved.length === 0 && detail?.up_to_date === true;
  // A protected merge needs an approval of the source's current version; an older one is stale.
  const approvalStale = status === "approved" && standing.target_protected === true && standing.approval_current === false;
  const pill = approvalStale
    ? { label: "approval out of date", bg: "var(--orchestr-warning-tint)", text: "var(--orchestr-warning)" }
    : { label: status, ...(STATUS_STYLES[status] || STATUS_STYLES.open) };
  const canMerge = !nothingToReview && status === "approved" && !approvalStale;
  const changesRequested = changesRequestedText(detail?.changes_requested_by ?? []);
  const approvalRefused = nothingToReview ? null : detail?.approval_refused;
  // Somebody else's approval stands, so there is nothing left for them to approve.
  const offersApprove = !(canMerge && approvalRefused);
  const approvalRefusedId = `approval-refused-${review.id}`;
  // Comments/approvals are rejected server-side once a review is merged/closed.
  const canCollaborate = actionable;
  // The thread's own length is the truth once loaded; the summary count covers the gap before that.
  const commentCount = detail ? detail.comments.length : review.comment_count;

  const handlePostComment = async () => {
    const body = commentBody.trim();
    if (!body || postingComment) return;
    setPostingComment(true);
    try {
      const created = await api.addReviewComment(workflowId, review.id, body);
      update({ type: "commented", comment: created });
      setCommentBody("");
    } catch (e) {
      toast.error("Failed to post comment", e instanceof Error ? e.message : undefined);
    } finally {
      setPostingComment(false);
    }
  };

  const submitApproval = async (decision: "approved" | "rejected") => {
    const recorded = await onApproval(review, decision, note.trim() || undefined, shown?.source ?? null);
    if (recorded) setNote("");
  };

  const showChanges = () => {
    // The line goes with its button, so focus lands on what the button brought.
    changesRef.current?.focus();
    update({ type: "show" });
  };

  return (
    <div id={`feed-review-${review.id}`} className="rounded-xl p-4 scroll-mt-16" style={CARD_STYLE}>
      <div className="flex items-baseline gap-2">
        <span
          className="text-[9px] py-[1px] px-1.5 rounded font-semibold uppercase shrink-0"
          style={{ background: pill.bg, color: pill.text }}
        >
          {pill.label}
        </span>
        <span className="text-[13px] font-semibold flex-1 min-w-0 wrap-anywhere" style={{ color: "var(--orchestr-ink)" }}>
          {review.title}
        </span>
        <span className="text-[11px] shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {timeAgo(review.created_at)}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 mt-1 text-[11px] wrap-anywhere" style={{ color: "var(--orchestr-ink-muted)" }}>
        <span>
          {review.source_branch} &rarr; {review.target_branch}
        </span>
        <span className="inline-flex items-center gap-1">
          <MessageSquare size={11} />
          {commentCount} comment{commentCount !== 1 ? "s" : ""}
        </span>
        {review.approval_count > 0 && (
          <span
            className="inline-flex items-center gap-1"
            style={{ color: approvalStale ? "var(--orchestr-ink-subtle)" : "var(--orchestr-success)" }}
          >
            <Check size={11} />
            {review.approval_count} approval{review.approval_count !== 1 ? "s" : ""}
          </span>
        )}
        {review.author_name && (
          <span>
            by {review.author_name}
            <ActedThrough madeBy={review.made_by} />
          </span>
        )}
      </div>

      <div className="mt-2.5">
        <button
          onClick={() => setExpanded((e) => !e)}
          className="inline-flex items-center gap-1.5 bg-transparent border-none p-0 cursor-pointer text-[11px] uppercase tracking-[1px] font-semibold text-[color:var(--orchestr-ink-muted)]"
        >
          <ChevronDown
            size={12}
            style={{ transform: expanded ? "none" : "rotate(-90deg)", transition: "transform 0.15s" }}
          />
          Details
        </button>
      </div>

      {expanded && (
        <div className="mt-2">
          {detail?.description && (
            <div
              className="text-[12px] mb-3 whitespace-pre-wrap break-words"
              style={{ color: "var(--orchestr-ink-muted)" }}
            >
              {detail.description}
            </div>
          )}

          <MovedLine branches={moved} onShow={showChanges} />
          <div ref={changesRef} tabIndex={-1} role="group" aria-label="Changes" className="rounded-lg">
            {status === "merged" ? (
              <>
                {!detail && !detailError && <DetailsLoading />}
                {detail?.merged_version_id && (
                  <MergedChanges workflowId={workflowId} target={review.target_branch} versionId={detail.merged_version_id} />
                )}
              </>
            ) : nothingToReview ? (
              <div className="text-[12px] text-[var(--orchestr-ink-subtle)] py-2">
                Nothing to review — {review.target_branch} already has every change on {review.source_branch}.
              </div>
            ) : diffUnavailable ? (
              <div className="text-[12px] text-[var(--orchestr-ink-subtle)] py-2">Changes couldn&apos;t be loaded for these branches.</div>
            ) : !diffVersions || (!detail && !detailError) ? (
              <DetailsLoading />
            ) : (
              <DiffView
                workflowId={workflowId}
                fromVersion={diffVersions.from}
                toVersion={diffVersions.to}
                fromVersionId={shown?.target}
                toVersionId={shown?.source}
                fromBranch={review.target_branch}
                toBranch={review.source_branch}
                below={(diff) => actionable && <BranchVariables diff={diff} place={place} />}
              />
            )}
          </div>

          {/* Pre-merge "Test this branch" */}
          {!nothingToReview && (
            <ReviewTestPanel
              workflowId={workflowId}
              reviewId={review.id}
              sourceBranch={review.source_branch}
              shown={shown}
              environments={place.environments}
              result={testResult}
              current={testIsCurrent(testResult, detail)}
              gate={
                actionable &&
                detail?.target_protected &&
                (!testResult || detail.last_test?.tested_at === testResult.tested_at)
                  ? { blocked: !!detail.merge_blocked_by_test }
                  : null
              }
              onStart={onTestStart}
              onMoved={onTestMoved}
              onResult={(result) => {
                update({ type: "tested", test: result });
                onTested();
              }}
              canRun={actionable}
            />
          )}

          {/* ─── Conversation: reviewer verdicts + comment thread + input ─── */}
          <div className="mt-3 pt-3 space-y-3" style={{ borderTop: "1px solid var(--orchestr-line)" }}>
            {detailError && !detail && (
              <div className="text-[11px]" style={{ color: "var(--orchestr-danger)" }}>
                {actionable
                  ? "Couldn't load this review, so you can't test it, approve it or request changes yet. Reopen to retry."
                  : "Couldn't load the conversation. Reopen to retry."}
              </div>
            )}

            {detail && detail.approvals.length > 0 && (
              <div className="space-y-1.5">
                {detail.approvals.map((a) => (
                  <ApprovalRow key={a.id} approval={a} />
                ))}
              </div>
            )}

            {detail && (
              <div className="space-y-2">
                {detail.comments.length === 0 ? (
                  <div className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                    No comments yet.
                  </div>
                ) : (
                  detail.comments.map((c) => (
                    <div key={c.id} className="text-[12px]">
                      <span className="font-semibold" style={{ color: "var(--orchestr-ink)" }}>
                        {c.author_name || "Someone"}
                      </span>
                      <ActedThrough madeBy={c.made_by} />
                      <span className="ml-1.5 text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                        {timeAgo(c.created_at)}
                      </span>
                      <div className="mt-0.5 whitespace-pre-wrap break-words" style={{ color: "var(--orchestr-ink-muted)" }}>
                        {c.body}
                      </div>
                    </div>
                  ))
                )}

                {canCollaborate && (
                  <div className="flex items-start gap-2 pt-1">
                    <textarea
                      value={commentBody}
                      onChange={(e) => setCommentBody(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") void handlePostComment();
                      }}
                      placeholder="Leave a comment"
                      rows={2}
                      className="flex-1 py-1.5 px-2.5 rounded text-[12px] border-none outline-none resize-none"
                      style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink)" }}
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void handlePostComment()}
                      disabled={!commentBody.trim()}
                      focusableWhenDisabled
                      pending={postingComment}
                    >
                      {postingComment ? "Posting..." : "Comment"}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>

          {actionable && (
            <div className="mt-3 pt-3 space-y-2" style={{ borderTop: "1px solid var(--orchestr-line)" }}>
              {!nothingToReview && (
                <textarea
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Optional note — why you're approving or requesting changes"
                  rows={2}
                  className="w-full py-1.5 px-2.5 rounded text-[12px] border-none outline-none resize-none"
                  style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink)" }}
                />
              )}
              {!nothingToReview && changesRequested && (
                <div
                  className="text-[11px] py-2 px-3 rounded-md"
                  style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
                >
                  {changesRequested}
                </div>
              )}
              {!nothingToReview && approvalStale && (
                <div
                  className="text-[11px] py-2 px-3 rounded-md"
                  style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
                >
                  {detail?.approval_stale_reason === "unversioned"
                    ? "Approved before approvals covered one exact version"
                    : `Approved before the latest changes to "${review.source_branch}"`}{" "}
                  — approve it again to merge into {review.target_branch}.
                </div>
              )}
              {!nothingToReview && detail?.merge_blocked_by_test && (
                <MergeBlockedNote
                  workflowId={workflowId}
                  reviewId={review.id}
                  targetBranch={review.target_branch}
                  blocking={detail.merge_blocked_by_test}
                />
              )}
              <div className="flex gap-2 flex-wrap">
                {!nothingToReview && (
                  <>
                    {offersApprove && (
                      <Button
                        variant="success"
                        size="sm"
                        onClick={() => void submitApproval("approved")}
                        disabled={busy || !detail || !!approvalRefused}
                        aria-describedby={approvalRefused ? approvalRefusedId : undefined}
                        focusableWhenDisabled={busy}
                      >
                        Approve
                      </Button>
                    )}
                    <Button
                      variant="destructive"
                      size="sm"
                      onClick={() => void submitApproval("rejected")}
                      disabled={busy || !detail}
                      focusableWhenDisabled={busy}
                    >
                      Request changes
                    </Button>
                    {/* One button for both, so focus stays on it when a refused merge offers the update instead. */}
                    {canMerge && (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="max-w-full"
                        onClick={() => {
                          if (updateOffer) onUpdate(updateOffer);
                          else if (shown) onMergeRequest(review, shown);
                        }}
                        disabled={busy || !shown}
                        focusableWhenDisabled={busy}
                      >
                        {updateOffer ? <UpdateLabel offer={updateOffer} /> : "Merge"}
                      </Button>
                    )}
                  </>
                )}
                <Button variant="ghost" size="sm" onClick={() => onCloseReview(review)} disabled={busy} focusableWhenDisabled>
                  Close
                </Button>
              </div>
              {offersApprove && approvalRefused && (
                <p id={approvalRefusedId} className="text-[11px]" style={{ color: "var(--orchestr-ink-muted)" }}>
                  {approvalRefused}.
                </p>
              )}
              {canMerge && updateOffer && (
                <p className="text-[11px]" style={{ color: "var(--orchestr-danger)" }}>
                  {updateOffer.refusal}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface ActivityFeedProps {
  workflowId: string;
  branch: string;
  /** Bumped by the parent after a mutation elsewhere — triggers a refetch. */
  refreshKey: number;
  /** The workflow is switched off, so no environment starts what it holds. */
  off?: boolean;
  /** Called after any mutation in the feed so siblings (environments rail) refetch too. */
  onChanged: () => void;
  /** Called once a branch test has its result. */
  onTested?: () => void;
  /** Called after a successful merge so the parent lands the view on the target branch. */
  onMerged: (targetBranch: string) => void;
  /** Called when the workflow no longer has `branch`, for the parent to open another; without it the feed says why it couldn't load. Kept the same between renders. */
  onBranchGone?: (branch: string) => void;
  /** Deep link (?review=) — scroll that review card into view once loaded. */
  initialReviewId?: string | null;
  /** Deep link (?v=) — scroll that version card into view once loaded. */
  initialVersion?: number | null;
}

export default function ActivityFeed({
  workflowId,
  branch,
  refreshKey,
  off = false,
  onChanged,
  onTested,
  onMerged,
  onBranchGone,
  initialReviewId,
  initialVersion,
}: ActivityFeedProps) {
  const router = useRouter();
  const isMain = branch === "main";

  const [versions, setVersions] = useState<WorkflowVersionSummary[] | null>(null);
  // Main has everything on this branch, so a review or a merge of it would hold nothing.
  const [nothingNew, setNothingNew] = useState(false);
  const [testEpoch, setTestEpoch] = useState(0);
  const bumpTestEpoch = () => {
    setTestEpoch((e) => e + 1);
    onTested?.();
  };
  const [reviews, setReviews] = useState<ReviewSummary[] | null>(null);
  // Per-environment live pointers: env badges and the promote picker both read from here.
  const [envPointers, setEnvPointers] = useState<EnvPointer[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [updateOffer, setUpdateOffer] = useState<UpdateOffer | null>(null);
  const refusalToast = useRef<number | null>(null);
  // Per review, how often its card was told to take its branches' newer versions.
  const [told, setTold] = useState<Record<string, number>>({});
  const tellCard = (reviewId: string | null) => {
    if (reviewId) setTold((all) => ({ ...all, [reviewId]: (all[reviewId] ?? 0) + 1 }));
  };
  const [warning, setWarning] = useState<string | null>(null);
  // When this branch was forked (branch row created_at) — null on main/unknown.
  const [branchedAt, setBranchedAt] = useState<string | null>(null);
  // Why the page couldn't be loaded.
  const [failedLoad, setFailedLoad] = useState<string | null>(null);

  // Active conflict-resolution modal; `onResolve` re-POSTs the merge endpoint with the resolutions.
  const [resolver, setResolver] = useState<{
    conflicts: ConflictInfo[];
    stepsLeftAlone?: StepLeftAlone[];
    source: string;
    target: string;
    onResolve: (resolutions: MergeResolution[]) => Promise<MergeResultResponse>;
    /** The review it was pressed on; null for a branch's own merge. */
    reviewId: string | null;
    /** An update of a branch rather than a merge: what to say once it lands. */
    updated?: string;
  } | null>(null);

  // Resets on workflow/branch change but NOT on refreshKey, so refetches don't flash the whole feed.
  const resetKey = `${workflowId}:${branch}`;
  const [lastResetKey, setLastResetKey] = useState(resetKey);
  if (resetKey !== lastResetKey) {
    setLastResetKey(resetKey);
    setVersions(null);
    setNothingNew(false);
    setReviews(null);
    setEnvPointers([]);
    setError(null);
    setWarning(null);
    setResolver(null);
    setUpdateOffer(null);
    setBranchedAt(null);
    setFailedLoad(null);
  }

  const asked = useRef(0);
  const load = useCallback(async () => {
    const mine = ++asked.current;
    try {
      const [v, r, b] = await Promise.all([
        api.listVersions(workflowId, branch),
        api.listReviews(workflowId),
        // The branch row's created_at is the real "branched X ago"; the fork-point version's is not.
        isMain ? null : api.listBranches(workflowId).catch(() => null),
      ]);
      if (mine !== asked.current) return;
      setVersions(v.versions);
      setNothingNew(v.up_to_date === true);
      setEnvPointers(v.env_pointers ?? []);
      setReviews(r.reviews);
      setBranchedAt(b?.branches.find((entry) => entry.name === branch)?.created_at ?? null);
      setFailedLoad(null);
    } catch (e) {
      const [gone] = onBranchGone ? await goneBranches(e, workflowId, [branch]) : [];
      if (mine !== asked.current) return;
      if (gone) onBranchGone?.(gone);
      else setFailedLoad(e instanceof Error ? e.message : "Something went wrong");
    }
  }, [workflowId, branch, isMain, onBranchGone]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- its state is set only once the fetch answers
    void load();
  }, [load, refreshKey]);

  const listRef = useRef<HTMLDivElement>(null);
  const loadBack = useRetryHandBack(failedLoad === null, () => listRef.current);

  // The error row replaces the spinner — a failed load must not sit under one forever.
  const loading = failedLoad === null && (versions === null || reviews === null);
  const loadError = (reason: string) => {
    if (isMain) return `Couldn't load the activity on main: ${reason}`;
    return versions === null
      ? `Couldn't load "${branch}", so you can't review or merge it yet: ${reason}`
      : `Couldn't load what's new on "${branch}", so you can't merge it yet: ${reason}`;
  };

  // One reverse-chronological stream: the branch's versions plus the reviews touching it.
  const items = useMemo<FeedItem[]>(() => {
    const list: FeedItem[] = [];
    for (const v of versions ?? []) list.push({ kind: "version", ts: itemTime(v.created_at), version: v });
    for (const r of reviews ?? []) {
      if (isMain || r.source_branch === branch || r.target_branch === branch) {
        list.push({ kind: "review", ts: itemTime(r.created_at), review: r });
      }
    }
    return list.sort((a, b) => b.ts - a.ts);
  }, [versions, reviews, branch, isMain]);

  // Deep-link scroll (?review= / ?v=), consumed once after first load.
  const scrolledRef = useRef(false);
  useEffect(() => {
    if (loading || versions === null || scrolledRef.current) return;
    scrolledRef.current = true;
    const targetId =
      initialReviewId != null
        ? `feed-review-${initialReviewId}`
        : initialVersion != null
          ? `feed-version-${initialVersion}`
          : null;
    if (!targetId) return;
    const card = document.getElementById(targetId);
    // Centred, a tall card would open with its title out of sight.
    const block = card && card.offsetHeight > window.innerHeight / 2 ? "start" : "center";
    card?.scrollIntoView({ behavior: "smooth", block });
  }, [loading, versions, initialReviewId, initialVersion]);

  // One confirm dialog for merges, closing a review and removing an environment's pointer.
  const [confirm, setConfirm] = useState<ConfirmOptions | null>(null);
  const confirmCallbackRef = useRef<(() => void) | null>(null);
  const showConfirm = useCallback((opts: ConfirmOptions, onConfirm: () => void) => {
    confirmCallbackRef.current = onConfirm;
    setConfirm(opts);
  }, []);

  const [openDiffIds, setOpenDiffIds] = useState<Set<string>>(new Set());
  const toggleDiff = (id: string) =>
    setOpenDiffIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const headVersionNumber = (versions ?? []).reduce((m, v) => Math.max(m, v.version_number), 0);

  // Gate: the Promote menu is the only pointer-mover, so gating this one button covers both
  // directions; a plain org member would otherwise hit a 403.
  const canMovePointers = useOrgs(canMoveEnvPointers);

  const [promoteMenuId, setPromoteMenuId] = useState<string | null>(null);
  const [pendingPromote, setPendingPromote] = useState<{
    environment: EnvironmentSummary;
    version: WorkflowVersionSummary;
  } | null>(null);
  const promoteMenuRef = useRef<HTMLDivElement>(null);
  const promoteMenus = useRef(new Map<string, HTMLButtonElement>());

  // The environments of the workflow's own workspace, not the active one; kept across refetches so a failure never blanks it.
  const [environments, setEnvironments] = useState<EnvironmentSummary[] | null>(null);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgless, setOrgless] = useState(false);
  const [envsFailed, setEnvsFailed] = useState(false);
  const envsAsked = useRef(0);

  const loadEnvironments = useCallback(async () => {
    const asked = ++envsAsked.current;
    try {
      const wf = await api.getWorkflow(workflowId);
      const res = await listEnvironments(wf.org_id);
      if (asked !== envsAsked.current) return;
      setOrgId(wf.org_id ?? null);
      setOrgless(!wf.org_id);
      setEnvironments(res.environments);
      setEnvsFailed(false);
    } catch {
      if (asked === envsAsked.current) setEnvsFailed(true);
    }
  }, [workflowId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- its state is set only once the fetch answers
    void loadEnvironments();
  }, [loadEnvironments, refreshKey]);

  const envsError = environments === null && envsFailed ? "Couldn't load environments, so there's nothing to promote to yet." : null;

  // Menu order: prod first, then the rest as the service lists them.
  const sortedEnvs = useMemo(
    () => (environments ? [...environments].sort((a, b) => Number(b.is_prod) - Number(a.is_prod)) : null),
    [environments],
  );
  const place = useMemo(
    () => ({ orgId, environments: sortedEnvs, liveIn: new Set(envPointers.map((pointer) => pointer.environment)) }),
    [orgId, sortedEnvs, envPointers],
  );

  useEffect(() => {
    const close = () => setPromoteMenuId(null);
    const handler = (e: MouseEvent) => {
      if (promoteMenuRef.current && !promoteMenuRef.current.contains(e.target as Node)) close();
    };
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const held = promoteMenuRef.current?.contains(document.activeElement);
      close();
      if (held && promoteMenuId) promoteMenus.current.get(promoteMenuId)?.focus();
    };
    if (promoteMenuId) {
      document.addEventListener("mousedown", handler);
      document.addEventListener("keydown", keyHandler);
    }
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("keydown", keyHandler);
    };
  }, [promoteMenuId]);

  const openPromote = (environment: EnvironmentSummary, version: WorkflowVersionSummary) => {
    setPromoteMenuId(null);
    setPendingPromote({ environment, version });
  };

  const dismissRefusal = () => {
    if (refusalToast.current !== null) toast.dismiss(refusalToast.current);
    refusalToast.current = null;
  };

  /** Says why a press was refused, at the top of the feed and where the person is looking, and loads the state it was refused for; `reviewId` is the card it was pressed on. */
  const sayRefused = (title: string, e: unknown, reviewId: string | null = null): string => {
    const reason = e instanceof Error ? e.message : "Something went wrong. Please try again.";
    dismissRefusal();
    setError(reason);
    refusalToast.current = toast.error(title, reason);
    if (api.isReviewMoved(e)) tellCard(reviewId);
    onChanged();
    return reason;
  };

  /** A new press: what the last one was refused for no longer stands. */
  const startPress = () => {
    dismissRefusal();
    setError(null);
  };

  // Un-promote; removing prod means the workflow goes dark, so the confirm says so.
  const handleRemovePointer = (env: EnvironmentSummary, v: WorkflowVersionSummary) => {
    setPromoteMenuId(null);
    const doRemove = async () => {
      startPress();
      try {
        await removeEnvPointer(workflowId, env.id);
        toast.success(`Removed from ${env.name}`, `No version is promoted to ${env.name} now.`);
        onChanged();
      } catch (e) {
        sayRefused(`Couldn't remove it from ${env.name}`, e);
      }
    };
    showConfirm(
      {
        title: `Remove v${v.version_number} from ${env.name}?`,
        message: `${env.name} stops running v${v.version_number}.`,
        consequence: env.is_prod
          ? "The workflow goes dark — no live version; prod triggers stop until you promote again."
          : `${env.name} triggers will skip until you promote another version.`,
        confirmLabel: `Remove from ${env.name}`,
        returnFocusTo: () => promoteMenus.current.get(v.id),
        destructive: true,
      },
      () => void doRemove(),
    );
  };

  // Every merge path opens this same resolver on conflicts, and lands the picks only on the versions they were made on.
  const openResolver = (
    source: string,
    target: string,
    { conflicts, steps_left_alone, source_version_id, target_version_id }: MergeConflicts,
    resolve: (shown: ShownVersions, resolutions: MergeResolution[]) => Promise<MergeResultResponse>,
    reviewId: string | null,
    updated?: string,
  ) => {
    const refusedTitle = updated ? "Couldn't update the branch" : "Couldn't merge";
    if (!conflicts || conflicts.length === 0) {
      // A conflicts status with no conflict list is a service contract violation — fail loudly.
      sayRefused(refusedTitle, new Error("The merge reported conflicts but returned none to resolve. Please retry."));
      return;
    }
    const onResolve = async (resolutions: MergeResolution[]) => {
      try {
        return await resolve({ source: source_version_id, target: target_version_id }, resolutions);
      } catch (e) {
        if (api.isReviewMoved(e)) {
          setResolver(null);
          sayRefused(refusedTitle, e, reviewId);
        }
        throw e;
      }
    };
    setResolver({ source, target, conflicts, stepsLeftAlone: steps_left_alone, onResolve, reviewId, updated });
  };

  const handleResolverMerged = (result: MergeResultResponse) => {
    const ctx = resolver;
    setResolver(null);
    warnSaved(ctx?.updated ? "Updated, with a warning" : "Merged, with a warning", result.warnings);
    if (ctx?.updated) {
      toast.success("Branch updated", ctx.updated);
      tellCard(ctx.reviewId);
      setUpdateOffer(null);
      setError(null);
      onChanged();
      return;
    }
    toast.success("Merge complete", ctx ? mergedDetail(ctx.source, ctx.target, result) : undefined);
    if (ctx) onMerged(ctx.target);
    else onChanged();
  };

  const [busy, setBusy] = useState(false);

  const handleApproval = async (
    review: ReviewSummary,
    decision: "approved" | "rejected",
    comment: string | undefined,
    shownVersionId: string | null,
  ): Promise<boolean> => {
    setBusy(true);
    startPress();
    try {
      const recorded = await api.approveReview(workflowId, review.id, decision, comment, shownVersionId);
      setUpdateOffer(null);
      if (decision === "rejected") toast.success("Changes requested");
      else if (recorded.review_status === "approved") toast.success("Review approved");
      else toast.info("Your approval is recorded", "The review still has changes requested.");
      onChanged();
      return true;
    } catch (e) {
      sayRefused(decision === "approved" ? "Couldn't approve" : "Couldn't request changes", e, review.id);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleMerge = async (review: ReviewSummary, shown: ShownVersions) => {
    setBusy(true);
    startPress();
    setUpdateOffer(null);
    try {
      const result = await api.mergeReview(workflowId, review.id, shown);
      if (result.status === "merged") {
        toast.success("Review merged", `"${review.source_branch}" merged into "${review.target_branch}"`);
        warnSaved("Merged, with a warning", result.warnings);
        onMerged(review.target_branch);
      } else {
        openResolver(
          review.source_branch,
          review.target_branch,
          result,
          (compared, resolutions) => api.mergeReview(workflowId, review.id, compared, resolutions),
          review.id,
        );
      }
    } catch (e) {
      const refusal = sayRefused("Couldn't merge", e, review.id);
      offerUpdateOn(e, { source: review.source_branch, target: review.target_branch, reviewId: review.id, refusal });
    } finally {
      setBusy(false);
    }
  };

  // Branch merge: the cleanup path into main without a review; same resolver on conflicts. `source` is the version the page showed.
  const handleMergeBranch = async (source: string) => {
    setBusy(true);
    startPress();
    setUpdateOffer(null);
    try {
      const result = await api.mergeBranch(workflowId, branch, "main", { source });
      if (result.status === "merged") {
        toast.success("Branch merged", mergedDetail(branch, "main", result));
        warnSaved("Merged, with a warning", result.warnings);
        onMerged("main");
      } else {
        openResolver(
          branch,
          "main",
          result,
          (compared, resolutions) => api.mergeBranch(workflowId, branch, "main", compared, resolutions),
          null,
        );
      }
    } catch (e) {
      const refusal = sayRefused("Couldn't merge", e);
      offerUpdateOn(e, { source: branch, target: "main", reviewId: null, refusal });
    } finally {
      setBusy(false);
    }
  };

  const offerUpdateOn = (e: unknown, offer: UpdateOffer) => {
    // A protected source takes no update itself; the refusal says to branch off it instead.
    const refusal = api.asProtectedMergeConflicts(e);
    setUpdateOffer(refusal && !refusal.source_protected ? offer : null);
  };

  // The branch takes the target's changes and resolves the conflicts here, where a review and a test see them.
  const handleUpdateFrom = async ({ source, target, reviewId }: UpdateOffer) => {
    // The refusal's toast would sit over the resolver's footer; the offer itself stays until the update lands.
    dismissRefusal();
    setBusy(true);
    try {
      const result = await api.updateBranch(workflowId, source, target);
      const next = `"${source}" has "${target}"'s changes — test it again and get it approved before merging`;
      if (result.status === "conflicts") {
        openResolver(
          target,
          source,
          result,
          async (compared, resolutions) => {
            const resolved = await api.updateBranch(workflowId, source, target, compared, resolutions);
            return { ...resolved, status: resolved.status === "conflicts" ? "conflicts" : "merged" };
          },
          reviewId,
          next,
        );
        return;
      }
      setUpdateOffer(null);
      setError(null);
      toast.success(result.status === "up_to_date" ? "Already up to date" : "Branch updated", next);
      warnSaved("Updated, with a warning", result.warnings);
      tellCard(reviewId);
      onChanged();
    } catch (e) {
      sayRefused("Couldn't update the branch", e, reviewId);
    } finally {
      setBusy(false);
    }
  };

  /** What a merge of this branch names as its source; none until the page has loaded all that merge and its dialog rely on. */
  const shownVersionId = nothingNew || failedLoad !== null ? undefined : newestVersion(versions ?? [])?.id;

  const handleMergeBranchRequest = (source: string) => {
    showConfirm(
      {
        title: "Merge into main?",
        // The rule, not whether the branch is protected now: anybody can change that until the press.
        message: `"${branch}" merges into "main" as one new version. Nothing goes live until a version is published. After the merge, "${branch}" is deleted along with its reviews, unless it is protected or a review of it into "main" is still under way. Such a review is marked merged.`,
        consequence: "There is no undo. To go back, open the version of main before it and save that again.",
        confirmLabel: "Merge",
        landOnCancel: true,
      },
      () => void handleMergeBranch(source),
    );
  };

  const handleMergeRequest = (review: ReviewSummary, shown: ShownVersions) => {
    showConfirm(
      {
        title: "Merge this review?",
        message: `"${review.source_branch}" merges into "${review.target_branch}" as one new version. Nothing goes live until a version is published.`,
        consequence: `There is no undo. To go back, open the version of ${review.target_branch} before it and save that again.`,
        confirmLabel: "Merge",
        landOnCancel: true,
      },
      () => handleMerge(review, shown),
    );
  };

  // Closing ends the review for good — reopening means creating a new one — so it takes a confirm.
  const handleCloseRequest = (review: ReviewSummary) => {
    showConfirm(
      {
        title: "Close this review?",
        message: `"${review.title}" will be closed without merging — the branches stay as they are.`,
        confirmLabel: "Close review",
      },
      () => void handleCloseReview(review),
    );
  };

  const handleCloseReview = async (review: ReviewSummary) => {
    setBusy(true);
    startPress();
    try {
      await api.closeReview(workflowId, review.id);
      toast.success("Review closed");
      onChanged();
    } catch (e) {
      sayRefused("Couldn't close the review", e);
    } finally {
      setBusy(false);
    }
  };

  // New review (branch → main).
  const [creating, setCreating] = useState(false);
  const [formTitle, setFormTitle] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Escape closes the create form.
  useEffect(() => {
    if (!creating) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCreating(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [creating]);

  const handleCreateReview = async () => {
    if (!formTitle.trim()) return;
    setSubmitting(true);
    startPress();
    try {
      await api.createReview(workflowId, {
        source_branch: branch,
        target_branch: "main",
        title: formTitle,
        description: formDesc || undefined,
      });
      toast.success("Review created");
      setCreating(false);
      setFormTitle("");
      setFormDesc("");
      onChanged();
    } catch (e) {
      sayRefused("Couldn't create the review", e);
    } finally {
      setSubmitting(false);
    }
  };

  // One Promote-menu entry per listed environment; the active one flips to "Remove from <env>".
  const renderPromoteEntry = (v: WorkflowVersionSummary, env: EnvironmentSummary) => {
    const { name } = env;
    const pointer = envPointers.find((p) => p.environment === name);
    const alreadyHere = pointer?.version_id === v.id;
    const mainOnlyBlocked = isProtectedEnv(env) && !isMain;
    const color = getTagColor(name);

    if (alreadyHere) {
      return (
        <button
          key={name}
          onClick={() => handleRemovePointer(env, v)}
          className="w-full text-left px-3 py-1.5 text-[12px] bg-transparent border-none cursor-pointer hover:bg-[var(--orchestr-accent-tint)] flex items-center gap-2"
          style={{ color: "var(--orchestr-danger)" }}
        >
          <span className="w-2 h-2 rounded-full" style={{ background: color.text }} />
          <span>Remove from {name}</span>
        </button>
      );
    }

    const disabled = mainOnlyBlocked || alreadyHere;
    const item = (
      <button
        key={name}
        onClick={() => !disabled && openPromote(env, v)}
        disabled={disabled}
        className="w-full text-left px-3 py-1.5 text-[12px] bg-transparent border-none cursor-pointer hover:bg-[var(--orchestr-accent-tint)] disabled:opacity-30 disabled:cursor-not-allowed flex items-center gap-2"
        style={{ color: alreadyHere ? color.text : "var(--orchestr-ink-muted)" }}
      >
        <span className="w-2 h-2 rounded-full" style={{ background: color.text }} />
        <span>Promote to {name}</span>
        {alreadyHere ? (
          <span className="text-[9px] ml-auto">active</span>
        ) : mainOnlyBlocked ? (
          <span className="text-[9px] ml-auto">main only</span>
        ) : pointer ? (
          <span className="text-[9px] ml-auto" style={{ color: "var(--orchestr-ink-subtle)" }}>runs v{pointer.version_number}</span>
        ) : null}
      </button>
    );
    return mainOnlyBlocked ? (
      <Tooltip key={name} block content={`${name} promotes from main only — merge this branch first`}>
        {item}
      </Tooltip>
    ) : (
      item
    );
  };

  // The fork point as its own card, labelled "<source> vN": version numbers are per-branch, so the
  // branch's own vN exists too and the two must not read as the same thing.
  const renderForkRow = (v: WorkflowVersionSummary, isOnlyHistory: boolean) => {
    const source = v.fork_source_branch || "main";
    return (
      <div
        key={v.id}
        id={`feed-version-${v.version_number}`}
        className="rounded-xl p-4"
        style={CARD_STYLE}
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <GitBranch size={13} style={{ color: "var(--orchestr-ink-muted)" }} />
          <span className="text-[13px] font-semibold" style={{ color: "var(--orchestr-ink)" }}>
            {source} v{v.version_number}
          </span>
          {branchedAt && (
            <span className="text-[11px] ml-auto" style={{ color: "var(--orchestr-ink-subtle)" }}>
              branched {timeAgo(branchedAt)}
            </span>
          )}
        </div>
        <p className="text-[12px] m-0 mt-1.5" style={{ color: "var(--orchestr-ink-muted)" }}>
          {`"${branch}" starts from ${source} v${v.version_number}.`}
          {isOnlyHistory && " What you change here stays on this branch until you merge it."}
        </p>
        {isOnlyHistory && (
          <Button variant="ai" size="sm" className="mt-3" asChild>
            <Link href={`/workflows/${workflowId}/edit?branch=${encodeURIComponent(branch)}`}>Open in the editor</Link>
          </Button>
        )}
      </div>
    );
  };

  const renderVersionCard = (v: WorkflowVersionSummary) => {
    const displayTags = (v.tags || []).filter((t) => t !== "latest");
    // Every env pointing at this version renders as its own chip, prod included.
    const pointedEnvs = envPointers.filter((p) => p.version_id === v.id);
    const isLive = pointedEnvs.some((p) => environments?.some((env) => env.is_prod && env.name === p.environment));
    const mainHead = isMain && v.version_number === headVersionNumber;
    const diffOpen = openDiffIds.has(v.id);
    // A branch's first version DOES have a parent — its fork point on the parent branch. The header
    // labels each side from the resolved branch, so that comparison is no longer mislabelled.
    const hasParent = Boolean(v.parent_id);
    const isHead = (v.tags || []).includes("latest");

    // The card itself is the edit affordance: head opens the editor, older versions continue-from
    // (?v=, so Save appends a new head and vN stays immutable).
    const editHref = isHead
      ? `/workflows/${workflowId}/edit${isMain ? "" : `?branch=${encodeURIComponent(branch)}`}`
      : `/workflows/${workflowId}/edit?v=${v.version_number}${isMain ? "" : `&branch=${encodeURIComponent(branch)}`}`;
    return (
      <div
        key={v.id}
        id={`feed-version-${v.version_number}`}
        className="rounded-xl p-4 group/vcard cursor-pointer transition-colors hover:border-[var(--orchestr-line-strong)]"
        style={CARD_STYLE}
        {...cardLinkProps(
          editHref,
          isHead ? `Open v${v.version_number} in the editor` : `Edit from v${v.version_number}`,
          (to) => router.push(to),
        )}
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[13px] font-semibold" style={{ color: "var(--orchestr-ink)" }}>
            v{v.version_number}
          </span>
          {displayTags.map((tag) => (
            <TagChip key={tag} tag={tag} inactive={v.inactive_tags?.includes(tag) ?? false} />
          ))}
          {pointedEnvs.map((p) => {
            const color = off ? OFF_TAG_COLOR : getTagColor(p.environment);
            const runs = off ? "comes back to once the workflow is switched on" : "runs right now";
            return (
              <Tooltip key={p.environment} content={`This is what ${p.environment} ${runs}`}>
                <span
                  className="text-[9px] py-[1px] px-1.5 rounded font-semibold uppercase inline-flex items-center gap-1"
                  style={{ background: color.bg, color: color.text }}
                >
                  <span className="w-1 h-1 rounded-full" style={{ background: color.text }} />
                  {p.environment}
                </span>
              </Tooltip>
            );
          })}
          {mainHead && (
            <Tooltip content={isLive ? "The newest saved version" : "The newest saved version — publish it when it should go live"}>
              <span
                className="text-[9px] py-[1px] px-1.5 rounded font-medium uppercase"
                style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-subtle)" }}
              >
                latest
              </span>
            </Tooltip>
          )}
          <span className="ml-auto inline-flex items-center gap-2.5 shrink-0">
            {!isHead && (
              <span
                className="text-[10px] opacity-0 group-hover/vcard:opacity-100 transition-opacity"
                style={{ color: "var(--orchestr-ink-subtle)" }}
              >
                click to edit from v{v.version_number}
              </span>
            )}
            {hasParent && (
              <button
                onClick={() => toggleDiff(v.id)}
                className="text-[11px] bg-transparent border-none p-0 cursor-pointer hover:underline"
                style={{ color: "var(--orchestr-ink-subtle)" }}
              >
                {diffOpen ? "hide changes" : "view changes"}
              </button>
            )}
            <span className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {timeAgo(v.created_at)}
            </span>
          </span>
        </div>

        {v.commit_message && (
          <div className="text-[12px] mt-1.5" style={{ color: "var(--orchestr-ink-muted)" }}>
            {v.commit_message}
          </div>
        )}
        {v.author && (
          <div className="text-[11px] mt-0.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
            by {v.author}
            <ActedThrough madeBy={v.made_by} />
          </div>
        )}

        {/* Actions row */}
        <div className="flex items-center gap-1.5 mt-2.5 flex-wrap">
          {isHead && (
            <Button variant="secondary" size="sm" asChild>
              <Link href={editHref}>Open in the editor</Link>
            </Button>
          )}
          {/* Promote: points an environment at this version, via the field-diff confirm. */}
          {!canMovePointers && (
            <Tooltip content={ENV_POINTER_GATE.promote}>
              <Button
                variant="ghost"
                size="xs"
                disabled
                aria-haspopup="menu"
                aria-expanded={false}
              >
                <Rocket size={12} />
                Promote
                <ChevronDown size={11} />
              </Button>
            </Tooltip>
          )}
          {canMovePointers && (
          <div className="relative" ref={promoteMenuId === v.id ? promoteMenuRef : undefined}>
            <Button
              ref={(menu) => {
                if (menu) promoteMenus.current.set(v.id, menu);
                else promoteMenus.current.delete(v.id);
              }}
              variant="ghost"
              size="xs"
              aria-label={`Promote v${v.version_number}`}
              onClick={() => setPromoteMenuId(promoteMenuId === v.id ? null : v.id)}
              aria-haspopup="menu"
              aria-expanded={promoteMenuId === v.id}
            >
              <Rocket size={12} />
              Promote
              <ChevronDown size={11} />
            </Button>
            {promoteMenuId === v.id && (
              <div
                className="absolute left-0 top-7 z-50 rounded-xl py-2 min-w-[220px]"
                style={{
                  background: "var(--orchestr-surface-raised)",
                  border: "1px solid var(--orchestr-line-strong)",
                  boxShadow: "0 8px 32px rgba(0,0,0,0.45)",
                }}
              >
                <RetryRegion error={envsError} onRetry={loadEnvironments} className={envsError ? "mx-2" : undefined}>
                  {sortedEnvs === null ? (
                    <div className="px-3 py-1.5 text-[12px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                      Loading environments…
                    </div>
                  ) : sortedEnvs.length > 0 ? (
                    sortedEnvs.map((env) => renderPromoteEntry(v, env))
                  ) : (
                    <div className="px-3 py-1.5 text-[12px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                      This workspace has no environments yet.
                    </div>
                  )}
                </RetryRegion>
                <div className="px-3 pt-2 mt-1" style={{ borderTop: "1px solid var(--orchestr-line)" }}>
                  <Link
                    href="/integrations?picker=0"
                    className="text-[11px] no-underline"
                    style={{ color: "var(--orchestr-ink-muted)" }}
                  >
                    Manage environments →
                  </Link>
                </div>
              </div>
            )}
          </div>
          )}

        </div>

        {diffOpen && hasParent && (
          <div className="mt-3">
            <DiffView
              workflowId={workflowId}
              fromVersion={v.version_number - 1}
              toVersion={v.version_number}
              // Ids identify both sides (invariant #1); DiffView labels them from the resolved branches.
              fromVersionId={v.parent_id}
              toVersionId={v.id}
              fromBranch={isMain ? undefined : branch}
              toBranch={isMain ? undefined : branch}
            />
          </div>
        )}
      </div>
    );
  };

  // What the target environment runs right now — the from side of the promote diff.
  const promotedNow = pendingPromote
    ? (envPointers.find((p) => p.environment === pendingPromote.environment.name) ?? null)
    : null;

  return (
    <div className="min-w-0">
      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.title}
        message={confirm?.message ?? ""}
        consequence={confirm?.consequence}
        destructive={confirm?.destructive}
        landOnCancel={confirm?.landOnCancel}
        confirmLabel={confirm?.confirmLabel ?? "Confirm"}
        returnFocusTo={confirm?.returnFocusTo}
        onConfirm={() => {
          setConfirm(null);
          confirmCallbackRef.current?.();
          confirmCallbackRef.current = null;
        }}
        onCancel={() => {
          setConfirm(null);
          confirmCallbackRef.current = null;
        }}
      />

      {error && (
        <div
          className="py-2 px-4 rounded-lg text-[11px] mb-4 flex items-center gap-3 flex-wrap"
          style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-danger)" }}
        >
          <span>{error}</span>
          {updateOffer?.reviewId === null && (
            <Button
              size="xs"
              variant="secondary"
              className="max-w-full"
              disabled={busy}
              focusableWhenDisabled
              onClick={() => void handleUpdateFrom(updateOffer)}
            >
              <UpdateLabel offer={updateOffer} />
            </Button>
          )}
        </div>
      )}

      {warning && (
        <div
          className="py-2 px-4 rounded-lg text-[11px] mb-4 flex items-start justify-between gap-4"
          style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
        >
          <span>{warning}</span>
          <button
            onClick={() => setWarning(null)}
            className="text-[10px] hover:underline bg-transparent border-none cursor-pointer"
            style={{ color: "var(--orchestr-warning)" }}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* New review — only off main; target is always main */}
      {!isMain && (
        <div className="mb-4">
          {creating ? (
            <form
              className="rounded-xl p-4 space-y-2"
              style={CARD_STYLE}
              onSubmit={(e) => {
                e.preventDefault();
                void handleCreateReview();
              }}
            >
              <div className="text-[11px] font-semibold" style={{ color: "var(--orchestr-ink-muted)" }}>
                {/* Explicit {" "} required: SWC drops the boundary space in a multi-line JSX run
                    containing an HTML entity (swc #11568). */}
                New review — {branch}{" "}&rarr; main
              </div>
              <label
                htmlFor="review-title"
                className="block text-[10px] font-medium pt-1"
                style={{ color: "var(--orchestr-ink-subtle)" }}
              >
                Title
              </label>
              <input
                id="review-title"
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                placeholder="What should reviewers look at?"
                autoFocus
                className="w-full py-1.5 px-2.5 rounded text-[12px] border-none outline-none"
                style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink)" }}
              />
              <label
                htmlFor="review-description"
                className="block text-[10px] font-medium pt-1"
                style={{ color: "var(--orchestr-ink-subtle)" }}
              >
                Description <span style={{ opacity: 0.6 }}>· optional</span>
              </label>
              <textarea
                id="review-description"
                value={formDesc}
                onChange={(e) => setFormDesc(e.target.value)}
                placeholder="Context for reviewers — what changed and why"
                rows={2}
                className="w-full py-1.5 px-2.5 rounded text-[12px] border-none outline-none resize-none"
                style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink)" }}
              />
              <div className="flex items-center gap-2">
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={submitting || !formTitle.trim()}
                  focusableWhenDisabled={submitting}
                >
                  {submitting ? "Creating..." : "Create review"}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setCreating(false)}>
                  Cancel
                </Button>
                {!formTitle.trim() && !submitting && (
                  <span className="text-[10px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                    Add a title to create the review
                  </span>
                )}
              </div>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => setCreating(true)} disabled={versions === null || nothingNew}>
                <Plus size={12} />
                New review
              </Button>
              <Tooltip content={GLOSSARY.merge}>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => shownVersionId && handleMergeBranchRequest(shownVersionId)}
                  disabled={busy || !shownVersionId}
                  focusableWhenDisabled={busy}
                >
                  <GitMerge size={13} />
                  Merge into main
                </Button>
              </Tooltip>
              {loading && (
                <span className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                  {`Loading "${branch}"…`}
                </span>
              )}
              {nothingNew && (
                <span className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                  {(versions ?? []).some((v) => !v.is_fork_point)
                    ? `main has everything on "${branch}" — save a change to review or merge it again.`
                    : `No changes on "${branch}" yet — save one to review or merge it.`}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {failedLoad !== null && (
        <div className="mb-4">
          <InlineError message={loadError(failedLoad)} retry={{ handBack: loadBack, load }} />
        </div>
      )}

      <div ref={listRef} className="rounded-xl">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <SaratiLoader size={48} />
          </div>
        ) : items.length === 0 ? (
          versions !== null && (
            <div className="rounded-xl p-6 text-center" style={CARD_STYLE}>
              <div className="text-[13px]" style={{ color: "var(--orchestr-ink-muted)" }}>
                {`No activity on ${isMain ? branch : `"${branch}"`} yet.`}
              </div>
              <div className="text-[12px] mt-1" style={{ color: "var(--orchestr-ink-subtle)" }}>
                Commit a version or open a review and it will show up here.
              </div>
            </div>
          )
        ) : (
          <div className="space-y-2.5" {...{ [FOCUS_ROWS]: "" }}>
            {items.map((item) =>
              item.kind === "version" ? (
                item.version.is_fork_point ? (
                  renderForkRow(
                    item.version,
                    !(versions ?? []).some((v) => !v.is_fork_point),
                  )
                ) : (
                  renderVersionCard(item.version)
                )
              ) : (
                <ReviewFeedCard
                  key={item.review.id}
                  workflowId={workflowId}
                  review={item.review}
                  initiallyExpanded={item.review.id === initialReviewId}
                  busy={busy}
                  place={place}
                  onApproval={handleApproval}
                  onMergeRequest={handleMergeRequest}
                  updateOffer={updateOffer?.reviewId === item.review.id ? updateOffer : null}
                  onUpdate={(offer) => void handleUpdateFrom(offer)}
                  onCloseReview={handleCloseRequest}
                  testEpoch={testEpoch}
                  onTestStart={startPress}
                  onTestMoved={(e) => sayRefused("Couldn't test this branch", e, item.review.id)}
                  onTested={bumpTestEpoch}
                  refreshKey={refreshKey}
                  told={told[item.review.id] ?? 0}
                />
              ),
            )}
          </div>
        )}
      </div>

      {resolver && (
        <ConflictResolver
          conflicts={resolver.conflicts}
          stepsLeftAlone={resolver.stepsLeftAlone}
          sourceBranch={resolver.source}
          targetBranch={resolver.target}
          onResolve={resolver.onResolve}
          onMerged={handleResolverMerged}
          onCancel={() => setResolver(null)}
        />
      )}

      {pendingPromote && (
        <PromoteDialog
          workflowId={workflowId}
          environment={pendingPromote.environment}
          targetVersion={pendingPromote.version.version_number}
          targetVersionId={pendingPromote.version.id}
          currentVersion={promotedNow?.version_number ?? null}
          currentVersionId={promotedNow?.version_id ?? null}
          targetBranch={isMain ? undefined : branch}
          off={off}
          onClose={() => setPendingPromote(null)}
          onPromoted={() => {
            setPendingPromote(null);
            onChanged();
          }}
          onNotFound={() => {
            setPendingPromote(null);
            void loadEnvironments();
            onChanged();
          }}
          byName={orgless}
          returnFocusTo={() => promoteMenus.current.get(pendingPromote.version.id)}
        />
      )}
    </div>
  );
}
