import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import * as templatesApi from "@/api/templates";
import type { TemplateDetail } from "@/api/templates";
import TemplateDetailPage from "@/components/TemplateDetailPage";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import { useOrgs } from "@/store/useOrgs";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useParams: () => ({ slug: "digest" }),
  useRouter: () => ({ push }),
}));
vi.mock("@/components/FlowCanvas", () => ({ default: () => <div data-testid="canvas" /> }));
vi.mock("@/api/templates", async (importOriginal) => ({
  ...(await importOriginal<typeof templatesApi>()),
  getTemplate: vi.fn(),
}));

const getTemplate = vi.mocked(templatesApi.getTemplate);

const detail = (over: Partial<TemplateDetail> = {}): TemplateDetail => ({
  slug: "digest",
  title: "Daily digest",
  outcome: "Posts a summary every weekday.",
  categories: ["productivity"],
  shows: "A prompt change reviewed like code.",
  revision: 2,
  verified_at: "2026-11-29",
  trigger: { type: "orchestr:schedule", kind: "schedule" },
  apps: [
    { app: "slack", account: "either", node_ids: ["post"] },
    { app: "claude", account: "either", node_ids: ["summarize"] },
  ],
  ai_providers: ["claude"],
  needs_public_url: false,
  needs_one_click: false,
  needs_webhook_secret: false,
  available: true,
  blocked_by: [],
  node_types: ["orchestr:schedule", "claude.generate_text", "slack.send_channel_message"],
  line: null,
  first_run: null,
  workflow: { nodes: [{ id: "post", name: "Post to Slack", node_type: "slack.send_channel_message" }] },
  setup: [{ node_id: "post", field: "channel", note: "The channel to post in.", blocks_save: true }],
  how_to_change: ["Edit the prompt."],
  checks: [{ check: "ran", observed: "posted" }],
  verified_commit: "abc1234",
  ...over,
});

beforeEach(() => {
  getTemplate.mockReset();
  push.mockReset();
  useOrgs.setState({ orgs: [], loaded: false, activeOrgId: null });
});

