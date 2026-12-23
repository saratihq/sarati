import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import * as api from "@/api/client";
import ExampleStrip from "@/components/ExampleStrip";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listReviews: vi.fn(),
  getReview: vi.fn(),
  getWorkflow: vi.fn(),
}));

const review = (id: string, status: string): api.ReviewSummary => ({
  id,
  title: "Add Swiss francs",
  status,
  source_branch: "add-swiss-francs",
  target_branch: "main",
  comment_count: 0,
  approval_count: 0,
});
const answers = (reviews: api.ReviewSummary[] | Error, live: number | null = 1, latest = 1) => {
  vi.mocked(api.getReview).mockResolvedValue({ last_test: null } as api.ReviewDetail);
  if (reviews instanceof Error) vi.mocked(api.listReviews).mockRejectedValue(reviews);
  else vi.mocked(api.listReviews).mockResolvedValue({ workflow_id: "wf", reviews });
  vi.mocked(api.getWorkflow).mockResolvedValue({
    live_version: live,
    latest_version: latest,
  } as Awaited<ReturnType<typeof api.getWorkflow>>);
};
const strip = () => screen.queryByRole("region", { name: "Example" });
const says = (text: string) => waitFor(() => expect(strip()?.querySelector("p")?.textContent).toBe(text));

it.each(["open", "approved", "changes_requested"])("points at the change while its review is %s", async (status) => {
  const onReview = vi.fn();
  answers([review("old", "closed"), review("r1", status)]);
  render(<ExampleStrip workflowId="wf" onReview={onReview} />);

  await says("This is an example. Run it, then review the change.");
  await userEvent.click(screen.getByRole("button", { name: "Review the change" }));
  expect(onReview.mock.calls).toEqual([["r1"]]);
});

it("on the review's own page says how to finish it, then what Production still runs, with nothing to press", async () => {
  answers([review("r1", "open")]);
  const { rerender } = render(<ExampleStrip workflowId="wf" refreshKey={0} />);
  await says("Check the change, approve it, then merge.");
  expect(screen.queryByRole("button")).toBeNull();

  answers([review("r1", "merged")], 1, 2);
  rerender(<ExampleStrip workflowId="wf" refreshKey={1} />);
  await says("Production still runs version 1 until you publish.");
  expect(screen.queryByRole("button")).toBeNull();

  answers([review("r1", "merged")], 2, 2);
  rerender(<ExampleStrip workflowId="wf" refreshKey={2} />);
  await waitFor(() => expect(strip()).toBeNull());
});

it.each([
  ["red", true, "The test failed. Fix the change, then test it again."],
  ["red", false, "Check the change, approve it, then merge."],
  ["green", true, "Check the change, approve it, then merge."],
] as const)("after a %s test, of these versions: %s, says %s", async (verdict, last_test_current, line) => {
  answers([review("r1", "open")]);
  vi.mocked(api.getReview).mockResolvedValue({ last_test: { verdict }, last_test_current } as api.ReviewDetail);
  render(<ExampleStrip workflowId="wf" />);

  await says(line);
});

it("still says how to finish the review when its test can't be asked for", async () => {
  answers([review("r1", "open")]);
  vi.mocked(api.getReview).mockRejectedValue(new Error("offline"));
  render(<ExampleStrip workflowId="wf" />);

  await says("Check the change, approve it, then merge.");
});

it("names the version that is really live", async () => {
  answers([review("r1", "merged")], 3, 4);
  render(<ExampleStrip workflowId="wf" onReview={vi.fn()} />);

  await says("Production still runs version 3 until you publish.");
});

it.each<[string, api.ReviewSummary[] | Error, number | null, number]>([
  ["the merge is published", [review("r1", "merged")], 2, 2],
  ["nothing runs in Production", [review("r1", "merged")], null, 2],
  ["the review was closed", [review("r1", "closed")], 1, 2],
  ["there is no review", [], 1, 2],
  ["the reviews can't be read", new Error("offline"), 1, 2],
])("is not there when %s", async (_, reviews, live, latest) => {
  answers(reviews, live, latest);
  render(<ExampleStrip workflowId="wf" />);
  await waitFor(() => expect(api.getWorkflow).toHaveBeenCalledWith("wf"));
  await new Promise((settled) => setTimeout(settled));

  expect(strip()).toBeNull();
});
