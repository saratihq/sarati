import type { NamedVersion } from '../workflows/branch.service';
import type { ReviewTestSummary, TestVerdict } from './review-test.types';

/** A finished test as it is answered, its versions named as they stand now; one that is gone has no name. */
export interface NamedReviewTest extends ReviewTestSummary {
  source_version: NamedVersion | null;
  target_version: NamedVersion | null;
  /** The steps that changed, came or went, by id, as the tested versions name them; `name_shared` where another step has the name too. */
  steps: Record<string, { name: string; name_shared: boolean }>;
}

/** Why a protected merge is refused right now; the review fields are null once that review's branch is gone. */
export interface MergeBlockedByTest {
  review_id: string | null;
  title: string | null;
  source_branch: string | null;
  target_branch: string | null;
  error: string | null;
  tested_at: string;
}

/** A review's test as a key or agent of a team workspace is told it: which steps' output changed, and nothing the steps returned. */
export interface TeamToldTest extends Pick<
  NamedReviewTest,
  | 'tested_at'
  | 'environment_id'
  | 'source_version_id'
  | 'target_version_id'
  | 'source_version'
  | 'target_version'
  | 'steps'
> {
  verdict: TestVerdict;
  base: Pick<NamedReviewTest['base'], 'status'>;
  head: Pick<NamedReviewTest['head'], 'status'>;
  /** Steps by id; `changed` is null on a test kept before every changed step was named. */
  regression: { changed: string[] | null; added: string[]; removed: string[] };
  note: string;
}

const VERDICT_ONLY =
  "In a team workspace an assistant is told a test's verdict and which steps' output changed, not what the steps returned or why one failed.";

/** The test without the data its two runs read: no value, no field path and no error text, whatever the key may do. */
export function testToldToTeam(test: NamedReviewTest): TeamToldTest {
  const { added, removed } = test.regression;
  return {
    verdict: test.verdict,
    tested_at: test.tested_at,
    environment_id: test.environment_id,
    source_version_id: test.source_version_id,
    target_version_id: test.target_version_id,
    source_version: test.source_version,
    target_version: test.target_version,
    base: { status: test.base.status },
    head: { status: test.head.status },
    regression: { changed: test.changed_steps ?? null, added, removed },
    steps: test.steps,
    note: VERDICT_ONLY,
  };
}

/** The test in the way of a merge, without what its failing step said. */
export function blockToldToTeam(block: MergeBlockedByTest): Omit<MergeBlockedByTest, 'error'> {
  const { review_id, title, source_branch, target_branch, tested_at } = block;
  return { review_id, title, source_branch, target_branch, tested_at };
}
