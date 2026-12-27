// ─── Environments API (— one pool, curated named environments) ───
// Environments are curation layers over the flat connection pool: one slot per app, filled by *assigning*
// a pool connection. Slots are references — assignment never moves the connection.

import { answerTo, ApiError, type Connection, isGone } from "./client";

/** One assigned slot on an environment: the account `app` resolves to at run time. */
export interface EnvironmentSlot {
  app: string;
  connection_id: string;
  /** Human label of the assigned account (display name or provider fallback). */
  account_label: string;
  /** Whose pool the connection lives in (curation is by reference, not transfer). */
  owner_user_id: string;
  /** The owning member's email — "whose account fills this slot". */
  owner_label: string | null;
  /** Connection health — same vocabulary as the pool list. */
  status: NonNullable<Connection["status"]>;
  /** As the pool list's: why it isn't active, or what its last check left open. */
  status_reason: string | null;
  /** As the pool list's: false where nobody can say whether it works. */
  checkable?: boolean;
  /** As the pool list's: true where a test could tell and none has been made. */
  never_checked?: boolean;
  /** Made with a pasted key, which its owner can replace where it is. */
  pasted_key?: boolean;
  connected_at: string | null;
}

export interface Environment {
  id: string;
  name: string;
  /** prod is permanent: never renameable, never deletable (the service 409s). */
  is_prod: boolean;
  slots: EnvironmentSlot[];
  /** Version pointers currently aimed at this environment. */
  pointer_count: number;
  /** Triggers scoped to this environment. */
  trigger_count: number;
}

/** An environment slot holding a connection — GET /connections/:id/references. */
export interface ConnectionReference {
  environment_id: string;
  environment: string;
  /** The workspace the environment is in; `Personal` for a person's own. */
  workspace: string;
  workflows_affected: number;
}

/** What uses a connection: each environment with its live workflows that have a step or trigger of its app. */
export interface ConnectionUse {
  references: Array<ConnectionReference & { workflows: Array<{ id: string; name: string }> }>;
  /** How many more there are, in workspaces this person can't open. */
  unlisted: number;
}

/** A connection delete 409 — carries the referencing env slots so the caller can warn and retry with force. */
export class ConnectionInUseError extends ApiError {
  readonly references: ConnectionReference[];
  constructor(message: string, references: ConnectionReference[]) {
    super(message, 409);
    this.name = "ConnectionInUseError";
    this.references = references;
  }
}

/** An incoming-webhook or chat trigger whose URL a rename moves — a sender was given it by hand. */
export interface UrlChange {
  workflow_id: string;
  workflow_name: string;
  trigger: "webhook" | "chat";
  /** Service-relative intake path before the rename. */
  from: string;
  /** Service-relative intake path after it. */
  to: string;
}

/** A rename 409 — carries the trigger URLs it would move so the caller can confirm and retry. */
export class RenameMovesUrlsError extends ApiError {
  readonly changes: UrlChange[];
  constructor(message: string, changes: UrlChange[]) {
    super(message, 409);
    this.name = "RenameMovesUrlsError";
    this.changes = changes;
  }
}

// Mirrors client.ts's request(), plus the parsed error bodies this surface needs (the 409 `references` and `url_changes` payloads).
async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await answerTo(path, options);
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => ({ detail: res.statusText }));
    throw toApiError(body, res.status);
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

function toApiError(body: unknown, status: number): ApiError {
  let message = `API error ${status}`;
  let references: ConnectionReference[] | null = null;
  let urlChanges: UrlChange[] | null = null;
  if (body && typeof body === "object") {
    const b = body as { detail?: unknown; message?: unknown; references?: unknown; url_changes?: unknown };
    if (Array.isArray(b.url_changes)) urlChanges = b.url_changes as UrlChange[];
    if (typeof b.detail === "string" && b.detail) message = b.detail;
    else if (typeof b.message === "string" && b.message) message = b.message;
    if (Array.isArray(b.references)) references = b.references as ConnectionReference[];
    // Some stacks nest the payload under detail: {detail: {references: [...]}}.
    else if (b.detail && typeof b.detail === "object" && Array.isArray((b.detail as { references?: unknown }).references)) {
      references = (b.detail as { references: ConnectionReference[] }).references;
    }
  }
  if (status === 409 && references) return new ConnectionInUseError(message, references);
  if (status === 409 && urlChanges) return new RenameMovesUrlsError(message, urlChanges);
  return new ApiError(message, status);
}

/** A workspace's environments: `orgId`'s when given, else the active workspace's. */
export async function listEnvironments(orgId?: string | null): Promise<{ environments: Environment[] }> {
  return request("/environments", orgId ? { headers: { "X-Org-Id": orgId } } : undefined);
}

export async function createEnvironment(name: string): Promise<void> {
  await request("/environments", { method: "POST", body: JSON.stringify({ name }) });
}

