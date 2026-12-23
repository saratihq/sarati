import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import ByoConnectForm from "@/components/ByoConnectForm";
import type { ByoApp } from "@/lib/byoConnect";

vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
const { createTokenConnection, testConnection } = vi.hoisted(() => ({
  createTokenConnection: vi.fn(async () => ({ id: "c1" })),
  testConnection: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/api/client", () => ({ createTokenConnection, testConnection }));

const ZENDESK_USERNAME = "{email}/token — your Zendesk email followed by /token, e.g. me@acme.com/token";

async function openForm(app: ByoApp, envProviders: string[] = []): Promise<void> {
  render(<ByoConnectForm apps={[app]} envProviders={new Set(envProviders)} onConnected={vi.fn()} />);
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

  it("is not offered where an app only takes a sign-in", async () => {
    await openForm(app("salesforce", "Salesforce"));
    expect(screen.getByTestId("byo-client-id")).toBeVisible();
    expect(screen.queryByTestId("byo-token")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Paste a token instead" })).not.toBeInTheDocument();
  });
});
