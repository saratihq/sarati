import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as api from "@/api/client";
import type { ConnectionTestResult } from "@/api/client";
import ByoConnectForm from "@/components/ByoConnectForm";
import type * as byo from "@/lib/byoConnect";
import type { ByoApp } from "@/lib/byoConnect";
import { useToasts } from "@/lib/toast";

vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
const { connectByoOAuth, createTokenConnection, testConnection } = vi.hoisted(() => ({
  connectByoOAuth: vi.fn(),
  createTokenConnection: vi.fn(async () => ({ id: "c1" })),
  testConnection: vi.fn(async (): Promise<ConnectionTestResult> => ({ ok: true, status: "active" })),
}));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  createTokenConnection,
  testConnection,
}));

vi.mock("@/lib/byoConnect", async (importOriginal) => ({ ...(await importOriginal<typeof byo>()), connectByoOAuth }));

const ZENDESK_USERNAME = "{email}/token — your Zendesk email followed by /token, e.g. me@acme.com/token";

async function openForm(app: ByoApp, envProviders: string[] = []): Promise<void> {
  render(<ByoConnectForm apps={[app]} envProviders={new Set(envProviders)} connections={[]} settled={new Set()} onConnected={vi.fn()} />);
  await userEvent.click(screen.getByTestId(`byo-app-${app.slug}`));
}

describe("ByoConnectForm, basic auth", () => {
  it("tells the user what the app wants as the username and password, from its scheme", async () => {
    await openForm({
      slug: "zendesk",
      name: "Zendesk",
      scheme: { type: "basic", usernameHint: ZENDESK_USERNAME, passwordHint: "A Zendesk API token" },
    });

    expect(screen.getByTestId("byo-username")).toHaveAccessibleDescription(ZENDESK_USERNAME);
    expect(screen.getByTestId("byo-password")).toHaveAccessibleDescription("A Zendesk API token");
  });

  it("shows no hint when the scheme carries none", async () => {
    await openForm({ slug: "acme", name: "Acme", scheme: { type: "basic" } });

    expect(screen.getByTestId("byo-username")).not.toHaveAttribute("aria-describedby");
    expect(screen.getByTestId("byo-password")).not.toHaveAttribute("aria-describedby");
  });
});

describe("ByoConnectForm, an API key", () => {
  const key = (slug: string, name: string): ByoApp => ({
    slug,
    name,
    scheme: { type: "apiKey", in: "header", name: "Authorization", prefix: "Bearer " },
  });

  it("says where Buffer's is made and what it has to be allowed, with and without pictures", async () => {
    await openForm(key("buffer", "Buffer"));
    const field = screen.getByLabelText("API key");
    expect(field).toHaveAccessibleDescription(
      "In Buffer: Settings → API → create a key. Tick account:read, posts:write, assets:read and assets:write; the last two are for pictures. Pick the longest time; after it the key stops working.",
    );
    expect(screen.queryByText(/Sent as the/)).not.toBeInTheDocument();
  });

  it.each([
    ["claude", "Claude", "platform.claude.com/keys/api-keys", /You need credit there first: .+ comes with Claude Max, Ultra or Team\.$/],
    ["openai", "OpenAI", "platform.openai.com/api-keys", /You need credit there first: .+ comes with ChatGPT Pro or Business\.$/],
    ["gemini", "Google Gemini", "aistudio.google.com/apikey", /free up to a limit; for the others, set up billing there\.$/],
    ["mistral", "Mistral", "console.mistral.ai/api-keys", /only with a paid Mistral plan, or with credit and pay-as-you-go switched on there\.$/],
  ])("links to where the key of %s is made, and says what it needs before it answers", async (slug, name, address, paid) => {
    await openForm(key(slug, name));
    expect(screen.getByRole("link", { name: address })).toHaveAttribute("href", `https://${address}`);
    expect(screen.getByLabelText("API key")).toHaveAccessibleDescription(paid);
    expect(screen.queryByText(/Sent as the/)).not.toBeInTheDocument();
  });

  it("says how it is sent where nothing more is known of it", async () => {
    await openForm(key("acme", "Acme"));
    expect(screen.getByLabelText("API key")).not.toHaveAttribute("aria-describedby");
    expect(screen.getByText(/Sent as the/)).toBeInTheDocument();
  });
});

