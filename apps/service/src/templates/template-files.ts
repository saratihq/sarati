import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { errorMessage } from '../common/error-message';
import { isRecord } from '../common/json-util';
import { TEMPLATE_SLUG } from './template-slug';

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

const setupNote = z.object({
  node_id: z.string().min(1),
  field: z.string().min(1),
  note: z.string().min(1),
  /** The field is left blank and must be filled before the template can be saved. */
  blocks_save: z.boolean(),
  /** The Google Sheet a press on “Make a sheet for me” creates for this field: its headings, and example rows under them. */
  make: z
    .object({
      title: z.string().min(1).max(100),
      columns: z.array(z.string().min(1)).min(1).max(26),
      rows: z.array(z.array(z.string())).max(20).optional(),
    })
    .optional(),
});

const where = z.object({
  /** The step whose field says where; the line's own step without it. */
  node_id: z.string().min(1).optional(),
  field: z.string().min(1),
  /** What to say while that field is empty or names nothing. */
  unnamed: z.string().min(1),
});

const sentence = z.object({
  /** `{where}` in it stands for what `where` finds. */
  says: z.string().min(1).max(160),
  where: where.optional(),
});

const firstRun = z.object({
  /** What `{{trigger…}}` holds in Run and Dry run. */
  start: z.record(z.string(), z.unknown()).optional(),
  begins: sentence.optional(),
  /** One line per thing it writes or spends, in the order it happens; `did` says the same once it is done. */
  does: z.array(sentence.extend({ node_id: z.string().min(1), did: sentence.optional() })).min(1),
  later: z.string().min(1).max(160).optional(),
  /** What a run came to: the text a step returned under `field`, or `says` where it returned none. */
  result: z
    .object({
      says: z.string().min(1).max(160),
      from: z.object({ node_id: z.string().min(1), field: z.string().min(1) }).optional(),
    })
    .optional(),
  /** What comes after that, told until the workflow is published; `opens` is a button to a step, for as long as `field` holds what the template put there. */
  next: z
    .object({
      says: z.string().min(1).max(160).optional(),
      /** What is left to do once it is published, told instead of `says` from then on. */
      live: z.string().min(1).max(160).optional(),
      opens: z
        .object({
          node_id: z.string().min(1),
          field: z.string().min(1).optional(),
          label: z.string().min(1).max(40),
        })
        .optional(),
    })
    .refine(({ says, opens }) => says || opens, 'next says nothing and opens nothing')
    .optional(),
});

const manifest = z.object({
  title: z.string().min(1).max(80),
  outcome: z.string().min(1).max(160),
  categories: z.array(z.enum(TEMPLATE_CATEGORIES)).min(1),
  shows: z.string().min(1),
  how_to_change: z.array(z.string().min(1)),
  setup: z.array(setupNote),
  /** Its line on an empty dashboard and canvas: where it stands among them, and the step type whose icon it has. */
  line: z.object({ place: z.number().int().min(1), icon: z.string().min(1) }).optional(),
  /** What its first real Run says before it starts, and what it starts with. */
  first_run: firstRun.optional(),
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
/** What a template's first real Run says before it starts, and what it starts with. */
export type FirstRun = z.infer<typeof firstRun>;
/** What a template says about itself (`template.json`). */
export type TemplateManifest = z.infer<typeof manifest>;
/** The live run that verified a template's revision (`verification.json`). */
export type TemplateVerification = z.infer<typeof verification>;

/** A template as read from its directory. */
export interface LoadedTemplate {
  slug: string;
  workflow: Record<string, unknown>;
  manifest: TemplateManifest;
  /** Null until it has run with real accounts; a release ships none like that. */
  verification: TemplateVerification | null;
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
  const verified = readVerification(root, slug, parsedManifest.data.revision);
  const nodes = workflow.nodes.filter(isRecord);
  const { line, first_run, setup } = parsedManifest.data;
  if (line && !nodes.some((node) => node.node_type === line.icon)) {
    throw new Error(`template.json: line.icon is '${line.icon}', which no step is`);
  }
  for (const note of setup) if (note.make) checkMade(note.make, note, nodes);
  if (first_run) checkFirstRun(first_run, nodes);
  return { slug, workflow, manifest: parsedManifest.data, verification: verified };
}

function readVerification(root: string, slug: string, revision: number): TemplateVerification | null {
  if (!existsSync(join(root, slug, 'verification.json'))) return null;
  const parsed = verification.safeParse(readJson(root, slug, 'verification.json'));
  if (!parsed.success) throw new Error(`verification.json: ${parsed.error.message}`);
  if (parsed.data.revision !== revision) {
    throw new Error('verification.json verifies another revision than template.json names');
  }
  return parsed.data;
}

type Step = Record<string, unknown>;
type Line = FirstRun['does'][number];

const stepOf = (nodes: Step[], id: string | undefined): Step | undefined =>
  nodes.find((node) => node.id === id);

function hasField(step: Step | undefined, field: string): boolean {
  return isRecord(step?.parameters) && field in step.parameters;
}

function checkMade(
  { title, columns, rows = [] }: NonNullable<SetupNote['make']>,
  { node_id, field }: SetupNote,
  nodes: Step[],
): void {
  const about = `template.json: setup's sheet “${title}”`;
  const type = stepOf(nodes, node_id)?.node_type;
  if (field !== 'spreadsheetId' || typeof type !== 'string' || !type.startsWith('sheets.')) {
    throw new Error(`${about} is made for '${field}' in '${node_id}', which doesn't hold a Google Sheet`);
  }
  if (rows.some((row) => row.length > columns.length)) {
    throw new Error(`${about} has a row with more cells than it has columns`);
  }
}

function checkFirstRun({ begins, does, result, next }: FirstRun, nodes: Step[]): void {
  if (begins) checkSentence(begins, undefined, nodes);
  for (const line of does) {
    checkStep(line.node_id, `“${line.says}”`, nodes);
    checkSentence(line, line.node_id, nodes);
    if (line.did) checkSentence(line.did, line.node_id, nodes);
  }
  if (result?.from) checkStep(result.from.node_id, `“${result.says}”`, nodes);
  if (!next?.opens) return;
  const { node_id, field, label } = next.opens;
  checkStep(node_id, `“${label}”`, nodes);
  if (field) checkField(node_id, field, `“${label}”`, nodes);
}

function checkStep(id: string, said: string, nodes: Step[]): void {
  if (stepOf(nodes, id)) return;
  throw new Error(`template.json: first_run's ${said} is about '${id}', which isn't a step`);
}

function checkField(id: string | undefined, field: string, said: string, nodes: Step[]): void {
  if (hasField(stepOf(nodes, id), field)) return;
  throw new Error(
    `template.json: first_run's ${said} looks for '${field}' in '${id}', which has no such field`,
  );
}

function checkSentence(
  { says, where }: Pick<Line, 'says' | 'where'>,
  id: string | undefined,
  nodes: Step[],
): void {
  if (says.includes('{where}') !== (where !== undefined)) {
    throw new Error(
      `template.json: first_run's “${says}” has {where} without a where, or a where without {where}`,
    );
  }
  if (where) checkField(where.node_id ?? id, where.field, `“${says}”`, nodes);
}

function readJson(root: string, slug: string, file: string): unknown {
  return JSON.parse(readFileSync(join(root, slug, file), 'utf8'));
}
