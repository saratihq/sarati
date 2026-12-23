import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as session from "@/api/session";
import { CodeInput } from "@/components/EmailedCode";
import { SecondFactorStep } from "@/components/SecondFactorStep";
import { keepSecondFactorStep, keptSecondFactorStep, type KeptStep } from "@/lib/secondFactor";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  completeSecondFactor: vi.fn(),
}));

vi.mock("@/api/session", async (importOriginal) => ({
  ...(await importOriginal<typeof session>()),
  resumeSession: vi.fn(),
}));

const complete = vi.mocked(api.completeSecondFactor);
const resume = vi.mocked(session.resumeSession);

const GRANT = { token: "t", expires_at: "", session_expires_at: "" } as unknown as api.LocalSessionGrant;
const ANSWER: api.SecondFactorRequired = {
  second_factor_required: true,
  second_factor_token: "sf-1.a-secret",
  expires_in: 300,
  expires_at: "",
};

let user: ReturnType<typeof userEvent.setup>;

const refusal = (code: string, status: number, details: Record<string, unknown> = {}) =>
  new api.ApiError(code, status, code, { code, ...details });

function show(props: { restored?: boolean; backHref?: string; door?: KeptStep["door"] } = {}) {
  const step = keepSecondFactorStep(ANSWER, props.door ?? "password");
  const onSignedIn = vi.fn();
  const onBack = vi.fn();
  render(
    <SecondFactorStep step={step} restored={props.restored} onSignedIn={onSignedIn} onBack={onBack} backHref={props.backHref} />,
  );
  return { onSignedIn, onBack };
}

const codeBox = () => screen.getByLabelText("Authenticator code");
const backupBox = () => screen.getByLabelText("Backup code");

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  window.sessionStorage.clear();
  resume.mockResolvedValue("none");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SecondFactorStep: an authenticator code", () => {
  it("asks for the app's code with focus on the step, one primary, a one-time-code field and the step's life", () => {
    show();
    expect(screen.getByRole("heading", { name: "Two-step verification" })).toHaveFocus();
    expect(screen.getByText("Enter the 6-digit code from your authenticator app.")).toBeInTheDocument();
    expect(codeBox()).toHaveAttribute("autocomplete", "one-time-code");
    expect(codeBox()).toHaveAttribute("inputmode", "numeric");
    expect(screen.getByText("This sign-in expires in 5 minutes.")).toBeInTheDocument();
    expect(document.querySelectorAll('[data-slot="button"][data-variant="ai"]')).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("signs in on its own as a pasted code's last digit lands, spaces and all", async () => {
    complete.mockResolvedValue(GRANT);
    const { onSignedIn } = show();
    await user.click(codeBox());
    await user.paste("123 456");

    expect(complete).toHaveBeenCalledWith("sf-1.a-secret", { totp: "123456" });
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(GRANT));
  });

  it("says a wrong code is wrong and how many tries are left, clears it, links the error to the box and keeps focus there", async () => {
    complete.mockRejectedValue(refusal("code_invalid", 400, { attempts_left: 3 }));
    show();
    await user.click(codeBox());
    await user.keyboard("111111");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("That code isn't right3 tries left.");
    expect(codeBox()).toHaveValue("");
    expect(codeBox()).toHaveFocus();
    expect(codeBox()).toHaveAttribute("aria-invalid", "true");
    expect(codeBox().getAttribute("aria-describedby")).toContain(alert.id);
  });

  it("keeps the code typed when the instance can't be reached, to try again", async () => {
    complete.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    show();
    await user.click(codeBox());
    await user.keyboard("222222");

    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach your instance");
    expect(codeBox()).toHaveValue("222222");
    complete.mockResolvedValueOnce(GRANT);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(complete).toHaveBeenLastCalledWith("sf-1.a-secret", { totp: "222222" });
  });

  it.each([
    ["the last counted try", refusal("code_invalid", 400, { attempts_left: 0 }), "That code isn't right", "That was the last try for this sign-in.", "Sign in again"],
    ["a pause", refusal("two_step_paused", 429, { retry_after_s: 3600 }), "Too many wrong codes", "resetting your password won't end that. Try again in 60 minutes.", "Back to sign in"],
    ["a lapsed step", refusal("second_factor_expired", 400), "This sign-in has expired", "Sign in again", "Sign in again"],
    ["a deleted account", refusal("account_deleted", 401), "This account was deleted", "Sign in with another account.", "Back to sign in"],
  ])("ends the step after %s, forgetting it, with the way back to sign in", async (_, err, title, body, back) => {
    complete.mockRejectedValue(err);
    const { onBack } = show();
    await user.click(codeBox());
    await user.keyboard("333333");

    const heading = await screen.findByRole("heading", { name: title });
    expect(heading).toHaveFocus();
    expect(heading.parentElement).toHaveTextContent(body);
    expect(keptSecondFactorStep(["password"])).toBeNull();
    expect(screen.queryByLabelText("Authenticator code")).toBeNull();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([back]);
    await user.click(screen.getByRole("button", { name: back }));
    expect(onBack).toHaveBeenCalled();
  });

  it("ends with a link back to sign in where the step lives on another page", async () => {
    complete.mockRejectedValue(refusal("two_step_paused", 429, { retry_after_s: 60 }));
    show({ backHref: "/login?redirect_url=%2Fworkflows" });
    await user.click(codeBox());
    await user.keyboard("333333");
    expect(await screen.findByRole("link", { name: "Back to sign in" })).toHaveAttribute(
      "href",
      "/login?redirect_url=%2Fworkflows",
    );
  });

  it("moves to a backup code when the authenticator can't be checked here", async () => {
    complete.mockRejectedValue(refusal("authenticator_unreadable", 409));
    show();
    await user.click(codeBox());
    await user.keyboard("444444");

    expect(await screen.findByRole("alert")).toHaveTextContent("Your authenticator can't be checked here");
    expect(backupBox()).toHaveFocus();
  });
});

