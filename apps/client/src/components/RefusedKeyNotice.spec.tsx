import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import RefusedKeyNotice from "@/components/RefusedKeyNotice";
import { loadByoApps } from "@/lib/byoConnect";
import { refusedKeyText } from "@/lib/refusedKey";
import { announceNewKey, onNewKey, useNewKeys } from "@/store/useNewKeys";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  replaceKey: vi.fn(),
  getNodeIconsBatch: vi.fn(() => Promise.resolve({})),
}));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  connectionUse: vi.fn(() => Promise.resolve({ references: [], unlisted: 0 })),
}));
vi.mock("@/lib/byoConnect", async (importOriginal) => ({ ...(await importOriginal<object>()), loadByoApps: vi.fn() }));

const REFUSED: api.RefusedKey = {
  connection_id: "c1",
  key_revision: 3,
  app: "GitHub",
  account: "ana@example.com",
  trouble: "refused",
  replaced: false,
  note: "HTTP 401: Bad credentials",
};
const KEY = {
  id: "c1",
  provider: "github",
  display_name: "Work",
  auth_type: "token",
  status: "active",
  account: { subject: "user", id: "1", email: "ana@example.com", name: null, handle: null },
} as api.Connection;
const replaced: api.KeyReplaced = {
  connection: KEY,
  key_revision: 4,
  detail: null,
  same_account: true,
  events: null,
  webhooks: { listening: 0, failed: [], failed_unlisted: 0, setting_up: [], setting_up_unlisted: 0 },
};

beforeEach(() => {
  useNewKeys.setState({}, true);
  vi.mocked(api.listConnections).mockResolvedValue({ connections: [KEY] });
  vi.mocked(api.replaceKey).mockReset().mockResolvedValue(replaced);
  vi.mocked(loadByoApps).mockResolvedValue([{ slug: "github", name: "GitHub", scheme: { type: "apiKey", name: "Authorization", in: "header" } }] as never);
});

describe("refusedKeyText", () => {
  it.each<[Partial<api.RefusedKey>, string]>([
    [{}, "GitHub refused the key of ana@example.com."],
    [{ account: null }, "GitHub refused your key."],
    [{ account: null, replaced: true }, "GitHub refused the key used here."],
    [{ trouble: "unreadable" }, "The GitHub key of ana@example.com can no longer be read."],
    [{ trouble: "unreadable", account: null }, "Your GitHub key can no longer be read."],
    [{ trouble: "unreadable", account: null, replaced: true }, "The GitHub key used here could no longer be read."],
  ])("%o reads: %s", (over, text) => {
    expect(refusedKeyText({ ...REFUSED, ...over })).toBe(text);
  });
});

describe("RefusedKeyNotice", () => {
  const open = async () => {
    const user = userEvent.setup();
    render(<RefusedKeyNotice refused={REFUSED} where="staging" />);
    await user.click(screen.getByRole("button", { name: "Replace key" }));
    await screen.findByRole("dialog", { name: "Replace GitHub key" });
    return user;
  };

  it("leads to the form for that very key, and once it is replaced says so and tells the page, when that was read", async () => {
    const told = vi.fn();
    const stop = onNewKey(told);
    const user = await open();
    expect(screen.getByTestId("refused-key")).toHaveTextContent("staging: GitHub refused the key of ana@example.com. Replace keyHTTP 401: Bad credentials");
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Paste a new key for ana@example.com. Everything that uses this account goes on with it. For another account, connect it as a new one.",
    );
    await user.type(await screen.findByTestId("byo-token"), "made-up-key{Enter}");
    expect(api.replaceKey).toHaveBeenCalledExactlyOnceWith("c1", { credential: { value: "made-up-key" }, confirmed: undefined });
    expect(await screen.findByTestId("byo-outcome")).toHaveTextContent("Key of ana@example.com replaced");
    expect(told).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(told).toHaveBeenCalledTimes(1);
    stop();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const notice = screen.getByTestId("refused-key");
    expect(notice).toHaveTextContent(/^staging: GitHub refused the key used here\. It has been replaced since\.$/);
    expect(notice).toHaveFocus();
  });

  it("knows a refusal read before its key was replaced from one of the new key, whenever it is shown", () => {
    announceNewKey("c1", 4);
    const { rerender } = render(<RefusedKeyNotice refused={REFUSED} />);
    expect(screen.getByTestId("refused-key")).toHaveTextContent("It has been replaced since.");
    for (const other of [{ key_revision: 4 }, { connection_id: "c2" }]) {
      rerender(<RefusedKeyNotice refused={{ ...REFUSED, ...other }} />);
      expect(screen.getByTestId("refused-key")).toHaveTextContent("GitHub refused the key of ana@example.com. Replace key");
    }
  });

  it("has a button for it where a new key is what to do next", () => {
    const { rerender } = render(<RefusedKeyNotice refused={REFUSED} />);
    const link = screen.getByRole("button", { name: "Replace key" });
    expect(link).not.toHaveAttribute("data-slot", "button");
    rerender(<RefusedKeyNotice refused={REFUSED} asButton />);
    expect(screen.getByRole("button", { name: "Replace key" })).toHaveAttribute("data-slot", "button");
    rerender(<RefusedKeyNotice refused={{ ...REFUSED, replaced: true }} asButton />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("tells the page of a key replaced after the form was left", async () => {
    const answer = Promise.withResolvers<api.KeyReplaced>();
    vi.mocked(api.replaceKey).mockReturnValue(answer.promise);
    const user = await open();
    await user.type(await screen.findByTestId("byo-token"), "made-up-key{Enter}");
    await user.keyboard("{Escape}");
    expect(screen.getByTestId("refused-key")).toHaveTextContent("Replace key");
    await act(async () => answer.resolve(replaced));
    expect(screen.getByTestId("refused-key")).toHaveTextContent("It has been replaced since.");
  });

  it("is as before when the form is left, with focus on the way back to it", async () => {
    const user = await open();
    await user.type(await screen.findByTestId("byo-token"), "half-a-key");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Replace key" })).toHaveFocus();
    expect(api.replaceKey).not.toHaveBeenCalled();
  });

  it("says so where the connection is gone, instead of a form that can't work", async () => {
    vi.mocked(api.listConnections).mockResolvedValue({ connections: [] });
    const user = await open();
    await waitFor(() => expect(screen.getByTestId("byo-outcome")).toHaveTextContent("This connection was removed"));
    expect(screen.queryByTestId("byo-token")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
