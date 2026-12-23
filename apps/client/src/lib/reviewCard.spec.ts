import { describe, expect, it } from "vitest";

import type { ReviewDetail, ReviewTestSummary } from "@/api/client";

import { EMPTY_CARD, movedBranches, reviewCard } from "./reviewCard";

const answer = (over: Partial<ReviewDetail> = {}) =>
  ({
    status: "open",
    source_branch: "lane",
    target_branch: "main",
    source_head_version_id: "A",
    target_head_version_id: "M",
    comments: [],
    last_test: null,
    ...over,
  }) as ReviewDetail;
const test = (source: string, at: string) => ({ source_version_id: source, tested_at: at }) as ReviewTestSummary;
const answered = (detail: ReviewDetail, told = 0) => ({ type: "answered", detail, told }) as const;

describe("reviewCard", () => {
  const read = reviewCard(EMPTY_CARD, answered(answer()));

  it("keeps the versions read beside a newer answer's comments and status", () => {
    const comments = [{ id: "c1" }] as ReviewDetail["comments"];
    const card = reviewCard(read, answered(answer({ source_head_version_id: "B", status: "approved", comments })));
    expect(card.shown).toEqual({ source: "A", target: "M" });
    expect(card.detail).toMatchObject({ status: "approved", comments });
    expect(movedBranches(card)).toEqual(["lane"]);
  });

  it("holds back a test of versions not on the card until they are asked for", () => {
    const theirs = test("B", "2026-12-23T10:00:00Z");
    const card = reviewCard(read, answered(answer({ source_head_version_id: "B", last_test: theirs })));
    expect(card.test).toBeNull();
    expect(reviewCard(card, { type: "show" })).toMatchObject({ test: theirs, shown: { source: "B", target: "M" } });
  });

  it("takes newer versions once it was told why, and only for that answer", () => {
    const told = reviewCard(read, answered(answer({ source_head_version_id: "B" }), 1));
    expect(told.shown?.source).toBe("B");
    expect(reviewCard(told, answered(answer({ source_head_version_id: "C" }), 1)).shown?.source).toBe("B");
  });

  it("still takes them when the answer it was told to wait for fails first", () => {
    const failed = reviewCard(read, { type: "failed" });
    expect(reviewCard(failed, answered(answer({ source_head_version_id: "B" }), 1))).toMatchObject({ failed: false, shown: { source: "B" } });
  });

  it.each(["merged", "closed"])("follows a review that is %s, since nothing is decided on it any more", (status) => {
    const card = reviewCard(read, answered(answer({ status, target_head_version_id: "M2" })));
    expect(movedBranches(card)).toEqual([]);
    expect(card.shown).toEqual({ source: "A", target: "M2" });
  });

  it("has nothing to say once a branch holds the version on the card again", () => {
    const moved = reviewCard(read, answered(answer({ source_head_version_id: "B" })));
    expect(movedBranches(reviewCard(moved, answered(answer())))).toEqual([]);
  });

  it("keeps a test newer than the answer's", () => {
    const own = reviewCard(read, { type: "tested", test: test("A", "2026-12-23T10:00:00Z") });
    expect(reviewCard(own, answered(answer({ last_test: test("A", "2026-12-23T09:00:00Z") }))).test).toBe(own.test);
    const later = test("A", "2026-12-23T11:00:00Z");
    expect(reviewCard(own, answered(answer({ last_test: later }))).test).toBe(later);
  });
});
