import { join, relative } from 'node:path';

import ts from 'typescript';

const SERVICE = join(__dirname, '..', '..');
const SRC = join(SERVICE, 'src');

/** The one cut, and cuts of a text that never holds an emoji. */
const ALLOWED: Record<string, string> = {
  'src/common/whole-json.ts: text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)': 'cutText',
  'src/api-keys/api-keys.service.ts: plaintext.slice(0, 12)': 'a key Sarati makes',
  'src/auth/local/pwned-passwords.ts: digest.slice(0, 5)': 'a hash',
  'src/database/ids.ts: hex.slice(0, 8)': 'a hash',
  'src/sub-workflow/sub-workflow-runner.service.ts: digest.slice(0, 32)': 'a hash',
  "src/tracing/on/filter.ts: createHash('sha256').update(value.toLowerCase()).digest('hex').slice(0, 16)":
    'a hash',
  'src/tracing/on/runs.ts: hash.slice(0, 32)': 'a hash',
  'src/platform/composio-usage.service.ts: details.resets_at.slice(0, 10)': 'a date',
  'src/compiler/compile-ir-dag.ts: wanted.slice(0, MODEL_TOOL_NAME_MAX - suffix.length)':
    'a tool name, letters and digits',
};

const CUTS = new Set(['slice', 'substring', 'substr']);
const FINDS = new Set(['indexOf', 'lastIndexOf', 'search']);
const PLACES = new Set(['index', 'start', 'end', 'length']);

/** Every place in `src` that cuts a text to a length, so that it could end inside an emoji: `cutText` never does. */
function cuts(): string[] {
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(join(SERVICE, 'tsconfig.json'), (path) => ts.sys.readFile(path)).config,
    ts.sys,
    SERVICE,
  );
  const roots = config.fileNames.filter((file) => file.startsWith(SRC) && !file.endsWith('.spec.ts'));
  const program = ts.createProgram(roots, config.options);
  const checker = program.getTypeChecker();
  const isText = (node: ts.Expression): boolean =>
    checker.getNonNullableType(
      checker.getBaseConstraintOfType(checker.getTypeAtLocation(node)) ?? checker.getTypeAtLocation(node),
    ).flags & ts.TypeFlags.StringLike
      ? true
      : false;
  const found: string[] = [];
  for (const root of roots) {
    const file = program.getSourceFile(root)!;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const { name, expression } = node.expression;
        const [from, to] = node.arguments;
        if (
          CUTS.has(name.text) &&
          to &&
          from?.getText() === '0' &&
          isText(expression) &&
          !isPlace(to, checker)
        )
          found.push(`${relative(SERVICE, root)}: ${node.getText().replace(/\s+/g, ' ')}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return found;
}

// A place found in the text itself, or counted from its end once that is known: `text.indexOf(':')`, a local that holds one, `match.index`, `-1`.
function isPlace(to: ts.Expression, checker: ts.TypeChecker): boolean {
  if (ts.isBinaryExpression(to)) return isPlace(to.left, checker);
  if (ts.isPrefixUnaryExpression(to)) return to.operator === ts.SyntaxKind.MinusToken;
  if (ts.isPropertyAccessExpression(to)) return PLACES.has(to.name.text);
  if (ts.isCallExpression(to))
    return ts.isPropertyAccessExpression(to.expression) && FINDS.has(to.expression.name.text);
  if (!ts.isIdentifier(to)) return false;
  const declared = checker.getSymbolAtLocation(to)?.valueDeclaration;
  if (!declared || !ts.isVariableDeclaration(declared) || !declared.initializer) return false;
  return isPlace(declared.initializer, checker) || ts.isConditionalExpression(declared.initializer);
}

describe('text cut to a length (constitution #36)', () => {
  it('is cut by cutText alone, which never ends inside an emoji', () => {
    expect(cuts().filter((cut) => !(cut in ALLOWED))).toEqual([]);
  });
});
