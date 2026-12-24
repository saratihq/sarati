"use client";

import { useEffect, useState } from "react";
import { getReview, getWorkflow, listReviews } from "@/api/client";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const ENDED = new Set(["merged", "closed"]);

/** What the example still has to show: a review to finish, or the version Production runs behind the merge. */
interface Left {
  reviewId?: string;
  /** The last test of just these versions failed. */
  testFailed?: boolean;
  behind?: number;
}

async function whatIsLeft(workflowId: string): Promise<Left> {
  const [{ reviews }, { live_version: live, latest_version: latest }] = await Promise.all([
    listReviews(workflowId),
    getWorkflow(workflowId),
  ]);
  const waiting = reviews.find((r) => !ENDED.has(r.status));
  if (waiting) {
    const detail = await getReview(workflowId, waiting.id).catch(() => null);
    return { reviewId: waiting.id, testFailed: detail?.last_test_current === true && detail.last_test?.verdict === "red" };
  }
  const merged = reviews.some((r) => r.status === "merged");
  return merged && live != null && latest != null && latest > live ? { behind: live } : {};
}

/** On the example only: the next thing to do, then what Production still runs. `onReview` is for a page the review isn't on. */
export default function ExampleStrip({
  workflowId,
  refreshKey = 0,
  onReview,
  className,
}: {
  workflowId: string;
  refreshKey?: number;
  onReview?: (reviewId: string) => void;
  className?: string;
}) {
  const [{ reviewId, testFailed, behind }, setLeft] = useState<Left>({});
  useEffect(() => {
    let current = true;
    whatIsLeft(workflowId)
      .then((left) => {
        if (current) setLeft(left);
      })
      .catch(() => undefined); // nothing to say without an answer; the overview reports the failure
    return () => {
      current = false;
    };
  }, [workflowId, refreshKey]);

  if (!reviewId && behind === undefined) return null;
  const next = onReview
    ? "This is an example. Run it, then review the change."
    : testFailed
      ? "The test failed. Fix the change, then test it again."
      : "Check the change, approve it, then merge.";

  return (
    <section
      aria-label="Example"
      className={cn("shrink-0 min-h-11 py-1.5 flex flex-wrap items-center gap-x-4 gap-y-1.5", className)}
      style={{ background: "var(--orchestr-surface-card)", borderColor: "var(--orchestr-line)" }}
    >
      <p className="text-[12.5px] m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
        {reviewId ? next : `Production still runs version ${behind} until you publish.`}
      </p>
      {reviewId && onReview && (
        <Button variant="secondary" size="sm" onClick={() => onReview(reviewId)}>
          Review the change
        </Button>
      )}
    </section>
  );
}
