import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as templatesApi from "@/api/templates";
import type { TemplateSummary } from "@/api/templates";
import TemplatesSection from "@/components/TemplatesSection";
import { alertsAdded } from "@/lib/alertsAdded.testing";

vi.mock("@/api/templates", async (importOriginal) => ({
  ...(await importOriginal<typeof templatesApi>()),
  listTemplates: vi.fn(),
}));

const listTemplates = vi.mocked(templatesApi.listTemplates);

const template = (slug: string, over: Partial<TemplateSummary> = {}): TemplateSummary => ({
  slug,
  title: `Title ${slug}`,
  outcome: `Outcome ${slug}`,
  categories: ["productivity"],
  shows: "Something",
  revision: 1,
  verified_at: "2026-11-29",
  trigger: { type: "orchestr:schedule", kind: "schedule" },
  apps: [],
  ai_providers: [],
  needs_public_url: false,
  needs_one_click: false,
  needs_webhook_secret: false,
  available: true,
  blocked_by: [],
  node_types: ["orchestr:schedule"],
  ...over,
});

beforeEach(() => {
  listTemplates.mockReset();
});

describe("TemplatesSection", () => {
  it("lists templates linking to their pages, with what each needs", async () => {
    listTemplates.mockResolvedValue({
      templates: [
        template("digest", {
          apps: [
            { app: "claude", account: "either", node_ids: ["s"] },
            { app: "slack", account: "either", node_ids: ["p"] },
          ],
          ai_providers: ["claude"],
        }),
      ],
    });
    render(<TemplatesSection />);

    const card = await screen.findByRole("link", { name: /Title digest/ });
    expect(card).toHaveAttribute("href", "/templates/digest");
    expect(within(card).getByText("AI key")).toBeInTheDocument();
    expect(within(card).getByText("Slack")).toBeInTheDocument();
  });

  it("flags a template this instance can't run and lists it last, never hiding it", async () => {
    listTemplates.mockResolvedValue({
      templates: [
        template("relay", { available: false, blocked_by: ["needs_public_url"], needs_public_url: true }),
        template("digest"),
      ],
    });
    render(<TemplatesSection />);

    const cards = await screen.findAllByRole("link");
    expect(cards.map((c) => c.getAttribute("href"))).toEqual(["/templates/digest", "/templates/relay"]);
    expect(within(cards[1]!).getByText("Can't run on this instance yet")).toBeInTheDocument();
  });

  it("says a failed load failed and retries it", async () => {
    listTemplates.mockRejectedValueOnce(new Error("Couldn't reach the server")).mockResolvedValue({
      templates: [template("digest")],
    });
    render(<TemplatesSection />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach the server");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: /Title digest/ })).toBeInTheDocument();
  });

  it("holds its Retry, reading Retrying…, while they load again, says so afresh when that fails, and hands focus to the templates once they load", async () => {
    const again = Promise.withResolvers<{ templates: TemplateSummary[] }>();
    const last = Promise.withResolvers<{ templates: TemplateSummary[] }>();
    listTemplates
      .mockRejectedValueOnce(new Error("Couldn't reach the server"))
      .mockReturnValueOnce(again.promise)
      .mockReturnValueOnce(last.promise);
    const user = userEvent.setup();
    render(<TemplatesSection />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(listTemplates).toHaveBeenCalledTimes(2);
    await act(async () => again.reject(new Error("Couldn't reach the server")));
    expect(added).toEqual(["Couldn't reach the server"]);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await act(async () => last.resolve({ templates: [template("digest")] }));
    const card = screen.getByRole("link", { name: /Title digest/ });
    expect(document.activeElement).toContainElement(card);
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    await user.tab();
    expect(card).toHaveFocus();
  });

  it("shows nothing when the release ships no templates", async () => {
    listTemplates.mockResolvedValue({ templates: [] });
    const { container } = render(<TemplatesSection />);
    await vi.waitFor(() => expect(listTemplates).toHaveBeenCalled());
    await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("shows six, then all on request, and filters by category", async () => {
    const many = Array.from({ length: 8 }, (_, i) => template(`t${i}`, { categories: i < 2 ? ["sales"] : ["productivity"] }));
    listTemplates.mockResolvedValue({ templates: many });
    render(<TemplatesSection />);

    expect(await screen.findAllByRole("link")).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "Show all 8 templates" }));
    expect(screen.getAllByRole("link")).toHaveLength(8);
    fireEvent.click(screen.getByRole("button", { name: "Sales" }));
    expect(screen.getAllByRole("link")).toHaveLength(2);
  });
});