/** Rename an environment. 409 on prod or while a webhook there was registered with an account that isn't active, and RenameMovesUrlsError until `confirmed` holds every hand-given URL it moves. */
export async function renameEnvironment(id: string, name: string, confirmed?: UrlChange[]): Promise<void> {
  const body = confirmed
    ? { name, confirm_url_changes: confirmed.map(({ workflow_id, trigger, from, to }) => ({ workflow_id, trigger, from, to })) }
    : { name };
  await request(`/environments/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) });
}

/** Delete an environment — a guarded cascade. 409 on prod. */
export async function deleteEnvironment(id: string): Promise<{ removed_pointers: number; unbound_triggers: number }> {
  return request(`/environments/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** A step or app trigger an environment's slots can't serve, as Publish's refusal names it. */
export interface SlotGap {
  node_id: string;
  node_name: string;
  app: string;
  reason: string | null;
}

/** The body Publish's 428 carries for the accounts an environment lacks. */
export interface SlotRefusal {
  code: string;
  detail: string;
  environment: string;
  apps: string[];
  steps: SlotGap[];
  triggers?: SlotGap[];
}

/** A variable a step reads that has no value in an environment; `exists` is whether the workspace has one of that name at all. */
export interface MissingVariable {
  name: string;
  node_id: string;
  node_name: string;
  exists: boolean;
}

/** An app whose account in an environment can't serve a version's steps, for one reason; `why` is the service's sentence for it. */
export interface AccountGap {
  app: string;
  reason: string;
  why: string;
}

/** A step as a message names it. */
export interface StepSaid {
  node_id: string;
  node_name: string;
}

/** The account an environment runs one app of a version as, or what could become it. */
export interface VersionAccount {
  app: string;
  /** What is set there; null for none. */
  slot: EnvironmentSlot | null;
  /** Why the version can't run there on that, in the service's sentence; null where it can. */
  why: string | null;
  /** Your own accounts that can run all of the version's steps and triggers of this app; none where you may not set one, or need not. */
  choices: Connection[];
  /** The one of them to start with; null where that is yours to say. */
  chosen: string | null;
  /** The steps name different accounts of this app, and an environment has one for it. */
  steps_differ: boolean;
  /** One of its triggers runs only on an account with its own credentials, which a one-click sign-in doesn't make. */
  own_credentials: boolean;
  /** How many other workflows there use the app, where what is set can't run this version. */
  other_workflows: number;
}

/** Whether an environment has the accounts and the variables a version needs to go live there. */
export interface EnvironmentReadiness {
  environment: { id: string; name: string };
  version_id: string;
  version_number: number;
  refusal: SlotRefusal | null;
  /** What `refusal` says, one app and reason at a time. */
  accounts_missing: AccountGap[];
  /** Each app the version needs an account for there, in the order its steps come. */
  accounts: VersionAccount[];
  /** Whether you may set the environment's accounts. */
  may_assign: boolean;
  /** The workspace has other people, whose workflows run on these accounts too. */
  shared: boolean;
  variables_missing: MissingVariable[];
  /** The Code steps that mention `$vars`: what they read is in none of the above. */
  code_steps_with_variables: StepSaid[];
}

/** Judges `versionId`, else the version Publish would release. */
export async function getEnvironmentReadiness(workflowId: string, environmentId: string, versionId?: string): Promise<EnvironmentReadiness> {
  const version = versionId ? `?${new URLSearchParams({ version_id: versionId }).toString()}` : "";
  return request(
    `/workflows/${encodeURIComponent(workflowId)}/environments/${encodeURIComponent(environmentId)}/readiness${version}`,
  );
}

/** Assign a pool connection into the (env, app) slot — replaces any current holder. */
export async function assignSlot(
  environmentId: string,
  app: string,
  connectionId: string,
): Promise<{ replaced_connection_id: string | null; also_in_environments: string[] }> {
  return request(`/environments/${encodeURIComponent(environmentId)}/slots/${encodeURIComponent(app)}`, {
    method: "PUT",
    body: JSON.stringify({ connection_id: connectionId }),
  });
}

/** Empty the (env, app) slot — scoped runs then fail honestly on that app (no Default fallback). */
export async function emptySlot(environmentId: string, app: string): Promise<void> {
  await request(`/environments/${encodeURIComponent(environmentId)}/slots/${encodeURIComponent(app)}`, {
    method: "DELETE",
  });
}

/** The environments and workflows that run as a connection — GET /connections/:id/references. */
export async function connectionUse(connectionId: string): Promise<ConnectionUse> {
  return request(`/connections/${encodeURIComponent(connectionId)}/references`);
}

/** Delete a pool connection, one already gone counting as deleted; throws ConnectionInUseError when env slots reference it — pass force to override. */
export async function deleteConnection(connectionId: string, force = false): Promise<void> {
  const qs = force ? "?force=true" : "";
  try {
    await request(`/connections/${encodeURIComponent(connectionId)}${qs}`, { method: "DELETE" });
  } catch (e) {
    if (!isGone(e)) throw e;
  }
}

/** Alias used by the promote/trigger surfaces. */
export type EnvironmentSummary = Environment;

/** Un-promote: drop this workflow's pointer for an environment. Allowed on prod — the workflow goes dark. */
export async function removeEnvPointer(
  workflowId: string,
  environmentId: string,
): Promise<{ removed: boolean; environment: string }> {
  return request(
    `/workflows/${encodeURIComponent(workflowId)}/pointers/${encodeURIComponent(environmentId)}`,
    { method: "DELETE" },
  );
}
