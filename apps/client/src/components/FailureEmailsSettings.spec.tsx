import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import FailureEmailsSettings from "@/components/FailureEmailsSettings";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getFailureEmails: vi.fn(),
  setFailureEmails: vi.fn(),
}));
const get = vi.mocked(api.getFailureEmails);
const set = vi.mocked(api.setFailureEmails);

const theSwitch = () => screen.findByRole("switch", { name: "When a workflow fails" });

describe("Preferences → Email", () => {
  beforeEach(() => {
    get.mockReset().mockResolvedValue({ on: true, unavailable: null });
    set.mockReset().mockImplementation((on) => Promise.resolve({ on, unavailable: null }));
  });

  it("shows the switch as it is kept, says what it covers, and saves a press", async () => {
    render(<FailureEmailsSettings />);
    expect(await theSwitch()).toBeChecked();
    expect(screen.getByText("When a run its trigger started fails, or the trigger stops working. At most one a day for each workflow and environment.")).toBeInTheDocument();
    await userEvent.click(await theSwitch());
    expect(set).toHaveBeenCalledExactlyOnceWith(false);
    expect(await theSwitch()).not.toBeChecked();
  });

  it("shows a press at once and takes no other until it is saved; one that isn't goes back, with why, and focus stays", async () => {
    let fail: (e: Error) => void = () => undefined;
    set.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    render(<FailureEmailsSettings />);
    await userEvent.click(await theSwitch());
    expect(await theSwitch()).not.toBeChecked();
    await userEvent.click(await theSwitch());
    expect(set).toHaveBeenCalledTimes(1);
    fail(new Error("The service is restarting."));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save that. The service is restarting.");
    expect(await theSwitch()).toBeChecked();
    expect(await theSwitch()).toHaveFocus();
  });

  it.each([
    ["no_mail", "This Sarati isn't set up to send email."],
    ["turned_off", "This Sarati doesn't send these emails."],
  ] as const)("shows no switch where the instance sends none (%s), and says so", async (unavailable, line) => {
    get.mockResolvedValue({ on: true, unavailable });
    render(<FailureEmailsSettings />);
    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("says so where a mail server refused this person's address, and keeps the switch", async () => {
    get.mockResolvedValue({ on: true, unavailable: null, address_refused: true });
    render(<FailureEmailsSettings />);
    expect(
      await screen.findByText("Your mail server refused our last email to you. Check your address under Profile, or ask whoever runs Sarati."),
    ).toBeInTheDocument();
    expect(await theSwitch()).toBeChecked();
  });

  it("a load that fails says so and loads again on Retry", async () => {
    get.mockRejectedValueOnce(new Error("Can't reach the service."));
    render(<FailureEmailsSettings />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the service.");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await theSwitch()).toBeChecked();
  });
});
