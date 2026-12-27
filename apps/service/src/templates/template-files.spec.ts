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
    write('broken-proof', {
      'workflow.json': workflow,
      'template.json': manifest,
      'verification.json': { ...verification, checks: [] },
    });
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
      'broken-proof',
      'stale-proof',
    ]);
  });

  it('reads one without a verification.json as not verified', () => {
    write('no-proof', { 'workflow.json': workflow, 'template.json': manifest });
    const { templates, problems } = readTemplates(root);
    expect({ problems, proofs: templates.map((t) => t.verification) }).toEqual({
      problems: [],
      proofs: [null],
    });
  });

  describe('a line and a first Run', () => {
    const relay = {
      nodes: [
        { id: 't', node_type: 'orchestr:webhook', parameters: {} },
        { id: 'post', node_type: 'slack.send_channel_message', parameters: { channel: '' } },
        { id: 'fields', node_type: 'text.concat', parameters: { separator: '' } },
      ],
      edges: [],
    };
    const does = [
      {
        node_id: 'post',
        says: 'Sends a message to {where}',
        where: { field: 'channel', unnamed: 'the channel you picked' },
      },
    ];
    const problemWith = (more: Record<string, unknown>): string | undefined => {
      write('relay', {
        'workflow.json': relay,
        'template.json': { ...manifest, ...more },
        'verification.json': verification,
      });
      return readTemplates(root).problems[0];
    };

    it('are read as written', () => {
      const first_run = {
        start: { name: 'Sara Khan' },
        begins: {
          says: 'Starts in {where}.',
          where: { node_id: 'fields', field: 'separator', unnamed: 'your tab' },
        },
        does: [...does, { node_id: 'fields', says: 'Joins them' }],
        later: 'Real ones come in once you publish.',
      };
      const line = { place: 1, icon: 'slack.send_channel_message' };
      expect(problemWith({ line, first_run })).toBeUndefined();
      expect(readTemplates(root).templates[0]!.manifest).toMatchObject({ line, first_run });
    });

    it.each<[string, Record<string, unknown>, RegExp]>([
      ['an icon of a step it lacks', { line: { place: 1, icon: 'gmail.send_email' } }, /no step is/],
      [
        'a line about a step it lacks',
        { first_run: { does: [{ node_id: 'gone', says: 'Writes' }] } },
        /isn't a step/,
      ],
      [
        '{where} with nothing to find it by',
        { first_run: { does: [{ node_id: 'post', says: 'Sends to {where}' }] } },
        /without a where/,
      ],
      [
        'a where its words never use',
        { first_run: { does: [{ ...does[0], says: 'Sends a message' }] } },
        /without \{where\}/,
      ],
      [
        'a field its step lacks',
        { first_run: { does: [{ ...does[0], where: { field: 'room', unnamed: 'a room' } }] } },
        /no such field/,
      ],
      [
        'a beginning that names no step to look in',
        { first_run: { begins: { says: 'In {where}', where: { field: 'channel', unnamed: 'one' } }, does } },
        /no such field/,
      ],
    ])('refuse %s', (_what, more, said) => {
      expect(problemWith(more)).toMatch(said);
    });
  });

  it('reads nothing where the build carries no templates', () => {
    expect(readTemplates(null)).toEqual({ templates: [], problems: [] });
    expect(readTemplates(join(root, 'missing'))).toEqual({ templates: [], problems: [] });
  });
});