describe("ByoConnectForm, a token made in the app", () => {
  const app = (slug: string, name: string): ByoApp => ({ slug, name, scheme: { type: "oauth2", scopes: [] } });

  it.each([
    { slug: "asana", name: "Asana", label: "Personal access token", where: /View developer console → Create new token/ },
    { slug: "todoist", name: "Todoist", label: "API token", where: /Developer → Copy API token/ },
  ])("$name asks for one, says where it is made, and connects with it", async ({ slug, name, label, where }) => {
    await openForm(app(slug, name));
    const field = screen.getByLabelText(label);
    expect(field).toHaveAccessibleDescription(where);
    expect(field).toHaveAccessibleDescription(/Steps that need a one-click account say so/);
    expect(screen.queryByTestId("byo-client-id")).not.toBeInTheDocument();

    await userEvent.type(field, " made-up-token ");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(testConnection).toHaveBeenCalledWith("c1"));
    expect(createTokenConnection).toHaveBeenLastCalledWith({
      provider: slug,
      credential: { value: "made-up-token" },
      display_name: undefined,
    });
  });

  it("stands behind the sign-in where the operator has set one up, one Connect at a time", async () => {
    await openForm(app("asana", "Asana"), ["asana"]);
    const connects = () => screen.getAllByRole("button", { name: /^Connect/ }).map((button) => button.textContent);
    expect(connects()).toEqual(["Connect with Asana"]);
    expect(screen.queryByTestId("byo-token")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Paste a token instead" }));
    expect(screen.getByTestId("byo-token")).toBeVisible();
    expect(connects()).toEqual(["Connect"]);

    await userEvent.click(screen.getByRole("button", { name: "Use your own OAuth app →" }));
    expect(screen.getByTestId("byo-client-id")).toBeVisible();
    expect(connects()).toEqual(["Connect"]);

    await userEvent.click(screen.getByRole("button", { name: "Sign in with Asana instead" }));
    expect(connects()).toEqual(["Connect with Asana"]);
  });

  it("gives way to your own OAuth app and comes back, one Connect at a time", async () => {
    await openForm(app("asana", "Asana"));
    await userEvent.click(screen.getByRole("button", { name: "Use your own OAuth app →" }));
    expect(screen.getByTestId("byo-client-id")).toBeVisible();
    expect(screen.queryByTestId("byo-token")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Connect" })).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Paste a token instead" }));
    expect(screen.getByTestId("byo-token")).toBeVisible();
    expect(screen.queryByTestId("byo-client-id")).not.toBeInTheDocument();
  });

  it("says why a sign-in through your own OAuth app failed", async () => {
    connectByoOAuth.mockResolvedValue({ ok: false, reason: "cancelled", message: "The app is unknown" });
    await openForm(app("asana", "Asana"), ["asana"]);
    await userEvent.click(screen.getByRole("button", { name: "Connect with Asana" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't connect Asana" + "The app is unknown");
  });

  it("is not offered where an app only takes a sign-in", async () => {
    await openForm(app("salesforce", "Salesforce"));
    expect(screen.getByTestId("byo-client-id")).toBeVisible();
    expect(screen.queryByTestId("byo-token")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Paste a token instead" })).not.toBeInTheDocument();
  });
});

describe("ByoConnectForm, once a key is saved", () => {
  const HUBSPOT: ByoApp = {
    slug: "hubspot",
    name: "HubSpot",
    scheme: { type: "apiKey", in: "header", name: "Authorization", prefix: "Bearer " },
  };
  const said = () => screen.queryByTestId("byo-outcome")?.textContent;
  const toasts = () => useToasts.getState().toasts;

  beforeEach(() => useToasts.setState({ toasts: [] }));

  async function connect(check: () => Promise<ConnectionTestResult>) {
    testConnection.mockImplementationOnce(check);
    const onConnected = vi.fn();
    render(<ByoConnectForm apps={[HUBSPOT]} envProviders={new Set()} connections={[]} settled={new Set()} onConnected={onConnected} />);
    await userEvent.click(screen.getByTestId("byo-app-hubspot"));
    await userEvent.type(screen.getByTestId("byo-token"), "made-up-key");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    return onConnected;
  }

  it("saves it on Enter in the field once something is in it, and keeps the focus there", async () => {
    render(<ByoConnectForm apps={[HUBSPOT]} envProviders={new Set()} connections={[]} settled={new Set()} onConnected={vi.fn()} />);
    await userEvent.click(screen.getByTestId("byo-app-hubspot"));
    await userEvent.keyboard("{Enter}");
    expect(createTokenConnection).not.toHaveBeenCalled();

    await userEvent.keyboard("made-up-key{Enter}");
    expect(await screen.findByRole("status")).toHaveTextContent("Connected HubSpot");
    expect(createTokenConnection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: "hubspot" }));
    expect(screen.getByTestId("byo-token")).toHaveFocus();
  });

  it("keeps the focus on Connect while it is checked and once its field is empty again, and takes no second press", async () => {
    const answer = Promise.withResolvers<ConnectionTestResult>();
    await connect(() => answer.promise);
    const button = await screen.findByRole("button", { name: "Connecting…" });
    expect(button).toHaveFocus();
    await userEvent.click(button);
    await act(async () => answer.resolve({ ok: true, status: "active" }));
    const again = screen.getByRole("button", { name: "Connect" });
    // jsdom keeps the focus on a natively disabled button, a browser does not.
    expect(again).toBeEnabled();
    expect(again).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(createTokenConnection).toHaveBeenCalledTimes(1);
  });

  it("lists it at once, and calls it connected only once its check found nothing", async () => {
    const answer = Promise.withResolvers<ConnectionTestResult>();
    const onConnected = await connect(() => answer.promise);
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(said()).toBeUndefined();

    await act(async () => answer.resolve({ ok: true, status: "active", detail: "The app accepts this key." }));
    expect(screen.getByRole("status")).toHaveTextContent(/^Connected HubSpot$/);
    expect(screen.getByTestId("byo-token")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Connect" })).toHaveAttribute("aria-disabled", "true");
    expect(toasts()).toEqual([]);
  });

  it.each([
    {
      what: "the app refuses it",
      status: "failed",
      role: "alert",
      text: "HubSpot is saved, but doesn't work" + "Why. It takes this one's place.",
    },
    { what: "the check settled nothing", status: "active", role: "status", text: "HubSpot is saved" + "Why." },
  ])("doesn't call it connected when $what, and has the list say why", async ({ status, role, text }) => {
    const onConnected = await connect(async () => ({ ok: false, status, detail: "Why." }));
    expect((await screen.findByRole(role)).textContent).toBe(text);
    expect(onConnected).toHaveBeenCalledTimes(2);
    expect(toasts()).toEqual([]);
  });

  it("says it is saved but not checked when the check itself fails", async () => {
    await connect(() => Promise.reject(new Error("offline")));
    expect(await screen.findByRole("status")).toHaveTextContent(/^HubSpot is savedIt couldn't be checked just now/);
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
  });
});
