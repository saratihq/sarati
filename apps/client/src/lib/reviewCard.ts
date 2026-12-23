import type { ReviewComment, ReviewDetail, ReviewTestSummary, ShownVersions } from "@/api/client";

/** What an open review card holds. */
export interface ReviewCard {
  /** The newest answer: what was said, what was decided, and whether the merge gate is open. */
  detail: ReviewDetail | null;
  /** The versions whose changes are on the card, and which Approve, Merge and Test name. */
  shown: ShownVersions | null;
  test: ReviewTestSummary | null;
  failed: boolean;
  /** How often the card was told to take newer versions, when it last took any. */
  told: number;
}

type CardEvent =
  | { type: "answered"; detail: ReviewDetail; told: number }
  | { type: "failed" }
  | { type: "show" }
  | { type: "tested"; test: ReviewTestSummary }
  | { type: "commented"; comment: ReviewComment };

export const EMPTY_CARD: ReviewCard = { detail: null, shown: null, test: null, failed: false, told: 0 };

export const isOpenReview = (status: string): boolean => status !== "merged" && status !== "closed";

const headsOf = (detail: ReviewDetail): ShownVersions => ({
  source: detail.source_head_version_id,
  target: detail.target_head_version_id,
});

/** The branches of an open review that have changed since the versions on its card. */
export function movedBranches({ detail, shown }: Pick<ReviewCard, "detail" | "shown">): string[] {
  if (!detail || !shown || !isOpenReview(detail.status)) return [];
  const heads = headsOf(detail);
  return [
    ...(heads.source === shown.source ? [] : [detail.source_branch]),
    ...(heads.target === shown.target ? [] : [detail.target_branch]),
  ];
}

// The newer test wins: an answer asked for before a test must not take the test's own result away.
function newerTest(held: ReviewTestSummary | null, incoming: ReviewTestSummary | null): ReviewTestSummary | null {
  if (!held || !incoming) return held ?? incoming;
  return new Date(incoming.tested_at) >= new Date(held.tested_at) ? incoming : held;
}

const takeVersions = (card: ReviewCard, detail: ReviewDetail): ReviewCard => ({
  ...card,
  shown: headsOf(detail),
  test: newerTest(card.test, detail.last_test ?? null),
});

/** The card after `event`: newer versions never take the place of the ones on it until the person asks for them or was told why. */
export function reviewCard(card: ReviewCard, event: CardEvent): ReviewCard {
  switch (event.type) {
    case "answered": {
      const { detail, told } = event;
      const next = { ...card, detail, failed: false, told };
      return told === card.told && movedBranches(next).length > 0 ? next : takeVersions(next, detail);
    }
    case "failed":
      return { ...card, failed: true };
    case "show":
      return card.detail ? takeVersions(card, card.detail) : card;
    case "tested":
      return { ...card, test: event.test };
    case "commented":
      return card.detail ? { ...card, detail: { ...card.detail, comments: [...card.detail.comments, event.comment] } } : card;
  }
}
