import type { ReactNode } from "react";
import { RouterContext } from "next/dist/shared/lib/router-context.shared-runtime";
import type { NextRouter } from "next/router";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import ConnectAgentButton from "@/components/ConnectAgentButton";
import { keepChoice } from "@/components/ConnectAgentDialog";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { mcpAddress } from "@/lib/mcpConnect";
import { toast } from "@/lib/toast";
import { useOrgs } from "@/store/useOrgs";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
  listCallableWorkflows: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  reverifyPassword: vi.fn(),
  agentSignInResource: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));

const listApiKeys = vi.mocked(api.listApiKeys);
const createApiKey = vi.mocked(api.createApiKey);
const revokeApiKey = vi.mocked(api.revokeApiKey);
const listCallable = vi.mocked(api.listCallableWorkflows);
const reverifyPassword = vi.mocked(api.reverifyPassword);
const agentSignInResource = vi.mocked(api.agentSignInResource);

const KEY = "ork_Zq81secretvalue_d9";
const ISSUED: api.IssuedApiKey = { id: "k-new", name: "Assistant · Dec 20, 14:32:05", key: KEY, prefix: "ork_Zq81", created_at: null };
const BASE = api.apiOrigin();
const ADDRESS = mcpAddress(BASE);
const DROPPED = new Error("Can't reach the Sarati server. Check your connection, or try again in a moment.");

const callable = (name: string, shared = false): api.CallableWorkflow => ({ workflow_id: name, name, description: "d", inputs: [], name_shared: shared });

let writeText: ReturnType<typeof vi.fn>;
const realClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function setup() {
  const user = userEvent.setup();
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return user;
}

async function open(user: UserEvent, wrap: (page: ReactNode) => ReactNode = (page) => page) {
  render(
    wrap(
      <>
        <ConnectAgentButton />
        <main>page</main>
      </>,
    ),
  );
  await user.click(screen.getByRole("button", { name: "Connect your AI assistant" }));
  return screen.getByRole("dialog", { name: "Connect your AI assistant" });
}

const connect = () => screen.getByRole("dialog", { name: "Connect your AI assistant" });
const guard = () => screen.queryByRole("alertdialog", { name: "Close without copying?" });
const commandCopy = (client = "Claude Code") => within(connect()).getByRole("button", { name: `Copy the ${client} command` });
const command = () => within(connect()).getByRole("tabpanel").querySelector("pre")!;

async function issue(user: UserEvent) {
  const dialog = await open(user);
  await user.click(within(dialog).getByRole("button", { name: "Create key" }));
  await waitFor(() => expect(commandCopy()).toHaveFocus());
  return dialog;
}

const password = () => {
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: [], email_delivery: false, password_reset: false });
  vi.mocked(api.authMe).mockResolvedValue({
    user: { id: "u1", email: "me@example.com", name: "Me" },
    email_verified: true,
    email_vouched: false,
    sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } },
  });
};

beforeEach(() => {
  writeLocalSession("a-sarati-session", new Date(Date.now() + 3_600_000).toISOString());
  listApiKeys.mockResolvedValue({ api_keys: [], grantable_scopes: [] });
  createApiKey.mockResolvedValue(ISSUED);
  revokeApiKey.mockResolvedValue(undefined);
  listCallable.mockResolvedValue({ workflows: [callable("greet_person"), callable("digest", true), callable("digest", true)] });
  agentSignInResource.mockResolvedValue(null);
});

