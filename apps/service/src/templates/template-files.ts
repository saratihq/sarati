import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { errorMessage } from '../common/error-message';
import { isRecord } from '../common/json-util';

/** The fixed categories a template is filed under. */
export const TEMPLATE_CATEGORIES = [
  'start-here',
  'ai-agents',
  'engineering',
  'it-ops',
  'support',
  'sales',
  'marketing',
  'commerce',
  'finance',
  'hr',
  'productivity',
  'data',
  'approvals',
  'ml',
] as const;

/** A template's directory name, which is its slug and the address articles link to. */
export const TEMPLATE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const setupNote = z.object({
  node_id: z.string().min(1),
  field: z.string().min(1),
  note: z.string().min(1),
  /** The field is left blank and must be filled before the template can be saved. */
  blocks_save: z.boolean(),
});

const manifest = z.object({
  title: z.string().min(1).max(80),
  outcome: z.string().min(1).max(160),
  categories: z.array(z.enum(TEMPLATE_CATEGORIES)).min(1),
  shows: z.string().min(1),
  how_to_change: z.array(z.string().min(1)),
  setup: z.array(setupNote),
  revision: z.number().int().min(1),
});

const verification = z.object({
  revision: z.number().int().min(1),
  commit: z.string().regex(/^[0-9a-f]{7,40}$/),
  verified_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  checks: z.array(z.object({ check: z.string().min(1), observed: z.string().min(1) })).min(1),
  snapshot: z.record(z.string(), z.unknown()),
});

/** A blank field the person fills in, and what to put there. */
export type SetupNote = z.infer<typeof setupNote>;
/** What a template says about itself (`template.json`). */
export type TemplateManifest = z.infer<typeof manifest>;
/** The live run that verified a template's revision (`verification.json`). */
export type TemplateVerification = z.infer<typeof verification>;

/** A template as read from its directory. */
export interface LoadedTemplate {
  slug: string;
  workflow: Record<string, unknown>;
  manifest: TemplateManifest;
  verification: TemplateVerification;
}

/** The templates under `root`, one directory each, and a problem for every directory that can't be read as one. */
export function readTemplates(root: string | null): { templates: LoadedTemplate[]; problems: string[] } {
  if (!root || !existsSync(root)) return { templates: [], problems: [] };
  const templates: LoadedTemplate[] = [];
  const problems: string[] = [];
  const slugs = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const slug of slugs) {
    try {
      templates.push(readTemplate(root, slug));
    } catch (err) {
      problems.push(`${slug}: ${errorMessage(err)}`);
    }
  }
  return { templates, problems };
}

function readTemplate(root: string, slug: string): LoadedTemplate {
  if (!TEMPLATE_SLUG.test(slug)) throw new Error('the directory name is not a slug');
  const workflow = readJson(root, slug, 'workflow.json');
  if (!isRecord(workflow) || !Array.isArray(workflow.nodes)) {
    throw new Error('workflow.json is not a document');
  }
  const parsedManifest = manifest.safeParse(readJson(root, slug, 'template.json'));
  if (!parsedManifest.success) throw new Error(`template.json: ${parsedManifest.error.message}`);
  const parsedVerification = verification.safeParse(readJson(root, slug, 'verification.json'));
  if (!parsedVerification.success) throw new Error(`verification.json: ${parsedVerification.error.message}`);
  if (parsedVerification.data.revision !== parsedManifest.data.revision) {
    throw new Error('verification.json verifies another revision than template.json names');
  }
  return { slug, workflow, manifest: parsedManifest.data, verification: parsedVerification.data };
}

function readJson(root: string, slug: string, file: string): unknown {
  return JSON.parse(readFileSync(join(root, slug, file), 'utf8'));
}
