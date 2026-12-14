import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import ts from 'typescript';

/** VAULT CANARY (constitution row 29) — a log line never carries a person's address, a mail recipient, a provider subject or a second-factor or refresh secret, so a deleted account's survives in no log the instance writes. */
const ROOTS: Array<[string, string]> = [
  ['service', join(__dirname, '..')],
  ['agent', join(__dirname, '..', '..', '..', 'agent', 'src')],
];
const LOG_METHODS = new Set(['log', 'warn', 'error', 'debug', 'verbose', 'info', 'fatal']);
const IDENTIFYING =
  /email|clerk|\bsub\b|subject|recipient|\bto\b|totp|refresh|backup|second_?factor|otpauth|\bsecret\b|\bcodes?\b/i;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
  });
}

function isLogCall(call: ts.CallExpression): boolean {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || !LOG_METHODS.has(callee.name.text)) return false;
  const target = callee.expression.getText();
  return /(^|\.)logger$/i.test(target) || target === 'console' || target === 'Logger';
}

const isValue = (node: ts.Node): boolean =>
  ts.isIdentifier(node) ||
  ts.isPropertyAccessExpression(node) ||
  ts.isElementAccessExpression(node) ||
  ts.isCallExpression(node);

/** Each logged value that interpolates or concatenates something named like an address, a subject or a secret, as `file:line`. */
function identifyingLogLines(name: string, text: string): string[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const inArgument = (node: ts.Node): void => {
    const spliced =
      (ts.isTemplateSpan(node) && IDENTIFYING.test(node.expression.getText())) ||
      (ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
        [node.left, node.right].some((side) => isValue(side) && IDENTIFYING.test(side.getText())));
    if (spliced) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart());
      found.push(`${name}:${line + 1}`);
    }
    ts.forEachChild(node, inArgument);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isLogCall(node)) node.arguments.forEach(inArgument);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('log lines carry no address, provider subject or secret', () => {
  it.each(ROOTS)('in the %s sources', (_label, root) => {
    expect(
      sources(root).flatMap((path) => identifyingLogLines(relative(root, path), readFileSync(path, 'utf8'))),
    ).toEqual([]);
  });

  it('catches an interpolated or concatenated one, multi-line too, and passes an id', () => {
    const text = [
      'class A {',
      '  private readonly logger = new Logger(A.name);',
      '  f(user: { id: string; email: string }, clerkUserId: string) {',
      '    this.logger.warn(`signed in ${user.email}`);',
      "    this.logger.log(\n      'linked ' + clerkUserId,\n    );",
      '    console.error(`account ${user.id} deleted`);',
      '  }',
      '  g(message: { to: string; ref: string }, recipient: string) {',
      '    this.logger.warn(`could not email ${message.to}`);',
      "    this.logger.log('sent to ' + recipient);",
      '    this.logger.log(`sent invite ${message.ref}`);',
      '  }',
      '  h(step: { second_factor_token: string }, backupCode: string, started: { secret: string }, sent: { code: string }) {',
      '    this.logger.warn(`step ${step.second_factor_token} lapsed`);',
      "    this.logger.log('spent ' + backupCode);",
      '    this.logger.log(`enrolled with ${started.secret}`);',
      '    this.logger.warn(`SECRET_KEY is the default (${INSECURE_SECRET_KEY})`);',
      '    this.logger.log(`emailed ${sent.code}`);',
      "    this.logger.error(`refused (${reasons.join(', ')})`);",
      '  }',
      '}',
    ].join('\n');
    expect(identifyingLogLines('probe.ts', text)).toEqual([
      'probe.ts:4',
      'probe.ts:6',
      'probe.ts:11',
      'probe.ts:12',
      'probe.ts:16',
      'probe.ts:17',
      'probe.ts:18',
      'probe.ts:20',
    ]);
  });
});
