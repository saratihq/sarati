import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readTemplates } from './template-files';

const workflow = { nodes: [{ id: 't', node_type: 'orchestr:trigger', parameters: {} }], edges: [] };
const manifest = {
  title: 'A template',
  outcome: 'Does a thing.',
  categories: ['start-here'],
  shows: 'Something.',
  how_to_change: [],
  setup: [],
  revision: 1,
};
const verification = {
  revision: 1,
  commit: 'abc1234',
  verified_at: '2026-11-29',
  checks: [{ check: 'ran', observed: 'it ran' }],
  snapshot: workflow,
};

describe('readTemplates — template directories as templates', () => {
  let root = '';
  const write = (slug: string, files: Record<string, unknown>): void => {
    mkdirSync(join(root, slug), { recursive: true });
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(join(root, slug, name), typeof body === 'string' ? body : JSON.stringify(body));
    }
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'templates-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('reads a directory per template, its slug the directory name, in slug order', () => {
    write('b-template', {
      'workflow.json': workflow,
      'template.json': manifest,
      'verification.json': verification,
    });
    write('a-template', {
      'workflow.json': workflow,
      'template.json': manifest,
      'verification.json': verification,
    });
    const { templates, problems } = readTemplates(root);
    expect(problems).toEqual([]);
    expect(templates.map((t) => t.slug)).toEqual(['a-template', 'b-template']);
  });

  it('names a problem for each directory it cannot read, and still reads the rest', () => {
    write('good', {
      'workflow.json': workflow,
      'template.json': manifest,
      'verification.json': verification,
    });
    write('Not_A_Slug', {
      'workflow.json': workflow,
      'template.json': manifest,
      'verification.json': verification,
    });
    write('bad-category', {
      'workflow.json': workflow,
      'template.json': { ...manifest, categories: ['nonsense'] },
      'verification.json': verification,
    });
    write('stale-proof', {
      'workflow.json': workflow,
      'template.json': { ...manifest, revision: 2 },
      'verification.json': verification,
    });
    write('no-proof', { 'workflow.json': workflow, 'template.json': manifest });
    write('broken-json', {
      'workflow.json': '{',
      'template.json': manifest,
      'verification.json': verification,
    });
    const { templates, problems } = readTemplates(root);
    expect(templates.map((t) => t.slug)).toEqual(['good']);
    expect(problems.map((p) => p.split(':')[0])).toEqual([
      'Not_A_Slug',
      'bad-category',
      'broken-json',
      'no-proof',
      'stale-proof',
    ]);
  });

  it('reads nothing where the build carries no templates', () => {
    expect(readTemplates(null)).toEqual({ templates: [], problems: [] });
    expect(readTemplates(join(root, 'missing'))).toEqual({ templates: [], problems: [] });
  });
});
