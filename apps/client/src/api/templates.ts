// The template gallery: what ships with this instance's release, and whether the caller's workspace can use each.
import { request } from "./client";

/** Which accounts for an app serve a template: only one-click ones, only ones with their own credentials, or either. */
export type TemplateAccountKind = "one_click" | "own_credentials" | "either";

/** Why this workspace can't use a template yet; the gallery flags these, never hides the template. */
export type TemplateBlocker = "trigger_not_offered" | "needs_one_click" | "needs_public_url" | "needs_webhook_secret";

/** An app a template runs as, and which of its accounts serve it. */
export interface TemplateApp {
  app: string;
  account: TemplateAccountKind;
  node_ids: string[];
}

/** A template as the gallery lists it. */
export interface TemplateSummary {
  slug: string;
  title: string;
  outcome: string;
  categories: string[];
  shows: string;
  revision: number;
  verified_at: string;
  trigger: { type: string; kind: string | null } | null;
  apps: TemplateApp[];
  ai_providers: string[];
  needs_public_url: boolean;
  needs_one_click: boolean;
  needs_webhook_secret: boolean;
  available: boolean;
  blocked_by: TemplateBlocker[];
  node_types: string[];
}

/** A blank field the person fills in. */
export interface TemplateSetupNote {
  node_id: string;
  field: string;
  note: string;
  blocks_save: boolean;
}

/** A template's page: its summary, its document, and how to set it up. */
export interface TemplateDetail extends TemplateSummary {
  workflow: Record<string, unknown>;
  setup: TemplateSetupNote[];
  how_to_change: string[];
  checks: Array<{ check: string; observed: string }>;
  verified_commit: string;
}

export function listTemplates(): Promise<{ templates: TemplateSummary[] }> {
  return request("/templates");
}

export function getTemplate(slug: string): Promise<TemplateDetail> {
  return request(`/templates/${encodeURIComponent(slug)}`);
}

/** The example's document, for an unsaved canvas, and the caller's own once they saved one; asking makes nothing. */
export function getExample(): Promise<{ workflow: Record<string, unknown>; workflow_id: string | null }> {
  return request("/templates/example");
}

/** Saves the example as the caller's own, in their personal workspace: made on the first ask, the same one after that. */
export function saveExample(): Promise<{ workflow_id: string }> {
  return request("/templates/example", { method: "POST" });
}

/** What a blocker asks of whoever runs this instance, in a sentence. */
export const BLOCKER_COPY: Record<TemplateBlocker, string> = {
  trigger_not_offered: "This instance doesn't offer its trigger.",
  needs_one_click: "It needs one-click accounts, which an admin turns on by adding a Composio key in Settings.",
  needs_public_url: "Its trigger receives deliveries from outside apps, and this instance has no public URL.",
  needs_webhook_secret: "One-click app events can't be verified until an admin sets the Composio webhook secret in Settings.",
};