describe("SecondFactorStep: a backup code", () => {
  it("switches to a backup code and back, focus following, each time empty", async () => {
    show();
    await user.click(codeBox());
    await user.keyboard("12");
    await user.click(screen.getByRole("button", { name: "Use a backup code instead" }));

    expect(backupBox()).toHaveFocus();
    expect(backupBox()).toHaveValue("");
    expect(backupBox()).toHaveAttribute("autocomplete", "off");
    expect(screen.getByText("Enter one of your backup codes — each one works once.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Use your authenticator app instead" }));
    expect(codeBox()).toHaveFocus();
    expect(codeBox()).toHaveValue("");
  });

  it("takes a letter typed into the code as the start of a backup code, sending nothing until it's whole", async () => {
    complete.mockResolvedValue(GRANT);
    const { onSignedIn } = show();
    await user.click(codeBox());
    await user.keyboard("a");

    expect(backupBox()).toHaveFocus();
    expect(backupBox()).toHaveValue("A");
    await user.keyboard("bcd-efgh-ijkl-mnop");
    expect(complete).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");

    expect(complete).toHaveBeenCalledWith("sf-1.a-secret", { backup_code: "ABCDEFGHIJKLMNOP" });
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(GRANT));
  });

  it("takes a pasted backup code into the authenticator box as one, lower case and spaced", async () => {
    complete.mockResolvedValue(GRANT);
    show();
    await user.click(codeBox());
    await user.paste(" abcd efgh ijkl mnop ");

    expect(backupBox()).toHaveValue("ABCD EFGH IJKL MNOP");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(complete).toHaveBeenCalledWith("sf-1.a-secret", { backup_code: "ABCDEFGHIJKLMNOP" });
  });

  it("holds Continue for anything that can't be a backup code", async () => {
    show();
    await user.click(screen.getByRole("button", { name: "Use a backup code instead" }));
    await user.keyboard("ABCD-EFGH-IJKL-MNO1");
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(complete).not.toHaveBeenCalled();
  });

  it("says what a backup code is made of as soon as what's typed can't be one, and on Enter before it's whole", async () => {
    const format = "A backup code has 16 characters: the letters A–Z and the digits 2–7.";
    show();
    await user.click(screen.getByRole("button", { name: "Use a backup code instead" }));
    await user.keyboard("T60F");
    expect(screen.getByText(format)).toBeInTheDocument();
    expect(backupBox()).toHaveAttribute("aria-invalid", "true");
    expect(backupBox()).toHaveAccessibleDescription(expect.stringContaining(format));

    await user.clear(backupBox());
    await user.keyboard("T6OF-Z47A-5C6K-4KH");
    expect(screen.queryByText(format)).toBeNull();
    await user.keyboard("{Enter}");
    expect(screen.getByText(format)).toBeInTheDocument();
    expect(complete).not.toHaveBeenCalled();
    await user.keyboard("W");
    expect(screen.queryByText(format)).toBeNull();
    expect(backupBox()).not.toHaveAttribute("aria-invalid");
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
  });
});