afterEach(() => {
  clearLocalSession();
  if (realClipboard) Object.defineProperty(navigator, "clipboard", realClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("Connect your AI assistant: before the key", () => {
  it("shows this Sarati's MCP address, and copies it", async () => {
    const user = setup();
    const dialog = await open(user);

    expect(within(dialog).getByText(ADDRESS)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Copy address" }));
    expect(writeText).toHaveBeenCalledWith(ADDRESS);
    expect(within(dialog).getByRole("button", { name: "Address copied" })).toBeInTheDocument();
  });

  it("starts on building, its key's scopes read, write and dry run, and Create key in blue", async () => {
    const user = setup();
    const dialog = await open(user);

    expect(within(dialog).getByRole("radio", { name: /Build with your assistant/ })).toBeChecked();
    expect(within(dialog).getByRole("button", { name: "Create key" })).toHaveAttribute("data-variant", "ai");
    await user.click(within(dialog).getByRole("button", { name: "Create key" }));

    await waitFor(() => expect(createApiKey).toHaveBeenCalledTimes(1));
    const [name, scopes, idempotencyKey] = createApiKey.mock.calls[0];
    expect(name).toMatch(/^Assistant · [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}:\d{2}$/);
    expect(scopes).toEqual(["workflow:read", "workflow:write", "run:dry"]);
    expect(idempotencyKey).toMatch(/^[0-9a-f]{32}$/);
  });

  it("names each choice by its title alone, describes it once, and ties the tool count to the choice it counts for", async () => {
    const user = setup();
    const dialog = await open(user);
    await within(dialog).findByText("1 in your personal workspace qualifies today.");

    const build = within(dialog).getByRole("radio", { name: "Build with your assistant" });
    const invoke = within(dialog).getByRole("radio", { name: "Only call my workflow tools" });
    expect(build).toHaveAccessibleDescription("Read, create and edit workflows, and test them with dry runs. Reads in a dry run are real.");
    expect(invoke).toHaveAccessibleDescription(
      "Workflows you publish that start with the “Called by another workflow” trigger and have a description become its tools. Each call runs the live workflow for real. It can’t read or edit anything. 1 in your personal workspace qualifies today.",
    );
  });

  it("counts the workflow tools an invoke key gets, leaving out names two workflows share", async () => {
    const user = setup();
    const dialog = await open(user);

    expect(await within(dialog).findByText("1 in your personal workspace qualifies today.")).toBeInTheDocument();
    expect(listCallable).toHaveBeenCalledWith({ workspace: null });
  });

  it("says none qualify yet, and how they come to", async () => {
    listCallable.mockResolvedValue({ workflows: [callable("digest", true), callable("digest", true)] });
    const user = setup();
    const dialog = await open(user);

    expect(await within(dialog).findByText(/None qualify yet\. Its tools appear as you publish workflows/)).toBeInTheDocument();
  });

  it("says checking while it counts, and offers Retry when counting fails", async () => {
    const counting = Promise.withResolvers<{ workflows: api.CallableWorkflow[] }>();
    listCallable.mockReturnValueOnce(counting.promise).mockResolvedValueOnce({ workflows: [callable("a"), callable("b")] });
    const user = setup();
    const dialog = await open(user);

    expect(within(dialog).getByRole("status")).toHaveTextContent("Checking which workflows qualify…");
    await act(async () => counting.reject(new Error("Couldn't load workflows")));
    await user.click(await within(dialog).findByRole("button", { name: "Retry" }));
    expect(await within(dialog).findByText("2 in your personal workspace qualify today.")).toBeInTheDocument();
  });

  it("chooses a card from anywhere on it, its count line and padding too, while a Retry inside it keeps its own click", async () => {
    const counting = Promise.withResolvers<{ workflows: api.CallableWorkflow[] }>();
    listCallable.mockReturnValueOnce(counting.promise).mockResolvedValueOnce({ workflows: [callable("a"), callable("b")] });
    const user = setup();
    const dialog = await open(user);
    const build = within(dialog).getByRole("radio", { name: "Build with your assistant" });
    const invoke = within(dialog).getByRole("radio", { name: "Only call my workflow tools" });
    const card = (radio: HTMLElement) => radio.closest("label")!.parentElement!;
    expect(card(invoke)).toHaveClass("cursor-pointer");

    await act(async () => counting.reject(new Error("Couldn't load workflows")));
    await user.click(await within(dialog).findByRole("button", { name: "Retry" }));
    const counted = await within(dialog).findByText("2 in your personal workspace qualify today.");
    expect(build).toBeChecked();

    await user.click(counted);
    expect(invoke).toBeChecked();
    expect(invoke).toHaveFocus();
    await user.click(card(build));
    expect(build).toBeChecked();
  });

  it("makes a key that only calls workflow tools, named for them, and says what it can't do", async () => {
    const user = setup();
    const dialog = await open(user);

    await user.click(within(dialog).getByRole("radio", { name: /Only call my workflow tools/ }));
    expect(within(dialog).getByText(/counts toward 20 live runs an hour/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Create key" }));

    await waitFor(() => expect(createApiKey).toHaveBeenCalledTimes(1));
    expect(createApiKey.mock.calls[0][0]).toMatch(/^Workflow tools · /);
    expect(createApiKey.mock.calls[0][1]).toEqual(["workflow:invoke"]);
    expect(await within(dialog).findByText("Call published workflows")).toBeInTheDocument();
  });

  it("holds every choice and button while the key is being made, and takes no second press", async () => {
    const making = Promise.withResolvers<api.IssuedApiKey>();
    createApiKey.mockReturnValueOnce(making.promise);
    const user = setup();
    const dialog = await open(user);

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    const creating = within(dialog).getByRole("button", { name: "Creating…" });
    expect(creating).toHaveAttribute("aria-busy", "true");
    expect(within(dialog).getByRole("radio", { name: /Build with your assistant/ }).closest("[inert]")).not.toBeNull();
    await user.keyboard("{Enter}{Escape}");
    expect(createApiKey).toHaveBeenCalledTimes(1);
    expect(connect()).toBeInTheDocument();

    await act(async () => making.resolve(ISSUED));
    await waitFor(() => expect(commandCopy()).toHaveFocus());
  });

  it("says why a key can't be made with no personal workspace, holding Create key and offering no other key", async () => {
    createApiKey.mockRejectedValue(
      new api.ApiError("This account has no personal workspace, so no API key can be issued for it.", 409, "no_personal_workspace", { code: "no_personal_workspace" }),
    );
    const user = setup();
    const dialog = await open(user);

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("This account has no personal workspace");
    expect(within(dialog).getByRole("button", { name: "Create key" })).toBeDisabled();
    expect(dialog).toHaveFocus();
    expect(within(dialog).queryByText(/Already have a key\?/)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("link", { name: "Settings › Keys" })).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(createApiKey).toHaveBeenCalledTimes(1);
  });

  it("lets any other refusal be tried again", async () => {
    createApiKey.mockRejectedValueOnce(new api.ApiError("Name is too long.", 400)).mockResolvedValueOnce(ISSUED);
    const user = setup();
    const dialog = await open(user);

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Name is too long.");
    expect(within(dialog).getByText(/Already have a key\?/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await waitFor(() => expect(commandCopy()).toHaveFocus());
  });
});

describe("Connect your AI assistant: the key, shown once", () => {
  it("puts the key, masked, inside Claude Code's ready command, and copies the command with the real key", async () => {
    const user = setup();
    const dialog = await issue(user);

    const headline = within(dialog).getByText("Copy your new key now — you won’t be able to see it again.");
    const frame = headline.closest("div")!;
    expect(frame).toContainElement(command());
    expect(frame).not.toContainElement(within(dialog).getByRole("tablist", { name: "Client" }));
    expect(within(dialog).getByRole("tablist", { name: "Client" }).compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(command()).toHaveTextContent(`claude mcp add --transport http --scope user sarati ${ADDRESS} --header "Authorization: Bearer ork_Zq81••••••••••••"`);
    expect([...command().querySelectorAll(".whitespace-nowrap")].map((flag) => flag.textContent)).toEqual(["--transport", "--scope", "--header"]);
    expect(command().textContent).not.toContain(KEY);
    await user.click(commandCopy());
    expect(writeText).toHaveBeenCalledWith(`claude mcp add --transport http --scope user sarati ${ADDRESS} --header "Authorization: Bearer ${KEY}"`);
    expect(within(dialog).getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("shows and hides the key", async () => {
    const user = setup();
    const dialog = await issue(user);

    await user.click(within(dialog).getByRole("button", { name: "Show key" }));
    expect(command().textContent).toContain(KEY);
    await user.click(within(dialog).getByRole("button", { name: "Hide key" }));
    expect(command().textContent).not.toContain(KEY);
  });

  it("gives Grok Build its mcp.json and other clients the stdio bridge, each copying its own setup", async () => {
    const user = setup();
    const dialog = await issue(user);

    await user.click(within(dialog).getByRole("tab", { name: "Grok Build" }));
    expect(within(dialog).getByText("Paste into ~/.cursor/mcp.json. Cursor is now called Grok Build.")).toBeInTheDocument();
    await user.click(commandCopy("Grok Build"));
    expect(JSON.parse(writeText.mock.calls[0][0] as string)).toEqual({
      mcpServers: { sarati: { url: ADDRESS, headers: { Authorization: `Bearer ${KEY}` } } },
    });

    act(() => within(dialog).getByRole("tab", { name: "Grok Build" }).focus());
    await user.keyboard("{ArrowRight}");
    expect(within(dialog).getByRole("tab", { name: "Other assistants" })).toHaveAttribute("aria-selected", "true");
    await user.click(commandCopy("Other assistants"));
    expect(JSON.parse(writeText.mock.calls[1][0] as string).mcpServers.sarati.env).toEqual({
      SARATI_BASE_URL: BASE,
      SARATI_API_KEY: KEY,
    });
  });

  it("names the key made and its scopes, and where to revoke it", async () => {
    const user = setup();
    const dialog = await issue(user);

    expect(within(dialog).getByText(ISSUED.name)).toBeInTheDocument();
    expect(within(dialog).getByText("Read workflows · Create and edit workflows · Dry runs — reads run for real")).toBeInTheDocument();
    expect(within(dialog).getByText(/revoke it any time in Settings › Keys/)).toBeInTheDocument();
  });

  it("closes on Done once the command is copied, handing focus back to Connect your AI assistant", async () => {
    const user = setup();
    await issue(user);

    await user.click(commandCopy());
    await user.click(within(connect()).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect your AI assistant" })).toHaveFocus();
  });

  it("never writes the key to storage or the address", async () => {
    const user = setup();
    await issue(user);
    await user.click(within(connect()).getByRole("button", { name: "Show key" }));

    const stored = [window.sessionStorage, window.localStorage].flatMap((s) => Array.from({ length: s.length }, (_, i) => s.getItem(s.key(i)!)));
    expect(stored.join("")).not.toContain(KEY);
    expect(window.location.href).not.toContain(KEY);
  });
});

const closeBeforeCopying = {
  Done: (user: UserEvent) => user.click(within(connect()).getByRole("button", { name: "Done" })),
  Escape: (user: UserEvent) => user.keyboard("{Escape}"),
  "the backdrop": (user: UserEvent) => user.click(connect().parentElement!),
};

describe("Connect your AI assistant: closing before the key is copied", () => {
  it.each(Object.keys(closeBeforeCopying) as Array<keyof typeof closeBeforeCopying>)(
    "asks first on %s, with focus on Copy and close",
    async (way) => {
      const user = setup();
      await issue(user);

      await closeBeforeCopying[way](user);
      expect(guard()).toBeInTheDocument();
      expect(within(guard()!).getByRole("button", { name: "Copy and close" })).toHaveFocus();
      expect(within(guard()!).getByRole("button", { name: "Copy and close" })).toHaveAttribute("data-variant", "ai");
      expect(connect()).toBeInTheDocument();
    },
  );

  it("counts copying the address as no copy of the key", async () => {
    const user = setup();
    await issue(user);

    await user.click(within(connect()).getByRole("button", { name: "Copy address" }));
    await closeBeforeCopying.Done(user);
    expect(guard()).toBeInTheDocument();
  });

  it("counts a copy by hand of something else, like the address, as no copy of the key", async () => {
    const user = setup();
    await issue(user);
    await user.click(within(connect()).getByRole("button", { name: "Show key" }));

    const address = within(connect()).getByText(ADDRESS);
    const range = document.createRange();
    range.selectNodeContents(address);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.copy(address);
    await closeBeforeCopying.Done(user);
    expect(guard()).toBeInTheDocument();
  });

  it("goes back to the key on Go back or Escape, closing only the question", async () => {
    const user = setup();
    await issue(user);

    await closeBeforeCopying.Done(user);
    await user.click(within(guard()!).getByRole("button", { name: "Go back" }));
    expect(guard()).not.toBeInTheDocument();
    expect(connect()).toBeInTheDocument();

    await closeBeforeCopying.Done(user);
    await user.keyboard("{Escape}");
    expect(guard()).not.toBeInTheDocument();
    expect(connect()).toBeInTheDocument();
  });

  it("copies the client's command and closes on Copy and close", async () => {
    const user = setup();
    await issue(user);
    await user.click(within(connect()).getByRole("tab", { name: "Grok Build" }));

    await closeBeforeCopying.Done(user);
    expect(guard()).toHaveTextContent("Copy the Grok Build command now");
    await user.click(within(guard()!).getByRole("button", { name: "Copy and close" }));
    expect(writeText.mock.calls[0][0]).toContain(KEY);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("closes anyway, as a plain secondary choice", async () => {
    const user = setup();
    await issue(user);

    await closeBeforeCopying.Done(user);
    const anyway = within(guard()!).getByRole("button", { name: "Close anyway" });
    expect(anyway).toHaveAttribute("data-variant", "secondary");
    await user.click(anyway);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("Connect your AI assistant: when copying doesn't work", () => {
  const refuse = () => writeText.mockRejectedValue(new DOMException("denied", "NotAllowedError"));

  it("shows the key, selects the command and says how to copy it by hand", async () => {
    const user = setup();
    refuse();
    const dialog = await issue(user);

    await user.click(commandCopy());
    expect(command().textContent).toContain(KEY);
    expect(command()).toHaveFocus();
    expect(window.getSelection()?.toString()).toContain(KEY);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Copy didn’t work here. The command is selected — press Ctrl+C.");
  });

  it("counts a copy by hand that carries the key, so Done closes", async () => {
    const user = setup();
    refuse();
    await issue(user);
    await user.click(commandCopy());

    fireEvent.copy(command());
    await user.click(within(connect()).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("goes back to the selected key when Copy and close can't copy", async () => {
    const user = setup();
    refuse();
    await issue(user);

    await closeBeforeCopying.Done(user);
    await user.click(within(guard()!).getByRole("button", { name: "Copy and close" }));
    expect(guard()).not.toBeInTheDocument();
    expect(command().textContent).toContain(KEY);
    expect(within(connect()).getByRole("alert")).toHaveTextContent("Copy didn’t work here.");
  });
});

const leaveFromExisting = {
  Done: (user: UserEvent) => user.click(within(connect()).getByRole("button", { name: "Done" })),
  Escape: (user: UserEvent) => user.keyboard("{Escape}"),
  "the backdrop": (user: UserEvent) => user.click(connect().parentElement!),
};

const pagesRouter = () =>
  ({ push: vi.fn().mockResolvedValue(true), replace: vi.fn(), prefetch: vi.fn().mockResolvedValue(undefined) }) as unknown as NextRouter;

describe("Connect your AI assistant: a key that never arrives", () => {
  it("keeps the same Idempotency-Key for Try again after the connection drops, holding the choices", async () => {
    createApiKey.mockRejectedValueOnce(DROPPED).mockResolvedValueOnce(ISSUED);
    const user = setup();
    const dialog = await open(user);

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The connection dropped, so the key didn’t reach you.");
    expect(within(dialog).getByRole("radio", { name: /Only call my workflow tools/ })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(commandCopy()).toHaveFocus());
    expect(createApiKey.mock.calls[1]).toEqual(createApiKey.mock.calls[0]);
  });

  it("makes no key once someone else is signed in, naming the key the dropped send may have made, and holds Try again", async () => {
    const sessionOf = (sub: string) => `h.${btoa(JSON.stringify({ sub })).replace(/=+$/, "")}.s`;
    writeLocalSession(sessionOf("user-a"), new Date(Date.now() + 3_600_000).toISOString());
    createApiKey.mockRejectedValueOnce(DROPPED);
    const user = setup();
    const dialog = await open(user);
    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await within(dialog).findByRole("alert");
    const name = createApiKey.mock.calls[0][0];

    writeLocalSession(sessionOf("user-b"), new Date(Date.now() + 3_600_000).toISOString());
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      `You’re signed in as someone else now, so nothing was sent — reload the page. If “${name}” was made, it’s revoked when its account next signs in here, or revoke it in that account’s Settings › Keys.`,
    );
    expect(within(dialog).getByRole("button", { name: "Create key" })).toBeDisabled();
    expect(createApiKey).toHaveBeenCalledTimes(1);
  });

  it("revokes, on Cancel, a key the dropped send made anyway", async () => {
    createApiKey.mockRejectedValueOnce(DROPPED).mockResolvedValueOnce(ISSUED);
    const user = setup();
    const dialog = await open(user);

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(createApiKey.mock.calls[1]).toEqual(createApiKey.mock.calls[0]);
    expect(revokeApiKey).toHaveBeenCalledWith("k-new");
    await act(async () => {});
    expect(createApiKey).toHaveBeenCalledTimes(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("names the key to revoke when Cancel can't settle it", async () => {
    createApiKey.mockRejectedValue(DROPPED);
    const user = setup();
    const dialog = await open(user);

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(toast.error).toHaveBeenCalledWith("A key may have been made", expect.stringMatching(/^If “Assistant · .*” is in Settings › Keys, revoke it there\.$/));
    await act(async () => {});
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it.each(Object.keys(leaveFromExisting) as Array<keyof typeof leaveFromExisting>)(
    "revokes the key a dropped send made when %s closes it from a key you already have, holding the dialog until then",
    async (way) => {
      const settling = Promise.withResolvers<api.IssuedApiKey>();
      createApiKey.mockRejectedValueOnce(DROPPED).mockReturnValueOnce(settling.promise);
      const user = setup();
      const dialog = await open(user);

      await user.click(within(dialog).getByRole("button", { name: "Create key" }));
      await within(dialog).findByRole("alert");
      await user.click(within(dialog).getByRole("button", { name: "Set up with it" }));
      await leaveFromExisting[way](user);
      expect(within(connect()).getByRole("button", { name: "Make a new key instead" }).closest("[inert]")).not.toBeNull();

      await act(async () => settling.resolve(ISSUED));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(createApiKey).toHaveBeenCalledTimes(2);
      expect(createApiKey.mock.calls[1]).toEqual(createApiKey.mock.calls[0]);
      expect(revokeApiKey).toHaveBeenCalledWith("k-new");
    },
  );

  it("still says the connection dropped, with Try again, back from a key you already have", async () => {
    createApiKey.mockRejectedValueOnce(DROPPED);
    const user = setup();
    const dialog = await open(user);

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("button", { name: "Set up with it" }));
    await user.click(within(dialog).getByRole("button", { name: "Make a new key instead" }));

    expect(within(dialog).getByRole("alert")).toHaveTextContent("The connection dropped, so the key didn’t reach you.");
    expect(within(dialog).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("revokes the key a dropped send made before Settings › Keys opens, holding the dialog until then", async () => {
    const settling = Promise.withResolvers<api.IssuedApiKey>();
    createApiKey.mockRejectedValueOnce(DROPPED).mockReturnValueOnce(settling.promise);
    const nextRouter = pagesRouter();
    const user = setup();
    const dialog = await open(user, (page) => <RouterContext.Provider value={nextRouter}>{page}</RouterContext.Provider>);

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("link", { name: "Settings › Keys" }));
    expect(within(dialog).getByRole("radio", { name: /Build with your assistant/ }).closest("[inert]")).not.toBeNull();
    expect(push).not.toHaveBeenCalled();

    await act(async () => settling.resolve(ISSUED));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/settings/keys"));
    expect(revokeApiKey).toHaveBeenCalledWith("k-new");
    expect(revokeApiKey.mock.invocationCallOrder[0]).toBeLessThan(push.mock.invocationCallOrder[0]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(nextRouter.push).not.toHaveBeenCalled();
  });

  it("opens Settings › Keys straight away when no send is left to settle", async () => {
    const nextRouter = pagesRouter();
    const user = setup();
    const dialog = await open(user, (page) => <RouterContext.Provider value={nextRouter}>{page}</RouterContext.Provider>);

    await user.click(within(dialog).getByRole("link", { name: "Settings › Keys" }));
    expect(nextRouter.push).toHaveBeenCalledWith("/settings/keys", expect.anything());
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it("revokes the key a dropped send made when the page is left with the dialog still open", async () => {
    createApiKey.mockRejectedValueOnce(DROPPED).mockResolvedValueOnce(ISSUED);
    const user = setup();
    const page = render(<ConnectAgentButton />);
    await user.click(screen.getByRole("button", { name: "Connect your AI assistant" }));

    await user.click(within(connect()).getByRole("button", { name: "Create key" }));
    await within(connect()).findByRole("alert");
    page.unmount();

    await waitFor(() => expect(revokeApiKey).toHaveBeenCalledWith("k-new"));
    expect(createApiKey.mock.calls[1]).toEqual(createApiKey.mock.calls[0]);
  });

  it("names the key to revoke, once, when the page is left and the dropped send can't be settled", async () => {
    createApiKey.mockRejectedValue(DROPPED);
    const user = setup();
    const page = render(<ConnectAgentButton />);
    await user.click(screen.getByRole("button", { name: "Connect your AI assistant" }));

    await user.click(within(connect()).getByRole("button", { name: "Create key" }));
    await within(connect()).findByRole("alert");
    page.unmount();

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith("A key may have been made", expect.stringMatching(/^If “Assistant · .*” is in Settings › Keys, revoke it there\.$/));
  });
});

const keptAttempts = () => Array.from({ length: window.sessionStorage.length }, (_, i) => window.sessionStorage.key(i)!).filter((k) => k.startsWith("sarati:key-attempt:"));
const tabHeld = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

describe("Connect your AI assistant: leaving while the key is being made", () => {
  it("revokes the key a send still running made when the page is left mid-send, saying nothing", async () => {
    const answer = Promise.withResolvers<api.IssuedApiKey>();
    createApiKey.mockReturnValueOnce(answer.promise);
    const user = setup();
    const page = render(<ConnectAgentButton />);
    await user.click(screen.getByRole("button", { name: "Connect your AI assistant" }));
    await user.click(within(connect()).getByRole("button", { name: "Create key" }));
    expect(within(connect()).getByRole("button", { name: "Creating…" })).toBeInTheDocument();

    page.unmount();
    await act(async () => answer.resolve(ISSUED));
    await waitFor(() => expect(revokeApiKey).toHaveBeenCalledWith("k-new"));
    expect(createApiKey).toHaveBeenCalledTimes(1);
    expect(keptAttempts()).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("gives up a send still running whose answer drops after the page is left, revoking what it made", async () => {
    const answer = Promise.withResolvers<api.IssuedApiKey>();
    createApiKey.mockReturnValueOnce(answer.promise).mockResolvedValueOnce(ISSUED);
    const user = setup();
    const page = render(<ConnectAgentButton />);
    await user.click(screen.getByRole("button", { name: "Connect your AI assistant" }));
    await user.click(within(connect()).getByRole("button", { name: "Create key" }));

    page.unmount();
    await act(async () => answer.reject(DROPPED));
    await waitFor(() => expect(revokeApiKey).toHaveBeenCalledWith("k-new"));
    expect(createApiKey.mock.calls[1]).toEqual(createApiKey.mock.calls[0]);
    expect(keptAttempts()).toEqual([]);
  });

  it("keeps the attempt, never the key, from before it is sent until the key is shown, holding the tab meanwhile", async () => {
    const answer = Promise.withResolvers<api.IssuedApiKey>();
    createApiKey.mockReturnValueOnce(answer.promise);
    const user = setup();
    const dialog = await open(user);
    expect(tabHeld()).toBe(false);

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await waitFor(() => expect(createApiKey).toHaveBeenCalled());
    const [kept] = keptAttempts();
    expect(kept).toBe(`sarati:key-attempt:${createApiKey.mock.calls[0][2]}`);
    expect(JSON.parse(window.sessionStorage.getItem(kept)!)).toEqual({
      name: createApiKey.mock.calls[0][0],
      scopes: ["workflow:read", "workflow:write", "run:dry"],
      user: null,
    });
    expect(tabHeld()).toBe(true);

    await act(async () => answer.resolve(ISSUED));
    await waitFor(() => expect(commandCopy()).toHaveFocus());
    expect(keptAttempts()).toEqual([]);
    expect(tabHeld()).toBe(false);
  });

  it("holds the tab while a dropped send is pending, and lets go once Cancel settles it", async () => {
    createApiKey.mockRejectedValueOnce(DROPPED).mockResolvedValueOnce(ISSUED);
    const user = setup();
    const dialog = await open(user);
    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await within(dialog).findByRole("alert");
    expect(tabHeld()).toBe(true);
    expect(keptAttempts()).toHaveLength(1);

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(tabHeld()).toBe(false);
    expect(keptAttempts()).toEqual([]);
  });

  it("keeps Try again on the same attempt when Sarati is too busy to say whether it made the key", async () => {
    createApiKey
      .mockRejectedValueOnce(DROPPED)
      .mockRejectedValueOnce(new api.ApiError("Rate limit exceeded. Please try again later.", 429))
      .mockResolvedValueOnce(ISSUED);
    const user = setup();
    const dialog = await open(user);
    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));

    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Rate limit exceeded. Please try again later. The key didn’t reach you — try again, and if a key was made anyway, it’s revoked first.",
      ),
    );
    expect(within(dialog).getByRole("radio", { name: /Build with your assistant/ })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(commandCopy()).toHaveFocus());
    expect(new Set(createApiKey.mock.calls.map((call) => call[2])).size).toBe(1);
  });
});

describe("Connect your AI assistant: confirming it's you", () => {
  it("stacks Confirm it's you, holds Connect behind it, then makes the key", async () => {
    password();
    createApiKey.mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required", { code: "reauth_required" }));
    reverifyPassword.mockResolvedValue();
    const user = setup();
    const dialog = await open(user);
    await user.click(within(dialog).getByRole("radio", { name: /Only call my workflow tools/ }));

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
    expect(window.sessionStorage.getItem("sarati:connect-agent")).toBe(JSON.stringify({ choice: "invoke" }));
    await user.type(await within(confirm).findByLabelText("Password"), "pw{Enter}");

    await waitFor(() => expect(commandCopy()).toHaveFocus());
    expect(createApiKey).toHaveBeenCalledTimes(2);
    expect(createApiKey.mock.calls[1][1]).toEqual(["workflow:invoke"]);
    expect(createApiKey.mock.calls[1][2]).not.toBe(createApiKey.mock.calls[0][2]);
    expect(window.sessionStorage.getItem("sarati:connect-agent")).toBeNull();
  });

  it("closes only Confirm it's you on Escape, leaving Connect open", async () => {
    password();
    createApiKey.mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required", { code: "reauth_required" }));
    const user = setup();
    const dialog = await open(user);

    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog", { name: "Confirm it's you" })).not.toBeInTheDocument();
    expect(connect()).toBeInTheDocument();
    expect(window.sessionStorage.getItem("sarati:connect-agent")).toBeNull();
  });

  it("reopens with the choice kept, after a round trip that confirmed it's you, waiting for Create key", async () => {
    keepChoice("invoke");
    window.history.replaceState(null, "", "/?connect-agent=1");
    setup();
    render(<ConnectAgentButton />);

    const dialog = await screen.findByRole("dialog", { name: "Connect your AI assistant" });
    expect(within(dialog).getByRole("radio", { name: /Only call my workflow tools/ })).toBeChecked();
    expect(within(dialog).getByText("You confirmed it’s you. Press Create key to make it.")).toBeInTheDocument();
    expect(createApiKey).not.toHaveBeenCalled();
    expect(window.location.search).toBe("");
  });

  it("reopens with the choice kept, and no note, after a round trip that failed", async () => {
    keepChoice("invoke");
    window.history.replaceState(null, "", "/?connect-agent-back=1");
    setup();
    render(<ConnectAgentButton />);

    const dialog = await screen.findByRole("dialog", { name: "Connect your AI assistant" });
    expect(within(dialog).getByRole("radio", { name: /Only call my workflow tools/ })).toBeChecked();
    expect(within(dialog).queryByText(/You confirmed it’s you/)).not.toBeInTheDocument();
  });
});

describe("Connect your AI assistant: with a key you already have", () => {
  it("shows each setup with a placeholder to replace, closes without asking, and goes back to making one", async () => {
    const user = setup();
    const dialog = await open(user);

    await user.click(within(dialog).getByRole("button", { name: "Set up with it" }));
    expect(within(dialog).getByRole("button", { name: "Make a new key instead" })).toHaveFocus();
    expect(command()).toHaveTextContent('Bearer ork_…"');
    expect(within(dialog).getByText("Replace ork_… with your key, then run it in a terminal.")).toBeInTheDocument();
    expect(within(dialog).getByText(/No MCP tool merges, promotes or publishes, but a key with “Publish, promote and merge” can over the API\./)).toBeInTheDocument();
    expect(within(dialog).queryByText(/No assistant can merge/)).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Make a new key instead" }));
    expect(within(dialog).getByRole("button", { name: "Set up with it" })).toHaveFocus();
    await user.click(within(dialog).getByRole("button", { name: "Set up with it" }));
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(createApiKey).not.toHaveBeenCalled();
  });
});

describe("Connect your AI assistant: letting the agent sign in", () => {
  const RESOURCE = "https://sarati.example/mcp";

  async function openSigningIn(user: UserEvent) {
    agentSignInResource.mockResolvedValue(RESOURCE);
    render(<ConnectAgentButton />);
    await waitFor(() => expect(agentSignInResource).toHaveBeenCalled());
    await act(async () => {});
    await user.click(screen.getByRole("button", { name: "Connect your AI assistant" }));
    return connect();
  }

  it("opens on the lines that add Sarati and sign in, with no key, and makes none", async () => {
    const user = setup();
    const dialog = await openSigningIn(user);

    expect([...command().children].map((row) => row.textContent)).toEqual([
      `claude mcp add --transport http --scope user sarati ${RESOURCE}`,
      "claude mcp login sarati",
    ]);
    expect(command()).not.toHaveTextContent("ork_");
    expect(within(dialog).getByText("Paste both into a terminal and press Enter. The second one opens your browser.")).toBeInTheDocument();
    expect(within(dialog).getByText("Choose what your assistant may do, then approve.")).toBeInTheDocument();
    expect(within(dialog).getByText(/^No browser\?/)).toHaveTextContent("No browser? Type /mcp in Claude Code and pick sarati.");
    expect(within(dialog).getByRole("heading", { name: "Try it" })).toBeInTheDocument();
    expect(within(dialog).getByText("Start a new Claude Code session and ask: “Show my Sarati workflows.”")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Copy both Claude Code commands" }));
    expect(writeText).toHaveBeenCalledWith(`claude mcp add --transport http --scope user sarati ${RESOURCE}\nclaude mcp login sarati`);

    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog", { name: "Connect your AI assistant" })).not.toBeInTheDocument();
    expect(createApiKey).not.toHaveBeenCalled();
    expect(guard()).not.toBeInTheDocument();
  });

  it("names the team you are in as the place to choose, since Personal is chosen there at first", async () => {
    const user = setup();
    const { orgs } = useOrgs.getState();
    useOrgs.setState({ orgs: [{ id: "org-a", name: "Acme Studio", is_personal: false, role: "member" } as api.OrgSummary], activeOrgId: "org-a" });
    try {
      const dialog = await openSigningIn(user);
      expect(within(dialog).getByText("Under “Where may it work?” choose Acme Studio, then approve.")).toBeInTheDocument();
      await user.click(within(dialog).getByRole("tab", { name: "Grok Build" }));
      expect(within(dialog).getByText("Your assistant opens Sarati there. Under “Where may it work?” choose Acme Studio, then approve.")).toBeInTheDocument();
    } finally {
      act(() => useOrgs.setState({ orgs, activeOrgId: null }));
    }
  });

  it("selects both commands where copying is refused, and says so", async () => {
    const user = setup();
    writeText.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    const dialog = await openSigningIn(user);

    await user.click(within(dialog).getByRole("button", { name: "Copy both Claude Code commands" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Copy didn’t work here. Both commands are selected — press Ctrl+C.");
    expect(window.getSelection()?.toString()).toContain("claude mcp login sarati");
  });

  it("gives Grok Build and other clients only the address", async () => {
    const user = setup();
    const dialog = await openSigningIn(user);

    await user.click(within(dialog).getByRole("tab", { name: "Grok Build" }));
    expect(JSON.parse(command().textContent ?? "")).toEqual({ mcpServers: { sarati: { url: RESOURCE } } });
    expect(within(dialog).getByText("Your assistant opens Sarati there. Choose what it may do, then approve.")).toBeInTheDocument();
    expect(within(dialog).queryByText(/Claude Code session|No browser/)).not.toBeInTheDocument();
    expect(commandCopy("Grok Build")).toHaveTextContent(/^Copy$/);
    await user.click(within(dialog).getByRole("tab", { name: "Other assistants" }));
    expect(command()).toHaveTextContent(RESOURCE);
    expect(within(dialog).getByText("Add it as a remote MCP server in an assistant that signs in.")).toBeInTheDocument();
  });

  it("keeps the key as the other way, moving focus to the way back each time", async () => {
    const user = setup();
    const dialog = await openSigningIn(user);

    await user.click(within(dialog).getByRole("button", { name: "Use an API key" }));
    expect(within(dialog).getByRole("button", { name: "Create key" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Let the assistant sign in" })).toHaveFocus();

    await user.click(within(dialog).getByRole("button", { name: "Let the assistant sign in" }));
    expect(within(dialog).getByRole("button", { name: "Use an API key" })).toHaveFocus();
    expect(within(dialog).queryByRole("button", { name: "Create key" })).not.toBeInTheDocument();
  });

  it("offers no sign-in where this Sarati has it off", async () => {
    const user = setup();
    const dialog = await open(user);

    expect(within(dialog).getByRole("button", { name: "Create key" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Let the assistant sign in" })).not.toBeInTheDocument();
  });

  it("comes back from confirming it's you to the key it was making", async () => {
    agentSignInResource.mockResolvedValue(RESOURCE);
    keepChoice("invoke");
    window.history.replaceState(null, "", "/?connect-agent=1");
    setup();
    render(<ConnectAgentButton />);

    const dialog = await screen.findByRole("dialog", { name: "Connect your AI assistant" });
    expect(within(dialog).getByRole("button", { name: "Create key" })).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: /Only call my workflow tools/ })).toBeChecked();
  });
});
