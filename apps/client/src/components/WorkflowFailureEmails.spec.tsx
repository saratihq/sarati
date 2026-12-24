import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowFailureEmails from "@/components/WorkflowFailureEmails";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getWorkflowFailureEmails: vi.fn(),
  setWorkflowFailureEmails: vi.fn(),
}));
let search = "";
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(search) }));
const get = vi.mocked(api.getWorkflowFailureEmails);
const set = vi.mocked(api.setWorkflowFailureEmails);

const OWNER_LINE = "You're an owner, and the person who made this workflow can't be emailed.";
const theSwitch = () => screen.findByRole("switch", { name: "Email me when it fails" });
const kept = (over: Partial<api.WorkflowFailureEmailSetting> = {}): api.WorkflowFailureEmailSetting => ({
  on: true,
  sent_as: "maker",
  all_off: false,
  ...over,
});

describe("a workflow's failure emails", () => {
  beforeEach(() => {
    search = "";
    get.mockReset().mockResolvedValue(kept());
    set.mockReset().mockImplementation((_id, on) => Promise.resolve(kept({ on })));
  });

  it("the maker turns them off for this workflow", async () => {
    render(<WorkflowFailureEmails workflowId="w1" />);
    expect(await theSwitch()).toBeChecked();
    expect(screen.queryByText(OWNER_LINE)).toBeNull();
    await userEvent.click(await theSwitch());
    expect(set).toHaveBeenCalledExactlyOnceWith("w1", false);
    expect(await theSwitch()).not.toBeChecked();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("nobody the emails don't go to is shown a switch", async () => {
    get.mockResolvedValue(kept({ sent_as: null }));
    const { container } = render(<WorkflowFailureEmails workflowId="w1" />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    await get.mock.results[0]!.value;
    expect(container).toBeEmptyDOMElement();
  });

  it("an owner standing in for the maker is told why they have one", async () => {
    get.mockResolvedValue(kept({ sent_as: "owner" }));
    render(<WorkflowFailureEmails workflowId="w1" />);
    await theSwitch();
    expect(screen.getByText(OWNER_LINE)).toBeInTheDocument();
  });

  it("where they are off for every workflow it leads to Preferences, as this switch couldn't turn them on", async () => {
    get.mockResolvedValue(kept({ all_off: true }));
    render(<WorkflowFailureEmails workflowId="w1" />);
    expect(await screen.findByRole("link", { name: "Preferences" })).toHaveAttribute("href", "/settings/preferences#email");
    expect(screen.getByText(/^Emails about failed workflows are off in/)).toHaveTextContent(
      "Emails about failed workflows are off in Preferences.",
    );
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("opened from an email's link it takes focus, and otherwise doesn't", async () => {
    const { unmount } = render(<WorkflowFailureEmails workflowId="w1" />);
    expect(await theSwitch()).not.toHaveFocus();
    unmount();
    search = "focus=failure-emails";
    render(<WorkflowFailureEmails workflowId="w1" />);
    expect(await theSwitch()).toHaveFocus();
  });

  it("a save that fails puts it back and says why; a load that fails says so and loads again on Retry", async () => {
    set.mockRejectedValue(new Error("Can't reach the service."));
    get.mockRejectedValueOnce(new Error("Can't reach the service."));
    render(<WorkflowFailureEmails workflowId="w1" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your email setting. Can't reach the service.");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await userEvent.click(await theSwitch());
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save that. Can't reach the service.");
    expect(await theSwitch()).toBeChecked();
  });
});