describe("SecondFactorStep: its 5 minutes", () => {
  it("counts its life down by the minute, then ends, forgetting the step", async () => {
    show();
    act(() => vi.advanceTimersByTime(61_000));
    expect(screen.getByText("This sign-in expires in 4 minutes.")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(185_000));
    expect(screen.getByText("This sign-in expires in less than a minute.")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(60_000));

    expect(await screen.findByRole("heading", { name: "This sign-in has expired" })).toBeInTheDocument();
    expect(screen.getByText(/Its code step lasts 5 minutes/)).toBeInTheDocument();
    expect(keptSecondFactorStep(["password"])).toBeNull();
  });

  it("says a reset's new password is set while it asks for the code", () => {
    show({ door: "reset" });
    expect(
      screen.getByText("Your new password is set. To finish signing in, enter the 6-digit code from your authenticator app."),
    ).toBeInTheDocument();
  });

  it("names the operator's way back for a lost authenticator and lost backup codes", () => {
    show();
    expect(
      screen.getByText((_, el) => el?.tagName === "P" && el.textContent === "Lost your authenticator and your backup codes? Ask whoever runs this Sarati to run sarati-reset-two-step for your account."),
    ).toBeInTheDocument();
  });

  it("goes back to sign in, forgetting the step", async () => {
    const { onBack } = show();
    await user.click(screen.getByRole("button", { name: "Back to sign in" }));
    expect(onBack).toHaveBeenCalled();
    expect(keptSecondFactorStep(["password"])).toBeNull();
  });
});

describe("SecondFactorStep: a code whose answer never arrived", () => {
  it("takes up the session a code already opened before asking again after a reload", async () => {
    resume.mockResolvedValue("held");
    const { onSignedIn } = show({ restored: true });
    expect(screen.getByRole("status")).toHaveTextContent("Checking your sign-in...");
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(null));
    expect(resume.mock.calls).toEqual([["sf-1"]]);
    expect(keptSecondFactorStep(["password"])).toBeNull();
  });

  it("asks for the code after a reload when no session was opened", async () => {
    const { onSignedIn } = show({ restored: true });
    expect(await screen.findByLabelText("Authenticator code")).toBeInTheDocument();
    expect(onSignedIn).not.toHaveBeenCalled();
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("takes up the session its spent step already opened rather than saying it expired", async () => {
    complete.mockRejectedValue(refusal("second_factor_expired", 400));
    resume.mockResolvedValue("held");
    const { onSignedIn } = show();
    await user.click(codeBox());
    await user.keyboard("555555");

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(null));
    expect(screen.queryByRole("heading", { name: "This sign-in has expired" })).toBeNull();
  });

  it("looks for no session on a fresh step", () => {
    show();
    expect(resume).not.toHaveBeenCalled();
  });
});

describe("CodeInput", () => {
  it("drops letters from an emailed code, as it always has, without an onLetters", async () => {
    const onChange = vi.fn();
    render(
      <CodeInput id="c" inputRef={{ current: null }} value="" onChange={onChange} busy={false} invalid={false} describedBy="" />,
    );
    await user.click(screen.getByRole("textbox"));
    await user.paste("1a2b3c");
    expect(onChange).toHaveBeenCalledWith("123");
  });
});