describe("TemplateDetailPage", () => {
  it("shows the template, its flow, what it connects and what to fill in", async () => {
    getTemplate.mockResolvedValue(detail());
    render(<TemplateDetailPage />);

    const heading = await screen.findByRole("heading", { name: "Daily digest" });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByTestId("two-finger-canvas")).toContainElement(screen.getByTestId("canvas"));
    expect(screen.getByText("Claude")).toBeInTheDocument();
    expect(screen.getByText("Slack")).toBeInTheDocument();
    expect(screen.getByText("Post to Slack")).toBeInTheDocument();
    expect(screen.getByText(/The channel to post in/)).toBeInTheDocument();
    expect(screen.getByText(/revision 2/)).toBeInTheDocument();
  });

  it.each([
    ["owner", "When you publish it, you pick the accounts it runs with."],
    ["member", "An owner or admin publishes it, and picks the accounts it runs with."],
  ] as const)("says to an %s who picks the accounts it runs with, and when", async (role, words) => {
    useOrgs.setState({ orgs: [{ id: "o1", name: "Acme", is_personal: false, role }], loaded: true, activeOrgId: "o1" });
    getTemplate.mockResolvedValue(detail());
    render(<TemplateDetailPage />);
    expect(await screen.findByText(`Test runs use your own accounts. ${words}`)).toBeInTheDocument();
  });

  it.each([
    ["2026-11-29", 1],
    [null, 0],
  ])("claims a real run only where there was one (%s)", async (verified_at, times) => {
    getTemplate.mockResolvedValue(detail({ verified_at }));
    render(<TemplateDetailPage />);
    await screen.findByText("Edit the prompt.");
    expect(screen.queryAllByText(/Run for real/)).toHaveLength(times);
  });

  it("separates what must be filled in before it saves from what may be changed", async () => {
    getTemplate.mockResolvedValue(
      detail({
        setup: [
          { node_id: "post", field: "channel", note: "The channel to post in.", blocks_save: true },
          { node_id: "post", field: "text", note: "The message, if you want another.", blocks_save: false },
        ],
      }),
    );
    render(<TemplateDetailPage />);

    const required = await screen.findByRole("heading", { name: "What you'll fill in" });
    const optional = screen.getByRole("heading", { name: "What you may want to change" });
    expect(required.parentElement).toHaveTextContent("The channel to post in.");
    expect(required.parentElement).not.toHaveTextContent("The message, if you want another.");
    expect(optional.parentElement).toHaveTextContent("The message, if you want another.");
  });

  it("Use template opens the editor with the template", async () => {
    getTemplate.mockResolvedValue(detail());
    render(<TemplateDetailPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Use template" }));
    expect(push).toHaveBeenCalledWith("/workflows/compose?template=digest");
  });

  it("says why an instance can't run it, and won't start it", async () => {
    getTemplate.mockResolvedValue(
      detail({ available: false, blocked_by: ["needs_public_url"], needs_public_url: true }),
    );
    render(<TemplateDetailPage />);

    expect(await screen.findByText("This instance can't run it yet.")).toBeInTheDocument();
    expect(screen.getByText(templatesApi.BLOCKER_COPY.needs_public_url)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use template" })).toBeDisabled();
  });

  it("says when the release has no such template", async () => {
    getTemplate.mockRejectedValue(new ApiError("Template 'digest' not found", 404));
    render(<TemplateDetailPage />);

    expect(await screen.findByRole("heading", { name: "Template not found" })).toBeInTheDocument();
  });

  it("holds its Retry, reading Retrying…, while it loads again, says so afresh when that fails, and hands focus to the template once it loads", async () => {
    const again = Promise.withResolvers<TemplateDetail>();
    const last = Promise.withResolvers<TemplateDetail>();
    getTemplate
      .mockRejectedValueOnce(new Error("Couldn't reach the server"))
      .mockReturnValueOnce(again.promise)
      .mockReturnValueOnce(last.promise);
    const user = userEvent.setup();
    render(<TemplateDetailPage />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(getTemplate).toHaveBeenCalledTimes(2);
    await act(async () => again.reject(new Error("Couldn't reach the server")));
    expect(added).toEqual(["Couldn't reach the server"]);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await act(async () => last.resolve(detail()));
    expect(screen.getByRole("heading", { name: "Daily digest" })).toHaveFocus();
  });

  it("hands focus to its not-found heading when a Retry finds the release has no such template", async () => {
    getTemplate.mockRejectedValueOnce(new Error("Couldn't reach the server")).mockRejectedValueOnce(new ApiError("Template 'digest' not found", 404));
    const user = userEvent.setup();
    render(<TemplateDetailPage />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());

    await user.keyboard("{Enter}");
    expect(await screen.findByRole("heading", { name: "Template not found" })).toHaveFocus();
  });

  it("says a failed load failed and retries it", async () => {
    getTemplate.mockRejectedValueOnce(new Error("Couldn't reach the server")).mockResolvedValue(detail());
    render(<TemplateDetailPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach the server");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "Daily digest" })).toBeInTheDocument();
  });

  it.each([
    ["answers", (early: PromiseWithResolvers<TemplateDetail>) => early.resolve(detail({ title: "Stale digest" }))],
    ["fails", (early: PromiseWithResolvers<TemplateDetail>) => early.reject(new Error("Couldn't reach the server"))],
  ])("keeps the template its latest ask loaded when an earlier ask, as development mounts it twice, %s after it", async (_case, settleEarly) => {
    const early = Promise.withResolvers<TemplateDetail>();
    const latest = Promise.withResolvers<TemplateDetail>();
    getTemplate.mockReturnValueOnce(early.promise).mockReturnValueOnce(latest.promise);
    render(
      <StrictMode>
        <TemplateDetailPage />
      </StrictMode>,
    );
    expect(getTemplate).toHaveBeenCalledTimes(2);

    await act(async () => latest.resolve(detail()));
    await act(async () => settleEarly(early));

    expect(screen.getByRole("heading", { name: "Daily digest" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
