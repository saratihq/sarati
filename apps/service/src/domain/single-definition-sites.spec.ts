import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import ts from 'typescript';

import { CANARIES } from '../database/schema-guard';
import { RUN_LIMITS } from '../entitlements/run-limits';
import { ENDED_RUNS_SQL, SAMPLE_ORDER, sampleSource } from '../runs/run-history';
import { ENV_NAME_SHAPE } from '../environments/env-name';

/**
 * VAULT CANARY — the constitution's "ONE definition site" rules, enforced.
 * Add a row here in the same PR as any new one-definition-site rule.
 */
const SRC = join(__dirname, '..');

/** Each load-bearing question, and the ONE file allowed to answer it. */
const SINGLE_DEFINITION = [
  // Constitution, "Rules of the vault" + — which nodes are triggers.
  { symbol: 'isTriggerNode', definedIn: 'compiler/compile-ir.ts' },
  // Constitution, "Rules of the vault" — the languages a Code step runs in, the one it runs in naming none, and which one its `language` names.
  { symbol: 'CODE_LANGUAGES', definedIn: 'runtime/run-plan.ts' },
  { symbol: 'DEFAULT_CODE_LANGUAGE', definedIn: 'runtime/run-plan.ts' },
  { symbol: 'codeLanguageOf', definedIn: 'compiler/code-node.ts' },
  // Constitution #38 — which steps are Reply steps, and what a run answers.
  { symbol: 'isReplyNode', definedIn: 'compiler/compile-ir.ts' },
  { symbol: 'extractChatReply', definedIn: 'runtime/terminal-output.ts' },
  // Constitution #4 — "did the content change?" is answered ONLY by computeDiff.
  { symbol: 'computeDiff', definedIn: 'ir/diff.ts' },
  // Constitution #7 — the name an environment may take, and the environment a name reaches without making one.
  { symbol: 'admitEnvName', definedIn: 'environments/env-name.ts' },
  { symbol: 'environmentByName', definedIn: 'environments/env-lookup.ts' },
  // Constitution #17 — what `{{$account…}}` reads, and where a reference is found and filled.
  { symbol: 'accountRefIn', definedIn: 'runtime/account-ref.ts' },
  { symbol: 'findReferences', definedIn: 'runtime/reference-scan.ts' },
  { symbol: 'resolveReferences', definedIn: 'runtime/reference-resolver.ts' },
  // Constitution #18 — which account a step runs as, which accounts serve an app, and which actions need one, or a one-click one.
  { symbol: 'decideRunAs', definedIn: 'connections/run-as-account.ts' },
  { symbol: 'providersServing', definedIn: 'connections/run-as-account.ts' },
  { symbol: 'actionNeedsAccount', definedIn: 'providers/sdk-actions.registry.ts' },
  { symbol: 'actionNeedsManagedAccount', definedIn: 'providers/sdk-actions.registry.ts' },
  { symbol: 'decideBySlot', definedIn: 'connections/run-as-account.ts' },
  // Constitution #11 — how a trigger is stood up, and which triggers listen as their environment's slot.
  { symbol: 'activationKindOf', definedIn: 'triggers/canvas/trigger-kind.ts' },
  { symbol: 'listensAsAccount', definedIn: 'triggers/canvas/trigger-kind.ts' },
  { symbol: 'listensAsManagedAccount', definedIn: 'triggers/canvas/trigger-kind.ts' },
  { symbol: 'triggerSlotOf', definedIn: 'triggers/canvas/trigger-kind.ts' },
  { symbol: 'decideTriggerSlots', definedIn: 'triggers/canvas/trigger-kind.ts' },
  { symbol: 'heldBackBySlot', definedIn: 'triggers/canvas/trigger-kind.ts' },
  { symbol: 'firesWhileHeld', definedIn: 'triggers/canvas/trigger-kind.ts' },
  { symbol: 'holdsTrigger', definedIn: 'triggers/canvas/activation-row.ts' },
  { symbol: 'triggerNeedsOf', definedIn: 'triggers/canvas/trigger-kind.ts' },
  { symbol: 'servedWebhookUrl', definedIn: 'triggers/canvas/webhook-url.ts' },
  { symbol: 'webhookReach', definedIn: 'triggers/canvas/webhook-url.ts' },
  { symbol: 'sameWebhookIntake', definedIn: 'triggers/canvas/webhook-url.ts' },
  // Constitution #15 — which review decisions stand, and what they make a review.
  { symbol: 'standingDecisions', definedIn: 'reviews/standing-decisions.ts' },
  { symbol: 'reviewStatusOf', definedIn: 'reviews/standing-decisions.ts' },
  { symbol: 'liveReviewsOf', definedIn: 'reviews/standing-decisions.ts' },
  // Constitution #20 — whose daily invite emails an account shares, and whether an invite may be emailed.
  { symbol: 'admissionRootOf', definedIn: 'orgs/invite-mail-budget.ts' },
  { symbol: 'mailCapReached', definedIn: 'orgs/invite-mail-budget.ts' },
  // Constitution #24 — which orgs a principal reaches: a key only the one it is issued for.
  { symbol: 'reachesOrg', definedIn: 'auth/principal.ts' },
  // Constitution #27 — which runs retention deletes, and which it keeps, the editor's sample among them.
  { symbol: 'endedPastAge', definedIn: 'runs/run-history.ts' },
  { symbol: 'expiredRunTree', definedIn: 'runs/run-history.ts' },
  { symbol: 'keptRun', definedIn: 'runs/run-history.ts' },
  { symbol: 'treeKept', definedIn: 'runs/run-history.ts' },
  { symbol: 'sampleSource', definedIn: 'runs/run-history.ts' },
  { symbol: 'SAMPLE_ORDER', definedIn: 'runs/run-history.ts' },
  { symbol: 'treeOf', definedIn: 'runs/run-history.ts' },
  { symbol: 'ENDED_RUN_STATUSES', definedIn: 'database/entities/runtime-run.entity.ts' },
  { symbol: 'ENDED_REVIEW_STATUSES', definedIn: 'database/entities/review.entity.ts' },
  { symbol: 'settlesWithin', definedIn: 'common/shutdown-deadline.ts' },
  // Constitution #28 — how big a step's output is.
  { symbol: 'jsonBytesExceed', definedIn: 'runtime/stored-data.ts' },
  { symbol: 'dataRefusal', definedIn: 'runtime/stored-data.ts' },
  // Constitution #36 — how text Postgres can't read back is made whole, and how a text is cut.
  { symbol: 'wholeJson', definedIn: 'common/whole-json.ts' },
  { symbol: 'cutText', definedIn: 'common/whole-json.ts' },
  // Constitution #30 — which session rows still work, how they end, how an access token is minted, what counts as recently verified, who writes a password, which count of sign-in at its address it forgets, and what a session's own count is named by.
  { symbol: 'liveSessionSql', definedIn: 'auth/sessions/session-rows.ts' },
  { symbol: 'revokeSessions', definedIn: 'auth/sessions/session-rows.ts' },
  { symbol: 'mintAccess', definedIn: 'auth/sessions/access-token.ts' },
  { symbol: 'recentlyVerified', definedIn: 'auth/reverification.ts' },
  { symbol: 'assertRecentlyVerified', definedIn: 'auth/reverification.ts' },
  { symbol: 'writePassword', definedIn: 'auth/credentials.ts' },
  { symbol: 'ownMailboxKeyOf', definedIn: 'auth/local/sign-in-failures.ts' },
  { symbol: 'openedSessionOf', definedIn: 'auth/sessions/session-rows.ts' },
  // Constitution #33 — which session rows a request is signed in by, whether an account has two-step on, and how a second factor is judged.
  { symbol: 'acceptedSessionSql', definedIn: 'auth/sessions/session-rows.ts' },
  { symbol: 'enrolledSql', definedIn: 'auth/two-step/second-factors.ts' },
  { symbol: 'proveSecondFactor', definedIn: 'auth/two-step/second-factors.ts' },
  { symbol: 'matchingTotpStep', definedIn: 'auth/two-step/totp.ts' },
  { symbol: 'backupCodeHash', definedIn: 'auth/two-step/backup-codes.ts' },
  // Constitution #31 — which emailed-code challenges are kept, which addresses an account or invite may hold, and the one spelling and the mailbox each names.
  { symbol: 'sweepChallenges', definedIn: 'auth/email-challenges.ts' },
  { symbol: 'deliverableAddress', definedIn: 'mail/recipient.ts' },
  { symbol: 'acceptedAddress', definedIn: 'mail/recipient.ts' },
  { symbol: 'heldAddress', definedIn: 'mail/recipient.ts' },
  { symbol: 'mailboxOf', definedIn: 'mail/recipient.ts' },
  { symbol: 'spellingsOf', definedIn: 'mail/recipient.ts' },
  // Constitution #29 — when an account stopped holding a confirmed address, and which records of an address its deletion takes out.
  { symbol: 'recordLeaving', definedIn: 'accounts/held-addresses.ts' },
  { symbol: 'keepSuccession', definedIn: 'accounts/held-addresses.ts' },
  { symbol: 'heldWindows', definedIn: 'accounts/held-addresses.ts' },
  { symbol: 'heldBySql', definedIn: 'accounts/held-addresses.ts' },
  // Constitution #20 — who holds an address confirmed, whose address is its own and so takes its notices, and who holds one vouched for by an invite.
  { symbol: 'confirmedAtSql', definedIn: 'accounts/own-address.ts' },
  { symbol: 'ownAddressSql', definedIn: 'accounts/own-address.ts' },
  { symbol: 'noticeTo', definedIn: 'accounts/own-address.ts' },
  { symbol: 'noticeAddressOf', definedIn: 'accounts/own-address.ts' },
  { symbol: 'takesMail', definedIn: 'mail/recipient.ts' },
  { symbol: 'vouchedAt', definedIn: 'auth/local/admission.service.ts' },
] as const;

// Calls whose direct arguments are SQL or query criteria: a raw query, the raw-query helpers, and TypeORM's query builder and criteria methods.
const QUERY_CALLS = new Set([
  'query',
  'rawQuery',
  'rawMutate',
  'rawMutateReturning',
  'where',
  'andWhere',
  'orWhere',
  'having',
  'andHaving',
  'orHaving',
  'select',
  'addSelect',
  'orderBy',
  'addOrderBy',
  'groupBy',
  'addGroupBy',
  'innerJoin',
  'leftJoin',
  'innerJoinAndSelect',
  'leftJoinAndSelect',
  'findBy',
  'findOneBy',
  'findOneByOrFail',
  'findAndCountBy',
  'countBy',
  'existsBy',
  'sum',
  'average',
  'minimum',
  'maximum',
  'delete',
  'softDelete',
  'restore',
  'increment',
  'decrement',
]);
const SQL_STATEMENT =
  /\bselect\b[\s\S]*\bfrom\b|\bupdate\s+\S+[\s\S]*\bset\b|\bdelete\s+from\b|\binsert\s+into\b/i;
// The column bare, quoted or behind an alias, in any case; never a quoted value ('held') or a longer name.
const columnPattern = (column: string): RegExp =>
  new RegExp(`(?<![\\w$'])(?:"?\\w+"?\\.)?"?${column}"?(?![\\w$'])`, 'i');

function callName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return ts.isIdentifier(callee) ? callee.text : '';
}

// The SQL text of a string, a template's literal parts or a `+` join of them; undefined for anything else.
function literalText(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' ? ');
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return `${literalText(node.left) ?? ' ? '}${literalText(node.right) ?? ' ? '}`;
  }
  return undefined;
}

const keyName = (name: ts.PropertyName | ts.BindingName): string => name.getText().replace(/[[\]'"`]/g, '');
const LOGICAL = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

// Whether `node` hands `from` on unchanged as criteria: an object or array, a property, a spread, parentheses, a cast, `!`, a conditional's branch, or either side of `&&`, `||` or `??`.
function handsOn(node: ts.Node, from: ts.Node): boolean {
  if (ts.isConditionalExpression(node)) return node.condition !== from;
  if (ts.isBinaryExpression(node)) return LOGICAL.has(node.operatorToken.kind);
  return (
    ts.isObjectLiteralExpression(node) ||
    ts.isArrayLiteralExpression(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isSpreadAssignment(node) ||
    ts.isSpreadElement(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node)
  );
}

// Whether a key sits in query criteria: under a `where`, or in an object handed to a criteria call, through whatever hands it on.
function inCriteria(key: ts.Node): boolean {
  for (let at: ts.Node = key; at.parent; at = at.parent) {
    const up = at.parent;
    if (ts.isCallExpression(up) && up.arguments.some((a) => a === at)) {
      const name = callName(up);
      return QUERY_CALLS.has(name) || (name === 'update' && up.arguments.at(-1) !== at);
    }
    if (ts.isPropertyAssignment(up) && keyName(up.name) === 'where') return true;
    if (!handsOn(up, at)) return false;
  }
  return false;
}

// The SQL texts and criteria keys of a source that name `column`, or the entity's `property` as a criteria key.
function nodesNaming(text: string, column: string, property = column): ts.Node[] {
  const named = columnPattern(column);
  const file = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true);
  const found: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    const isPart =
      ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken;
    const sql = isPart ? undefined : literalText(node);
    const handed =
      ts.isCallExpression(node.parent) &&
      node.parent.arguments.some((a) => a === node) &&
      QUERY_CALLS.has(callName(node.parent));
    if (sql !== undefined && (handed || SQL_STATEMENT.test(sql)) && named.test(sql)) found.push(node);
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      keyName(node.name) === property &&
      inCriteria(node)
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(file, visit);
  return found;
}

// Where a source's SQL or query criteria names an activation's `held` column, as `line: text`.
const heldInQueries = (text: string): string[] =>
  nodesNaming(text, 'held').map(
    (node) =>
      `${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.getText().slice(0, 80)}`,
  );

// The whole query `node` is part of: up through its SQL text, criteria and call chain, never out of a callback.
function enclosingQuery(node: ts.Node): ts.Node {
  let at = node;
  for (let up = at.parent; up; up = up.parent) {
    const joined = ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.PlusToken;
    const chained = ts.isCallExpression(up) || ts.isPropertyAccessExpression(up);
    if (!joined && !chained && !ts.isTemplateSpan(up) && !ts.isTemplateExpression(up) && !handsOn(up, at))
      break;
    at = up;
  }
  return at;
}

// Whether one query of a source asks for a personal org through a membership in it.
const asksPersonalByMembership = (text: string): boolean =>
  nodesNaming(text, 'is_personal', 'isPersonal').some((node) =>
    /\borg_members\b|\bOrgMemberEntity\b/.test(enclosingQuery(node).getText()),
  );

const parsed = (text: string): ts.SourceFile =>
  ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true);

// Whether `node` reads a key's org: `.keyOrgId` (or `?.`), `['keyOrgId']`, or a destructuring of it.
function readsKeyOrgId(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'keyOrgId';
  if (ts.isElementAccessExpression(node)) {
    const key = node.argumentExpression;
    return ts.isStringLiteralLike(key) && key.text === 'keyOrgId';
  }
  return (
    ts.isBindingElement(node) &&
    ts.isObjectBindingPattern(node.parent) &&
    keyName(node.propertyName ?? node.name) === 'keyOrgId'
  );
}

function keyOrgIdReads(text: string): number {
  let reads = 0;
  const visit = (node: ts.Node): void => {
    if (readsKeyOrgId(node)) reads += 1;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(parsed(text), visit);
  return reads;
}

// Every string a source spells out: its string literals, and the text parts of its templates and `+` joins.
function spelledStrings(text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const isPart =
      ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken;
    const spelled = isPart ? undefined : literalText(node);
    if (spelled !== undefined) found.push(spelled.replace(/ \? /g, ''));
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(parsed(text), visit);
  return found;
}

// How many times a source calls `name(…)` or `x.name(…)`, or constructs `new name(…)`.
function callsTo(text: string, name: string): number {
  let calls = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && callName(node) === name) calls += 1;
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name)
      calls += 1;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(parsed(text), visit);
  return calls;
}

const TOOL_EXECUTE = '/api/v3/tools/execute';
const SENDS = new Set(['send', 'request', 'composioFetch']);

function enclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isFunctionLike(at) && 'body' in at && at.body) return at;
  }
  return undefined;
}

function functionLabel(fn: ts.FunctionLikeDeclaration | undefined): string {
  if (!fn) return '<module>';
  const name = fn.name && ts.isIdentifier(fn.name) ? fn.name.text : '<anonymous>';
  const owner = ts.isClassLike(fn.parent) && fn.parent.name ? `${fn.parent.name.text}.` : '';
  return `${owner}${name}`;
}

// Where a source spells a Composio tool-execution path, and whether its function charges before the request that carries it.
function toolExecutions(text: string): Array<{ at: string; chargedFirst: boolean }> {
  const found: Array<{ at: string; chargedFirst: boolean }> = [];
  const visit = (node: ts.Node): void => {
    const isPart =
      ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken;
    const spelled = isPart ? undefined : literalText(node)?.replace(/ \? /g, '');
    if (spelled?.includes(TOOL_EXECUTE)) {
      const fn = enclosingFunction(node);
      let sent: ts.CallExpression | undefined;
      for (let at = node.parent; at && at !== fn; at = at.parent) {
        if (ts.isCallExpression(at) && SENDS.has(callName(at))) sent = at;
      }
      const charges: ts.CallExpression[] = [];
      const collect = (inner: ts.Node): void => {
        if (ts.isCallExpression(inner) && callName(inner) === 'charge') charges.push(inner);
        ts.forEachChild(inner, collect);
      };
      if (fn?.body) collect(fn.body);
      const chargedFirst = sent !== undefined && charges.some((c) => c.getEnd() <= sent.getStart());
      found.push({ at: functionLabel(fn), chargedFirst });
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(parsed(text), visit);
  return found;
}

const isJsOrTs = (node: ts.Node): boolean =>
  ts.isStringLiteralLike(node) && (node.text === 'js' || node.text === 'ts');

// An array element's own string, or the strings its properties hold when it is an object (an option list's `value`).
const elementStrings = (element: ts.Expression): ts.Node[] =>
  ts.isObjectLiteralExpression(element)
    ? element.properties.flatMap((property) =>
        ts.isPropertyAssignment(property) ? [property.initializer] : [],
      )
    : [element];

// How many lists in a source name both 'js' and 'ts': an array literal of them or of objects holding them, or a union of string-literal types.
function codeLanguageLists(text: string): number {
  let found = 0;
  const visit = (node: ts.Node): void => {
    const members = ts.isArrayLiteralExpression(node)
      ? node.elements.flatMap(elementStrings)
      : ts.isUnionTypeNode(node)
        ? node.types.map((type) => (ts.isLiteralTypeNode(type) ? type.literal : type))
        : [];
    const named = new Set(members.filter(isJsOrTs).map((member) => (member as ts.StringLiteralLike).text));
    if (named.size === 2) found += 1;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(parsed(text), visit);
  return found;
}

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

// What a 'js' or 'ts' literal does where it is written: compares, is a `case`, a property's value, a type, or a plain value.
function literalUse(literal: ts.Node): string {
  const text = (literal as ts.StringLiteralLike).text;
  const { parent } = literal;
  if (ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind)) return `compares ${text}`;
  if (ts.isCaseClause(parent)) return `case ${text}`;
  if (ts.isPropertyAssignment(parent) && parent.initializer === literal) {
    return `${parent.name.getText()}: ${text}`;
  }
  if (ts.isLiteralTypeNode(parent)) return `type ${text}`;
  return text;
}

const TOP_LEVEL = '(top level)';

// The name a literal is reported under: the function it is in, or the top-level declaration holding it.
function declarationName(node: ts.Node, within: string): string {
  const named =
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    (ts.isVariableDeclaration(node) &&
      (within === TOP_LEVEL ||
        (node.initializer !== undefined &&
          (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)))));
  return named && node.name ? node.name.getText() : within;
}

// Every 'js' or 'ts' literal in a source, as `<the declaration it is in>: <what it does there>`.
function codeLanguageLiterals(text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node, within: string): void => {
    const name = declarationName(node, within);
    if (isJsOrTs(node)) found.push(`${name}: ${literalUse(node)}`);
    ts.forEachChild(node, (child) => visit(child, name));
  };
  ts.forEachChild(parsed(text), (child) => visit(child, TOP_LEVEL));
  return found;
}

// Where a source builds `new OutputCappedDurableStep(…)` or sets a run's `durable`: a `RunContext` literal, a `.durable =`, or, where a context is in reach, a spread under a new `durable`.
function substrateBuilders(text: string): string[] {
  const found: string[] = [];
  const namesContext = /\bRunContext\b/.test(text);
  const visit = (node: ts.Node): void => {
    const at = (): string => functionLabel(enclosingFunction(node));
    if (ts.isNewExpression(node) && node.expression.getText() === 'OutputCappedDurableStep') {
      found.push(`caps in ${at()}`);
    }
    if (
      (ts.isVariableDeclaration(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) &&
      node.type?.getText() === 'RunContext'
    ) {
      found.push(`builds in ${at()}`);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.name.text === 'durable'
    ) {
      found.push(`assigns in ${at()}`);
    }
    if (
      ts.isObjectLiteralExpression(node) &&
      namesContext &&
      node.properties.some((p) => ts.isSpreadAssignment(p)) &&
      node.properties.some((p) => p.name?.getText() === 'durable')
    ) {
      found.push(`spreads in ${at()}`);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(parsed(text), visit);
  return found;
}

// SQL that reads or writes session rows, or the table name handed alone to a query builder's join.
const SESSION_ROWS = /\b(?:from|join|update|into)\s+(?:"?public"?\.)?"?auth_sessions\b|^auth_sessions$/i;
const CHALLENGE_ROWS =
  /\b(?:from|join|update|into)\s+(?:"?public"?\.)?"?email_challenges\b|^email_challenges$/i;
const FACTOR_ROWS =
  /\b(?:from|join|update|into)\s+(?:"?public"?\.)?"?user_(?:totp|backup_codes)\b|^user_(?:totp|backup_codes)$/i;
const SESSION_INSERT = /\binsert\s+into\s+(?:"?public"?\.)?"?auth_sessions\b/gi;
const SESSION_ENDING =
  /\bupdate\s+(?:"?public"?\.)?"?auth_sessions"?\s+(?:\w+\s+)?set\s[^;]*?\brevoked_at\s*=/gi;
const HELD_ROWS = /\b(?:from|join|update|into)\s+(?:"?public"?\.)?"?held_addresses\b|^held_addresses$/i;
const HELD_WRITE = /\b(?:update|into)\s+(?:"?public"?\.)?"?held_addresses\b/i;

const RUN_HISTORY_DELETE =
  /\b(?:delete\s+from|truncate(?:\s+table)?)\s+(?:only\s+)?(?:"?public"?\.)?"?runtime_run(?:s|_steps)\b|\.(?:delete|remove|clear)\(\s*RuntimeRun(?:Step)?Entity\b|getRepository\(\s*RuntimeRun(?:Step)?Entity\b[^;]*\.(?:delete|remove|clear)\(/i;

function tsFilesUnder(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) tsFilesUnder(path, out);
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('spec.ts')) out.push(path);
  }
  return out;
}

const sources = (): Array<{ rel: string; text: string }> =>
  tsFilesUnder(SRC).map((path) => ({ rel: path.slice(SRC.length + 1), text: readFileSync(path, 'utf8') }));

describe('vault: one definition site per load-bearing question', () => {
  it.each(SINGLE_DEFINITION)('$symbol is DEFINED only in $definedIn', ({ symbol, definedIn }) => {
    const definition = new RegExp(`(?:function\\*?|const)\\s+${symbol}\\b`);
    const definers = sources()
      .filter((f) => definition.test(f.text))
      .map((f) => f.rel);

    expect(definers).toEqual([definedIn]);
  });

  it.each(SINGLE_DEFINITION)('every caller of $symbol IMPORTS it', ({ symbol, definedIn }) => {
    // Call position only: a passing mention in prose is not a re-answer.
    const call = new RegExp(`\\b${symbol}\\s*\\(`);
    const imports = new RegExp(`import\\s*\\{[^}]*\\b${symbol}\\b[^}]*\\}\\s*from`);
    const offenders = sources()
      .filter((f) => f.rel !== definedIn && call.test(f.text) && !imports.test(f.text))
      .map((f) => f.rel);

    expect(offenders).toEqual([]);
  });

  const callersOf = (call: RegExp, definedIn: string): string[] =>
    sources()
      .filter((f) => f.rel !== definedIn && call.test(f.text))
      .map((f) => f.rel);

  /** Constitution #17: the router names the account once `decideRunAs` (#18) has chosen it, and the resolver alone puts it in. */
  it('only the reference resolver fills {{$account…}}, with the account the action router read', () => {
    expect(callersOf(/\baccountRefIn\s*\(/, 'runtime/account-ref.ts')).toEqual([
      'runtime/reference-resolver.ts',
    ]);
    expect(callersOf(/\baccountRefs\??\.fill\s*\(/, '')).toEqual(['providers/action-router.provider.ts']);
  });

  /** Constitution #17: a text is read for references once. Beside the resolver, a save's warnings read the document, the compiler which variables a workflow names, and an AI step's warning what its model wrote. */
  it('nothing else looks for references in a text', () => {
    const reads = /\b(?:findReferences|referencesIn|replaceReferences)\s*\(/;
    expect(callersOf(reads, 'runtime/reference-scan.ts').sort()).toEqual([
      'compiler/ref-lint.ts',
      'compiler/vars-ref.ts',
      'runtime/account-ref.ts',
      'runtime/agent.ts',
      'runtime/reference-resolver.ts',
    ]);
    expect(callersOf(/\baccountRefFields\s*\(/, 'runtime/account-ref.ts').sort()).toEqual([
      'compiler/ref-lint.ts',
      'compose/author-validation.ts',
      'runtime/base-plan-interpreter.ts',
    ]);
  });

  /** Rules of the vault: a Code step's language is `codeLanguageOf`'s answer over `CODE_LANGUAGES`, so no path names, compares or defaults one itself. */
  it("writes 'js' or 'ts' nowhere but run-plan.ts and the sandbox's own transpile step", () => {
    const sites = sources()
      .filter((f) => f.rel !== 'runtime/run-plan.ts')
      .flatMap((f) => codeLanguageLiterals(f.text).map((site) => `${f.rel} ${site}`));

    expect(sites).toEqual([
      'compiler/code-node.ts transpileToJs: compares js',
      'compiler/code-node.ts transpileToJs: loader: ts',
      'compiler/code-node.ts bareParseError: loader: ts',
    ]);
  });

  /** Rules of the vault: the guard above sees a language however it is written — compared under any name, a case, a default, a type — and never in a key or prose. */
  it("finds every 'js' or 'ts' literal and what it does, and no key, mention or other extension", () => {
    expect(
      codeLanguageLiterals(
        [
          "export const runnable = (lang: unknown): boolean => lang === 'js' || lang !== 'ts';",
          "function lower(l: string) { switch (l) { case 'ts': return 1; } return 0; }",
          "function codeLanguageOf() { return 'js'; }",
          "const options = { loader: 'ts' };",
          "type Language = 'js' | 'py';",
          'const tagged = `ts`;',
          "const LABELS = { js: 'JavaScript', ts: 'TypeScript' };",
          "const prose = \"'js' or 'ts'\";",
          "const ext = ['.ts', 'jsx'];",
          "// return 'js';",
        ].join('\n'),
      ),
    ).toEqual([
      'runnable: compares js',
      'runnable: compares ts',
      'lower: case ts',
      'codeLanguageOf: js',
      'options: loader: ts',
      'Language: type js',
      'tagged: ts',
    ]);
  });

  /** Constitution #30: a session is accepted only through `SessionStore.liveUser`, which the guard alone calls, and only the session store, the sweep and the deletion read or write session rows. */
  it('sessions are accepted only by liveUser', () => {
    const callers = sources()
      .filter((f) => f.rel !== 'auth/sessions/session-store.ts' && callsTo(f.text, 'liveUser') > 0)
      .map((f) => f.rel);
    expect(callers).toEqual(['auth/auth.guard.ts']);

    const touching = sources()
      .filter((f) => spelledStrings(f.text).some((text) => SESSION_ROWS.test(text)))
      .map((f) => f.rel)
      .sort();
    expect(touching).toEqual([
      'accounts/account-deletion.service.ts',
      'accounts/account-deletion.sql.ts',
      'auth/sessions/auth-sweeper.ts',
      'auth/sessions/session-rows.ts',
      'auth/sessions/session-store.ts',
    ]);
  });

  /** Constitution #30: a session opened without the account's password names its provider, whose sessions share one count of wrong passwords; the rest are opened by whoever just typed the password or just chose it. A new door here is one of the two, or signing in through it would bring fresh guesses at the password. */
  it('a session is opened only by a sign-in with the password, a sign-up or reset that sets it, or a provider', () => {
    const openings = sources().flatMap((f) =>
      [...f.text.matchAll(/\bsessions\s*\.(create|open|openWith)\(/g)].map((call) => `${f.rel} ${call[1]}`),
    );
    expect(openings).toEqual([
      'auth/local/local-auth.service.ts open',
      'auth/local/local-auth.service.ts create',
      'auth/local/passwords.service.ts create',
      'auth/sign-in/sign-in.service.ts openWith',
    ]);
  });

  /** Constitution #30: an act that ends an account's other sessions and keeps one does it through `endOtherSessions`, which gives the one kept a new id; every other ending is of one session or of them all. A new site here either keeps none, or belongs in `endOtherSessions`. */
  it('the other sessions of an account are ended, and one kept, only by endOtherSessions', () => {
    const endings = sources().flatMap((f) =>
      spelledStrings(f.text).flatMap((text) => [...text.matchAll(SESSION_ENDING)].map(() => f.rel)),
    );
    expect(endings).toEqual([
      'auth/sessions/session-rows.ts',
      'auth/sessions/session-store.ts',
      'auth/sessions/session-store.ts',
    ]);

    const calling = (name: string): string[] =>
      sources().flatMap((f) => Array<string>(callsTo(f.text, name)).fill(f.rel));
    expect(calling('endLiveRows')).toEqual([
      'auth/sessions/session-rows.ts',
      'auth/sessions/session-rows.ts',
    ]);
    expect(calling('revokeSessions')).toEqual([
      'auth/credentials.ts',
      'auth/two-step/second-factors.ts',
      'backup/from-now.ts',
      'scripts/link-sso.cli.ts',
      'scripts/sign-out.cli.ts',
    ]);
    expect(calling('endOtherSessions')).toEqual([
      'auth/credentials.ts',
      'auth/sessions/session-store.ts',
      'auth/sign-in/sign-in.service.ts',
      'auth/two-step/second-factors.ts',
    ]);
    const oneByOne = sources().filter((f) => /\bsessions\.(?:revoke|endOpened)\(/.test(f.text));
    expect(oneByOne.map((f) => f.rel).sort()).toEqual([
      'auth/sessions/account-sessions.controller.ts',
      'auth/sessions/session-refresh.controller.ts',
      'auth/sign-in/sign-in.service.ts',
    ]);
  });

  /** Constitution #30: the browser sends a request again after `token_expired` or `token_rejected`, whatever the request does, so only the guard, which runs before any handler, may answer them. */
  it('an access token is refused as expired or rejected only by the guard', () => {
    const answering = sources().filter((f) =>
      spelledStrings(f.text).some((text) => text === 'token_expired' || text === 'token_rejected'),
    );
    expect(answering.map((f) => f.rel)).toEqual(['auth/auth.guard.ts']);
  });

  /** Constitution #33: one statement opens every session row, deciding there whether it waits for a second factor; a code is judged only in `second-factors.ts`, which with the deletion alone reads or writes an account's factors. */
  it('every session row is opened by one INSERT, and second factors are judged only in second-factors.ts', () => {
    const inserts = sources().flatMap((f) =>
      spelledStrings(f.text).flatMap((text) => [...text.matchAll(SESSION_INSERT)].map(() => f.rel)),
    );
    expect(inserts).toEqual(['auth/sessions/session-store.ts']);

    const judging = sources()
      .filter((f) => f.rel !== 'auth/two-step/totp.ts' && callsTo(f.text, 'matchingTotpStep') > 0)
      .map((f) => f.rel);
    expect(judging).toEqual(['auth/two-step/second-factors.ts']);

    const touching = sources()
      .filter((f) => spelledStrings(f.text).some((text) => FACTOR_ROWS.test(text)))
      .map((f) => f.rel)
      .sort();
    expect(touching).toEqual([
      'accounts/account-deletion.service.ts',
      'accounts/account-deletion.sql.ts',
      'auth/two-step/second-factors.ts',
    ]);
  });

  /** Constitution #24 and #30: one file writes the events of sign-ins and one those of agents and API keys, so none is written without its limits; only the trim and an account's deletion delete events. */
  it('the events of sign-ins, agents and API keys are spelled only where they are written', () => {
    const spelling = (events: RegExp): string[] =>
      sources()
        .filter((f) => spelledStrings(f.text).some((text) => events.test(text)))
        .map((f) => f.rel)
        .sort();
    expect(spelling(/\buser\.(signed_in|session_revoked|sign_in_paused|confirm_paused)\b/)).toEqual([
      'auth/account-events.ts',
    ]);
    expect(spelling(/\b(agent\.(dis)?connected|api_key\.(created|revoked))\b/)).toEqual([
      'auth/credential-events.ts',
    ]);
    expect(spelling(/DELETE FROM domain_events/)).toEqual([
      'accounts/account-deletion.service.ts',
      'auth/account-events.ts',
    ]);
  });

  /** Constitution #29: every event's text is made whole as it is written, since an account's deletion reads into them all; the one its mark writes holds only words of the database's own. */
  it('events are written in four places, and what a person or a provider wrote is made whole in each', () => {
    const writers = sources().filter(
      (f) =>
        /\bcreate\(DomainEventEntity\b/.test(f.text) ||
        spelledStrings(f.text).some((text) => /INSERT INTO domain_events/.test(text)),
    );
    const whole = writers.map((f) => [f.rel, callsTo(f.text, 'whole') + callsTo(f.text, 'wholeJson') > 0]);
    expect(Object.fromEntries(whole)).toEqual({
      'accounts/account-deletion.sql.ts': false,
      'auth/account-events.ts': true,
      'auth/credential-events.ts': true,
      'events/events.service.ts': true,
    });
    const importing = sources().filter((f) => /import \{[^}]*\bDomainEventEntity\b/.test(f.text));
    expect(importing.map((f) => f.rel).sort()).toEqual([
      'database/database.module.ts',
      'events/events.service.ts',
    ]);
  });

  /** Constitution #30: a password is judged only by `SignInFailures` (`check` for a sign-in, `checkInSession` for a re-verification or a password change), which counts it before judging it, so no door guesses past the pause. */
  it('a password is judged only by SignInFailures', () => {
    const judging = sources()
      .filter((f) => callsTo(f.text, 'verifyPassword') > 0)
      .map((f) => f.rel);
    expect(judging).toEqual(['auth/local/sign-in-failures.ts']);
  });

  /** Constitution #30: `startFromNow` signs out everybody and ends every key, agent and run, so only a restore may ask for it, of the database it has just made. */
  it('everything of an install is ended at once only by a restore', () => {
    const callers = sources().filter((f) => callsTo(f.text, 'startFromNow') > 0);
    expect(callers.map((f) => f.rel)).toEqual(['backup/restore.ts']);
  });

  /** Constitution #31: an emailed code is minted, stored and judged only by `EmailChallenges`; only it, and the deletion that takes an account's, read or write challenge rows. */
  it('emailed codes are minted and judged only by EmailChallenges', () => {
    const minting = sources()
      .filter((f) => callsTo(f.text, 'randomInt') > 0)
      .map((f) => f.rel);
    expect(minting).toEqual(['auth/email-challenges.ts']);

    const touching = sources()
      .filter((f) => spelledStrings(f.text).some((text) => CHALLENGE_ROWS.test(text)))
      .map((f) => f.rel)
      .sort();
    expect(touching).toEqual([
      'accounts/account-deletion.service.ts',
      'accounts/account-deletion.sql.ts',
      'auth/email-challenges.ts',
    ]);
  });

  /** Constitution #29: a leaving is kept only by `recordLeaving`, called by the four changes that end a live account's confirmed holding, which alone writes the `former_emails` mirror; only the deletion reads the rows, marks them succeeded (`keepSuccession`, called by its finish alone) or deletes them. */
  it('held_addresses rows are added only by recordLeaving, where a live account stops holding a confirmed address, and read, marked succeeded or deleted only by the deletion', () => {
    const spelling = (pattern: RegExp): string[] =>
      sources()
        .filter((f) => spelledStrings(f.text).some((text) => pattern.test(text)))
        .map((f) => f.rel)
        .sort();
    expect(spelling(HELD_ROWS)).toEqual([
      'accounts/account-deletion.service.ts',
      'accounts/account-deletion.sql.ts',
      'accounts/held-addresses.ts',
    ]);
    expect(spelling(HELD_WRITE)).toEqual(['accounts/held-addresses.ts']);
    expect(
      sources()
        .filter((f) => f.rel !== 'accounts/held-addresses.ts' && callsTo(f.text, 'recordLeaving') > 0)
        .map((f) => f.rel)
        .sort(),
    ).toEqual([
      'auth/local/admission.service.ts',
      'auth/local/profile.service.ts',
      'auth/sign-in/sign-in.service.ts',
      'scripts/link-sso.cli.ts',
    ]);
    expect(
      sources()
        .filter((f) => f.rel !== 'accounts/held-addresses.ts' && callsTo(f.text, 'keepSuccession') > 0)
        .map((f) => f.rel),
    ).toEqual(['accounts/account-deletion.service.ts']);
    expect(spelling(/\bformer_emails\b/)).toEqual([
      'accounts/account-deletion.service.ts',
      'accounts/held-addresses.ts',
      'database/entities/user.entity.ts',
      'database/schema-guard.ts',
    ]);
    expect(
      sources()
        .filter((f) => /\bformerEmails\b/.test(f.text))
        .map((f) => f.rel),
    ).toEqual(['database/entities/user.entity.ts']);
  });

  /** Constitution #20: a vouch is read only through `ownAddressSql` or `vouchedAt`, written only where an account is made, confirmed or deleted, and listed only for the operator. */
  it('email_vouched is spelled, and emailVouched used, only where a vouch is defined, written, listed or shown', () => {
    expect(
      sources()
        .filter((f) => spelledStrings(f.text).some((text) => /\bemail_vouched\b/.test(text)))
        .map((f) => f.rel)
        .sort(),
    ).toEqual([
      'accounts/account-deletion.service.ts',
      'accounts/account-deletion.sql.ts',
      'accounts/held-addresses.ts',
      'accounts/own-address.ts',
      'auth/local/admission.service.ts',
      'auth/sign-in/unconnected-accounts.ts',
      'database/entities/user.entity.ts',
      'database/schema-guard.ts',
      'scripts/operator-cli.ts',
    ]);
    expect(
      sources()
        .filter((f) => /\bemailVouched\b/.test(f.text))
        .map((f) => f.rel)
        .sort(),
    ).toEqual([
      'auth/auth.controller.ts',
      'auth/local/admission.service.ts',
      'auth/local/local-auth.service.ts',
      'auth/local/profile.service.ts',
      'auth/sign-in/sign-in.service.ts',
      'database/entities/user.entity.ts',
      'orgs/org-management.service.ts',
    ]);
  });

  it('only mail/recipient.ts judges an address and spells its domain', () => {
    const judging = sources()
      .filter((f) =>
        ['isEmail', 'domainToASCII', 'domainToUnicode'].some((name) => callsTo(f.text, name) > 0),
      )
      .map((f) => f.rel);
    expect(judging).toEqual(['mail/recipient.ts']);
  });

  /** Rules of the vault: the languages a Code step runs in are `CODE_LANGUAGES` alone, so no second list admits one the compiler refuses. */
  it('only runtime/run-plan.ts lists the Code step languages', () => {
    const listers = sources()
      .filter((f) => codeLanguageLists(f.text) > 0)
      .map((f) => f.rel);

    expect(listers).toEqual(['runtime/run-plan.ts']);
  });

  /** Rules of the vault: the guard above sees a language list as an array, of names or of options, or a type, whatever else it holds, and not a lone name, a key or prose. */
  it('finds a list of both Code step languages in an array or a union type, and not a single one, a key or a mention', () => {
    const named = [
      "const LANGUAGES = ['js', 'ts'];",
      "const LANGUAGES = ['ts', 'js', 'python'] as const;",
      "const RUNNABLE: readonly unknown[] = ['js', 'ts', undefined];",
      "const runnable = new Set(['js', 'ts']);",
      "if (['js', 'ts'].includes(language)) run();",
      "type Language = 'js' | 'ts';",
      "function lower(language: 'ts' | 'js' | undefined) { return language; }",
      "const OPTIONS = [{ label: 'JavaScript', value: 'js' }, { label: 'TypeScript', value: 'ts' }];",
    ];
    const unnamed = [
      "const LANGUAGES = ['js'];",
      "type Language = 'js' | 'py';",
      "const options = { loader: 'ts' };",
      "const LABELS = { js: 'JavaScript', ts: 'TypeScript' };",
      "const prose = \"'js' or 'ts'\";",
      "// ['js', 'ts']",
      "const pair = ['js', 'jsx'];",
    ];

    expect(named.filter((source) => codeLanguageLists(source) !== 1)).toEqual([]);
    expect(unnamed.filter((source) => codeLanguageLists(source) !== 0)).toEqual([]);
  });

  /** Constitution #17: a save's ref warnings are `refWarningsOf`'s alone, so no save path skips its account check. */
  it('only refWarningsOf lints a document for a save', () => {
    const linters = sources()
      .filter((f) => f.rel !== 'compiler/ref-lint.ts' && /\blintDataRefs\s*\(/.test(f.text))
      .map((f) => f.rel);

    expect(linters).toEqual(['compose/author-validation.ts']);
  });

  /** Constitution #18: nothing but the run-as rule looks up a slot or the runner's accounts for a step; a trigger's slot is read where it is stood up and promoted. */
  it('only the run-as rule picks the account a step runs as', () => {
    const pickers = sources()
      .filter((f) => /\.(?:resolveSlotConnection|resolveClusterConnection|accountsServing)\s*\(/.test(f.text))
      .map((f) => f.rel)
      .sort();

    expect(pickers).toEqual([
      'connections/run-as-account.ts',
      'environments/env-slot-preflight.ts',
      'triggers/canvas/trigger-reconciler.service.ts',
    ]);
  });

  /** Constitution #11: the reconciler and the promote preflight ask one judgement which triggers listen as a slot, by one predicate and #18's slot rule. */
  it('a trigger listens as the slot one predicate names, judged by the run-as slot rule', () => {
    const asking = (call: RegExp, definedIn: string): string[] =>
      sources()
        .filter((f) => f.rel !== definedIn && call.test(f.text))
        .map((f) => f.rel)
        .sort();
    const listeners = ['environments/env-slot-preflight.ts', 'triggers/canvas/trigger-reconciler.service.ts'];
    const kindSite = 'triggers/canvas/trigger-kind.ts';
    const runtime = ['triggers/canvas/trigger-reconciler.service.ts', 'triggers/triggers.service.ts'];

    expect(asking(/\bdecideTriggerSlots\s*\(/, kindSite)).toEqual(listeners);
    expect(asking(/\btriggerSlotOf\s*\(/, kindSite)).toEqual([]);
    expect(asking(/\btriggerNeedsOf\s*\(/, kindSite)).toEqual(['templates/template-requirements.ts']);
    expect(asking(/\bdecideBySlot\s*\(/, 'connections/run-as-account.ts')).toEqual([kindSite]);
    expect(asking(/\bheldBackBySlot\s*\(/, kindSite)).toEqual(runtime);
    expect(asking(/\bfiresWhileHeld\s*\(/, kindSite)).toEqual(runtime);
    expect(asking(/\bholdsTrigger\s*\(/, 'triggers/canvas/activation-row.ts')).toEqual(runtime);
    // SQL or query criteria naming an activation's `held` column would answer heldBackBySlot where the callers above can't see it.
    const naming = sources()
      .map((f) => ({ rel: f.rel, at: heldInQueries(f.text) }))
      .filter((f) => f.at.length > 0);
    expect(naming).toEqual([]);
  });

  /** Constitution #11: the guard above reads the `held` column in every form of SQL and query criteria listed in row 11. */
  it('finds the held column in SQL and query criteria in any case, quoting, alias, expression or wrapper, and not in values, copy or parameters', () => {
    const sql = (statement: string): string => `rawMutateReturning(em, \`${statement}\`, [id]);`;
    const named = [
      sql(
        'UPDATE runtime_trigger_activations SET x = CASE WHEN held OR connection_id IS NULL THEN x ELSE $3 END',
      ),
      sql(
        'update runtime_trigger_activations set x = case when held or connection_id is null then x else $3 end',
      ),
      sql('UPDATE runtime_trigger_activations SET x = CASE WHEN (held = true) THEN x END'),
      sql('UPDATE runtime_trigger_activations SET x = CASE WHEN COALESCE(held, false) THEN x END'),
      sql('UPDATE runtime_trigger_activations a SET x = 1 WHERE a.paused = false AND (a.held = false)'),
      sql('SELECT count(*) filter (where held) FROM runtime_trigger_activations'),
      sql('SELECT CASE held WHEN true THEN 1 END FROM runtime_trigger_activations'),
      sql('SELECT 1 FROM runtime_trigger_activations a WHERE a."HELD"'),
      "qb.andWhere('a.held = false');",
      "qb.where(`a.${'x'} = 1 AND a.held`);",
      "const statement = 'SELECT id FROM runtime_trigger_activations WHERE held';",
      "client.query('SELECT id FROM runtime_trigger_activations WHERE ' + 'held');",
      'em.find(RuntimeTriggerActivationEntity, { where: { paused: false, held: false } });',
      'em.find(RuntimeTriggerActivationEntity, { where: [{ held }] });',
      'em.findBy(RuntimeTriggerActivationEntity, { held: true });',
      "em.update(RuntimeTriggerActivationEntity, { id, 'held': false }, { lastError });",
      'qb.where({ held: false });',
      "em.find(RuntimeTriggerActivationEntity, { 'where': { ['held']: true } });",
      'em.find(RuntimeTriggerActivationEntity, { where: live ? { paused: false, held: false } : { paused: false } });',
      'em.find(RuntimeTriggerActivationEntity, { where: { held: false } as FindOptionsWhere<Activation> });',
      'em.find(RuntimeTriggerActivationEntity, { where: { held: false } satisfies FindOptionsWhere<Activation> });',
      'em.find(RuntimeTriggerActivationEntity, { where: <FindOptionsWhere<Activation>>{ held: false } });',
      'em.find(RuntimeTriggerActivationEntity, { where: ({ held: false }) });',
      'em.find(RuntimeTriggerActivationEntity, { where: { held: false }! });',
      'em.find(RuntimeTriggerActivationEntity, { where: { paused: false, ...(live && { held: false }) } });',
      'em.find(RuntimeTriggerActivationEntity, { where: { paused: false, ...(live ? { held: false } : {}) } });',
      'em.find(RuntimeTriggerActivationEntity, { where: [...(live ? [{ held: false }] : [])] });',
      'em.find(RuntimeTriggerActivationEntity, { where: given ?? { held: false } });',
      'em.find(RuntimeTriggerActivationEntity, { where: { held: false } ?? given });',
      'em.find(RuntimeTriggerActivationEntity, { where: given || { held: false } });',
      'em.find(RuntimeTriggerActivationEntity, { where: { held: false } || given });',
      'em.find(RuntimeTriggerActivationEntity, { where: { held: false } && given });',
      'em.find(RuntimeTriggerActivationEntity, { where: live ? { paused: false } : { held: false } });',
      'em.find(WorkflowEntity, { where: { activation: { held: true } } });',
      'em.update(RuntimeTriggerActivationEntity, live ? { id, held: false } : { id }, { lastError });',
    ];
    const unnamed = [
      "client.query(\"SELECT 1 FROM information_schema.columns WHERE table_name='runtime_trigger_activations' AND column_name='held'\");",
      'heldBackBySlot({ ...actualOf(row), held: row.held });',
      'em.create(RuntimeTriggerActivationEntity, { id, held: false });',
      'em.update(RuntimeTriggerActivationEntity, { id }, { held: true, lastError });',
      'logger.warn(`composio intake: held activation ${id} did not fire`);',
      'const copy = `The account for ${env} no longer works, so it is held: what it sends still starts runs`;',
      sql('SELECT held_back, withheld FROM runtime_trigger_activations'),
      "qb.where('a.id = :id', { id: 'held' });",
      'em.update(RuntimeTriggerActivationEntity, { id }, live ? { held: true } : { lastError });',
      'const shown = live ? { held: true } : {};',
      'em.find(RuntimeTriggerActivationEntity, { where: (given ?? { held: true }) ? { id } : { paused: false } });',
    ];

    expect(named.filter((source) => heldInQueries(source).length !== 1)).toEqual([]);
    expect(unnamed.filter((source) => heldInQueries(source).length !== 0)).toEqual([]);
  });

  /** Constitution #11: the URL a webhook is served at and the intake a URL reaches are each built in one place, so the held reason and the health read cannot disagree. */
  it('builds a webhook URL from the public base URL, and compares intakes, in one place', () => {
    const callers = (symbol: string): string[] =>
      sources()
        .filter(
          (f) => f.rel !== 'triggers/canvas/webhook-url.ts' && new RegExp(`\\b${symbol}\\s*\\(`).test(f.text),
        )
        .map((f) => f.rel)
        .sort();
    const readers = sources()
      .filter((f) => /\bpublicBaseUrl\b/.test(f.text))
      .map((f) => f.rel)
      .sort();

    expect(callers('servedWebhookUrl')).toEqual([
      'triggers/canvas/trigger-reconciler.service.ts',
      'triggers/triggers.service.ts',
    ]);
    expect(callers('sameWebhookIntake')).toEqual(['triggers/canvas/activation-row.ts']);
    expect(callers('webhookReach')).toEqual(['templates/templates.service.ts']);
    expect(readers).toEqual(['config/env.config.ts', 'mcp-auth/urls.ts', 'triggers/canvas/webhook-url.ts']);
  });

  /** Constitution #25: whose Composio key and webhook secret a call uses has one answer, and only one client holds the key. */
  it('only PlatformKeysService answers which Composio key a call uses', () => {
    const where = (found: (f: { rel: string; text: string }) => boolean): string[] =>
      sources()
        .filter(found)
        .map((f) => f.rel)
        .sort();
    const spells = (needle: string) => (f: { text: string }) =>
      spelledStrings(f.text).some((spelled) => spelled.includes(needle));
    const names = (identifier: string) => (f: { text: string }) =>
      new RegExp(`\\b${identifier}\\b`).test(f.text);
    const calls = (name: string) => (f: { text: string }) => callsTo(f.text, name) > 0;

    expect(where(spells('composio_api_key'))).toEqual(['platform/platform-keys.service.ts']);
    expect(where(spells('composio_webhook_secret'))).toEqual(['platform/platform-keys.service.ts']);
    expect(where(names('instanceComposioApiKey'))).toEqual([
      'config/env.config.ts',
      'platform/platform-keys.service.ts',
    ]);
    expect(where(names('instanceComposioWebhookSecret'))).toEqual([
      'config/env.config.ts',
      'platform/platform-keys.service.ts',
    ]);
    expect(where(names('instanceComposioMonthlyActionsPerPerson'))).toEqual([
      'config/env.config.ts',
      'platform/composio-usage.service.ts',
    ]);
    expect(where((f) => f.rel !== 'platform/platform-keys.service.ts' && calls('composioApiKey')(f))).toEqual(
      ['connections/composio.provider.ts'],
    );
    expect(
      where((f) => f.rel !== 'platform/platform-keys.service.ts' && calls('composioWebhookSecret')(f)),
    ).toEqual(['providers/composio-trigger.provider.ts']);
    expect(where(calls('composioFetch'))).toEqual([
      'connections/composio.provider.ts',
      'providers/composio-proxy-transport.ts',
    ]);
    expect(where(calls('ComposioProxyTransport'))).toEqual(['connections/composio.provider.ts']);
    expect(where(spells('x-api-key'))).toEqual(['connections/composio-http.ts']);
  });

  /** Constitution #25: every Composio tool execution is charged to its person before it is sent, and only the ledger's service reads or writes the ledger. */
  it('every Composio tool execution is charged before it is sent', () => {
    const executions = sources()
      .flatMap((f) => toolExecutions(f.text).map((e) => ({ ...e, at: `${f.rel} ${e.at}` })))
      .sort((a, b) => a.at.localeCompare(b.at));
    const ledger = sources()
      .filter((f) => nodesNaming(f.text, 'composio_usage').length > 0)
      .map((f) => f.rel);

    expect(executions).toEqual([
      { at: 'connections/composio.provider.ts ComposioProvider.executeTool', chargedFirst: true },
      { at: 'providers/composio-proxy-transport.ts ComposioProxyTransport.send', chargedFirst: true },
    ]);
    expect(ledger).toEqual(['platform/composio-usage.service.ts']);
  });

  /** Constitution #25: the guard above finds a tool execution however its path is spelled, and judges its charge by where it sits. */
  it('finds a Composio tool execution in a string, a template or a join, and calls it charged only when a charge comes first in its function', () => {
    const uncharged = [
      "class P { async run() { return this.send(key, 'POST', '/api/v3/tools/execute/X', {}); } }",
      'class P { async run() { const r = await this.request(s, `/api/v3/tools/execute/${slug}`); await this.usage.charge(u); return r; } }',
      "class P { async run() { return composioFetch(key, base + '/api/v3/tools/' + 'execute/proxy', init); } }",
      "class P { async pay() { await this.usage.charge(u); } async run() { return this.send(key, 'POST', '/api/v3/tools/execute/X'); } }",
      "const EXECUTE = '/api/v3/tools/execute/'; class P { async run() { await this.charge(); return this.send(key, 'POST', EXECUTE + slug); } }",
      "class P { async run() { await this.charge(); return fetch('/api/v3/tools/execute/X'); } }",
    ];
    const charged = [
      "class P { async run() { await this.usage.charge(u); return this.send(key, 'POST', `/api/v3/tools/execute/${slug}`, {}); } }",
      'class P { async send(r) { await this.charge().catch(() => { throw r; }); return composioFetch(this.key, `${this.base}/api/v3/tools/execute/proxy`, init); } }',
    ];
    const unrelated = [
      "class P { async run() { return this.send(key, 'GET', '/api/v3/tools?toolkit_slug=x'); } }",
      '// a comment naming /api/v3/tools/execute/X',
    ];

    expect(uncharged.map((source) => toolExecutions(source).map((e) => e.chargedFirst))).toEqual(
      uncharged.map(() => [false]),
    );
    expect(charged.map((source) => toolExecutions(source).map((e) => e.chargedFirst))).toEqual(
      charged.map(() => [true]),
    );
    expect(unrelated.flatMap((source) => toolExecutions(source))).toEqual([]);
  });

  /** Constitution #22: which org is a user's personal one is answered by `OrgsService.personalOrgOf`, by the account it belongs to, never by a membership in a personal org; migration 050's boot canary asks it in SQL, as 050 does. */
  it("only personalOrgOf asks which org is a user's personal one", () => {
    const named = (f: { text: string }): number =>
      nodesNaming(f.text, 'personal_owner_id', 'personalOwnerId').length;
    const byOwner = sources()
      .filter((f) => named(f) > 0)
      .map((f) => f.rel);
    const byMembership = sources()
      .filter((f) => asksPersonalByMembership(f.text))
      .map((f) => f.rel);

    expect(byOwner).toEqual(['database/schema-guard.ts', 'orgs/orgs.service.ts']);
    expect(named(sources().find((f) => f.rel === 'database/schema-guard.ts')!)).toBe(1);
    expect(
      CANARIES.filter((c) => columnPattern('personal_owner_id').test(c.probe)).map((c) => c.migration),
    ).toEqual(['050_orgless_workflows_to_personal_workspace.sql']);
    expect(byMembership).toEqual([]);
  });

  /** Constitution #24: no file but `auth/principal.ts` reads `keyOrgId`; a reach re-decided from `activeOrgId` is caught only by row 24's e2e tests. */
  it('only reachesOrg reads keyOrgId — by property, element or destructuring', () => {
    const readers = sources()
      .filter((f) => keyOrgIdReads(f.text) > 0)
      .map((f) => f.rel);

    expect(readers).toEqual(['auth/principal.ts']);
  });

  /** Constitution #24: the guard above sees every way of reading `keyOrgId`, and not writing it, typing it or mentioning it. */
  it('finds keyOrgId read by property, optional chain, element or destructuring, and not written, typed or mentioned', () => {
    const named = [
      'const org = p.keyOrgId;',
      'const org = p?.keyOrgId;',
      "const org = p['keyOrgId'];",
      'const org = p[`keyOrgId`];',
      'const org = (p as ApiKeyPrincipal).keyOrgId;',
      'const { keyOrgId } = p;',
      'const { keyOrgId: org } = p;',
      "const { 'keyOrgId': org } = p;",
      "const { ['keyOrgId']: org } = p;",
      'function reach({ keyOrgId }: ApiKeyPrincipal, id: string) { return keyOrgId === id; }',
    ];
    const unnamed = [
      'const principal = { kind: "api_key", keyOrgId: apiKey.orgId };',
      'const principal = { keyOrgId };',
      'type T = { keyOrgId: string };',
      "type K = ApiKeyPrincipal['keyOrgId'];",
      '// keyOrgId',
      "logger.warn('keyOrgId missing');",
      'const [keyOrgId] = pair;',
    ];

    expect(named.filter((source) => keyOrgIdReads(source) !== 1)).toEqual([]);
    expect(unnamed.filter((source) => keyOrgIdReads(source) !== 0)).toEqual([]);
  });

  /** Constitution #18: every rail that runs a step in-process asks the rule, so no rail decides an account itself. */
  it('every in-process rail runs a step as the run-as rule decides', () => {
    const rails = ['providers/action-router.provider.ts', 'providers/agent-model-call.provider.ts'];
    const asking = sources()
      .filter((f) => /\b(?:resolveRunAs|decideRunAs)\s*\(/.test(f.text))
      .map((f) => f.rel)
      .sort();

    expect(asking).toEqual(['connections/run-as-account.ts', ...rails]);
  });

  /** Constitution #15: a failing pre-merge test blocks a protected merge in `mergeBranchIn` alone, so no entry point can skip it. */
  it('only mergeBranchIn decides a merge on a pre-merge test', () => {
    const verdictChecks =
      /verdict\s*[!=]==?\s*['"](?:red|green)['"]|['"](?:red|green)['"]\s*[!=]==?\s*\S*verdict/;
    const readsResults = /FROM\s+review_test_results/i;
    const deciders = sources()
      .filter((f) => verdictChecks.test(f.text) || readsResults.test(f.text))
      .map((f) => f.rel);

    expect(deciders).toEqual(['workflows/branch.service.ts']);
  });

  /** Constitution #16: `WorkflowAccessService.require` is the only place allowed to decide it. */
  it('no route re-decides workflow access inline — it asks WorkflowAccessService', () => {
    // Loading a workflow AND deciding on it is the pattern; authorizing a CREATE has no workflow to
    // reach, so it legitimately asks `policy.can` on the org alone.
    const offenders = sources()
      .filter((f) => f.rel !== 'workflows/workflow-access.service.ts')
      .filter(
        (f) => /getWorkflowEntity\(|findOne\(WorkflowEntity/.test(f.text) && /policy\.can\(/.test(f.text),
      )
      .map((f) => f.rel);

    expect(offenders).toEqual([]);
  });

  /** Constitution #21: who may change what an environment runs is one answer; a branch test under one, the on/off switch, and running a run again with a version that isn't live there, ask it too. */
  it('every pointer move, the on/off switch, and a branch test under an environment, asks the one promote decision', () => {
    const asking = sources()
      .filter((f) => /\.(?:assertMayPromote|promoteRightMissing)\s*\(/.test(f.text))
      .map((f) => f.rel)
      .sort();

    expect(asking).toEqual([
      'reviews/review-test.service.ts',
      'run-again/run-again.service.ts',
      'workflows/env-pointers.service.ts',
      'workflows/versions-write.service.ts',
      'workflows/workflow-lifecycle.service.ts',
      'workflows/workflow-switch.service.ts',
    ]);
  });

  /** Constitution #21: a release's accounts go through the one door that asks the promote decision first. */
  it("only the environments service sets an environment's account, and only a release's one door asks it to with a version", () => {
    const naming = (form: RegExp): string[] =>
      sources()
        .filter((f) => form.test(f.text))
        .map((f) => f.rel)
        .sort();

    expect(naming(/(?:INSERT\s+INTO|UPDATE)\s+(?:"?public"?\.)?"?environment_connections\b/i)).toEqual([
      'environments/environments.service.ts',
    ]);
    expect(naming(/\.fillSlots\s*\(/)).toEqual(['workflows/env-pointers.service.ts']);
    expect(naming(/\.setAccounts\s*\(/)).toEqual([
      'workflows/env-pointers.service.ts',
      'workflows/versions-write.service.ts',
    ]);
  });

  /** Constitution #7: an environment row is made by its org's creation and by creating it, nowhere else, and its name's shape is declared once. */
  it("only an org's creation and creating an environment insert an environment row", () => {
    const inserts = [
      /INSERT\s+INTO\s+(?:"?public"?\.)?"?environments\b/gi,
      /\b(?:create|insert|save|upsert)\(\s*EnvironmentEntity\b/g,
      /\binto\(\s*(?:EnvironmentEntity\b|['"`](?:public\.)?environments['"`])/g,
      /\b(?:get|Inject)Repository\(\s*EnvironmentEntity\b/g,
      /\bnew\s+EnvironmentEntity\b/g,
      /\bcreateQueryBuilder\(\s*EnvironmentEntity\b[^;]*?\.insert\(/g,
    ];
    const inserting = sources()
      .map((f) => ({
        rel: f.rel,
        inserts: inserts.reduce((n, form) => n + (f.text.match(form)?.length ?? 0), 0),
      }))
      .filter((f) => f.inserts > 0)
      .sort((a, b) => a.rel.localeCompare(b.rel));
    const declaringShape = sources()
      .filter((f) => f.text.includes(ENV_NAME_SHAPE.source))
      .map((f) => f.rel);

    expect(inserting).toEqual([
      { rel: 'environments/default-environments.ts', inserts: 1 },
      { rel: 'environments/environments.service.ts', inserts: 1 },
    ]);
    expect(declaringShape).toEqual(['environments/env-name.ts']);
  });

  /** Constitution #26: a run's limits are asked of the entitlements seam in one place, and named in one place. */
  it("only decideRunLimits asks the entitlements seam, and only run-limits.ts names a run limit's metric or variable", () => {
    const askers = sources()
      .filter((f) => /\.limitFor\s*\(/.test(f.text))
      .map((f) => f.rel);
    const names = Object.entries(RUN_LIMITS).flatMap(([metric, { env }]) => [`'${metric}'`, env]);
    const namers = sources()
      .filter((f) => names.some((name) => f.text.includes(name)))
      .map((f) => f.rel);

    expect(askers).toEqual(['entitlements/entitlements.ts']);
    expect(
      /export async function decideRunLimits[\s\S]*\.limitFor\s*\(/.test(
        readFileSync(join(SRC, 'entitlements/entitlements.ts'), 'utf8'),
      ),
    ).toBe(true);
    expect(namers).toEqual(['entitlements/run-limits.ts']);
  });

  /** Constitution #27: run history is deleted in one place, which deletes a tree whole after DBOS has let it go. */
  it('only run-retention deletes run history', () => {
    const deleters = sources()
      .filter((f) => RUN_HISTORY_DELETE.test(f.text))
      .map((f) => f.rel);

    expect(deleters).toEqual(['runs/run-retention.service.ts']);
  });

  /** Constitution #27: the guard above sees a delete of run history in SQL or through the ORM, and not a read or a mention. */
  it('finds a delete of runs or their steps in SQL or through the ORM, and not a read of them', () => {
    const named = [
      'em.query(`DELETE FROM runtime_runs WHERE id = $1`, [id]);',
      "rawMutate(em, 'delete from public.runtime_run_steps where run_id = $1', [id]);",
      'em.query(`TRUNCATE runtime_runs`);',
      'em.delete(RuntimeRunEntity, { id });',
      'em.remove(RuntimeRunStepEntity, steps);',
      'this.dataSource.getRepository(RuntimeRunEntity).delete({ id });',
    ];
    const unnamed = [
      'em.query(`SELECT id FROM runtime_runs WHERE id = $1`, [id]);',
      'em.query(`DELETE FROM runtime_blobs WHERE run_id = $1`, [id]);',
      'em.query(`DELETE FROM runtime_run_charges WHERE id = $1`, [id]);',
      'em.find(RuntimeRunEntity, { where: { id } });',
    ];

    expect(named.filter((source) => !RUN_HISTORY_DELETE.test(source))).toEqual([]);
    expect(unnamed.filter((source) => RUN_HISTORY_DELETE.test(source))).toEqual([]);
  });

  /** Constitution #27: which runs are deleted or kept is run-history's alone, and the sample the editor reads is the one retention keeps. */
  it("only run-history decides which runs are deleted or kept, and the editor's sample reads the same definition", () => {
    const asking = (symbol: string): string[] =>
      sources()
        .filter((f) => f.rel !== 'runs/run-history.ts' && new RegExp(`\\b${symbol}\\s*\\(`).test(f.text))
        .map((f) => f.rel)
        .sort();
    const spelling = sources()
      .filter((f) => f.rel !== 'runs/run-history.ts')
      .filter((f) => /status\s*=\s*'completed'\s+AND\s+(?:\w+\.)?outputs\s+IS\s+NOT\s+NULL/i.test(f.text))
      .map((f) => f.rel);
    const service = readFileSync(join(SRC, 'runs/runs.service.ts'), 'utf8');
    const latest = /async latestRunOutputs\([\s\S]*?\n {2}\}\n/.exec(service)?.[0] ?? '';

    expect(asking('endedPastAge')).toEqual(['runs/run-retention.service.ts']);
    expect(asking('expiredRunTree')).toEqual(['runs/run-retention.service.ts']);
    expect(asking('treeKept')).toEqual(['runs/run-retention.service.ts']);
    expect(asking('keptRun')).toEqual([]);
    expect(asking('sampleSource')).toEqual(['runs/runs.service.ts']);
    expect(spelling).toEqual([]);
    expect(latest).toMatch(/\$\{sampleSource\('runtime_runs'\)\}/);
    expect(latest).toMatch(/ORDER BY \$\{SAMPLE_ORDER\}/);
  });

  /** Constitution #27: the two indexes a pass reads through are spelled as run-history spells its scan and its sample, in migration 051 and the schema alike. */
  it("051's partial indexes match the ended statuses, the sample and its order run-history defines", () => {
    const ended = `WHERE parent_run_id IS NULL AND status IN ${ENDED_RUNS_SQL}`;
    const sample = `(workflow_id, user_id, ${SAMPLE_ORDER}) WHERE ${sampleSource('s').replaceAll('s.', '')}`;
    for (const file of ['db/migrations/051_run_history_retention.sql', 'db/schema.sql']) {
      const text = readFileSync(join(SRC, '..', file), 'utf8').replace(/\s+/g, ' ');

      expect([file, text.includes(ended), text.includes(sample)]).toEqual([file, true, true]);
    }
  });

  /** Constitution #27: DBOS forgets a workflow only through retention, and only launch-guard resumes one: before DBOS launches and retention runs, for a run whose own row has not ended, so the gap between asking DBOS and deleting stays safe. */
  it('only dbos-runtime deletes DBOS workflows, only launch-guard resumes one, and nothing forks or garbage-collects one', () => {
    // Only a file importing the SDK reaches DBOS (moat-dbos-confined); a Sarati workflow's delete shares the name.
    const callers = (
      name: string,
      of = (f: { text: string }) => f.text.includes('@dbos-inc/dbos-sdk'),
    ): string[] =>
      sources()
        .filter((f) => !f.rel.endsWith('.testkit.ts') && of(f) && callsTo(f.text, name) > 0)
        .map((f) => f.rel)
        .sort();

    expect(callers('deleteWorkflows')).toEqual(['dbos/dbos-runtime.ts']);
    expect(callers('deleteWorkflow')).toEqual([]);
    expect(callers('forgetWorkflow', () => true)).toEqual(['runs/run-retention.service.ts']);
    expect(callers('resumeWorkflow')).toEqual(['dbos/launch-guard.ts']);
    for (const name of ['resumeWorkflows', 'forkWorkflow', 'garbageCollect']) {
      expect([name, callers(name)]).toEqual([name, []]);
    }
  });

  /** Constitution #28: a run's ops go through one substrate, built and capped in runProgram alone, so no path issues an op uncapped. */
  it("only runProgram builds the run's substrate and caps its outputs", () => {
    const builders = sources().flatMap((f) => substrateBuilders(f.text).map((at) => `${f.rel} ${at}`));

    expect(builders).toEqual([
      'runtime/base-plan-interpreter.ts caps in BasePlanInterpreter.runProgram',
      'runtime/base-plan-interpreter.ts builds in BasePlanInterpreter.runProgram',
    ]);
  });

  /** Constitution #28: the guard above sees the cap built, a context built or cast, its substrate assigned or any spread under a new one. */
  it('finds the cap built, a run context built or cast, its durable assigned or spread over, and not a read of it', () => {
    const named = [
      'class A { f() { return new OutputCappedDurableStep(s, 1); } }',
      'class A { f() { const ctx: RunContext = { durable: s }; } }',
      'class A { f(ctx) { ctx.durable = other; } }',
      'class A { f(ctx: RunContext) { return { ...ctx, durable: other }; } }',
      'class A { f(parent: RunContext) { return { ...parent, durable: other }; } }',
      'class A { f() { return { durable: s, depth: 0 } satisfies RunContext; } }',
      'class A { f() { return { durable: s } as RunContext; } }',
    ];
    const unnamed = [
      'class A { f(ctx) { return ctx.durable.run(n, fn); } }',
      'class A { f(ctx) { return { ...ctx, depth: 1 }; } }',
      'class A { f() { return { durable: s }; } }',
      'class A { f(opts: RunOptions) { return interpreter.run(plan, { ...opts, durable: s }); } }',
    ];

    expect(named.filter((source) => substrateBuilders(source).length !== 1)).toEqual([]);
    expect(unnamed.filter((source) => substrateBuilders(source).length !== 0)).toEqual([]);
  });

  /** Constitution #19: a recorded history is replayed as it ran, never patched into another one. */
  it('no module patches a durable workflow', () => {
    const offenders = sources()
      .filter((f) => f.text.includes('@dbos-inc/dbos-sdk') && /\b(patch|deprecatePatch)\s*\(/.test(f.text))
      .map((f) => f.rel);

    expect(offenders).toEqual([]);
  });

  /**
   * Constitution #4's other half: byte-comparing two documents is banned — key order and
   * absent-vs-undefined make it answer a different question than `computeDiff`.
   */
  it('no document byte-comparison in the IR / workflow / MCP modules', () => {
    const byteCompare = /JSON\.stringify\([^)]*\)\s*[!=]==\s*JSON\.stringify\(/;
    const offenders = sources()
      .filter((f) => f.rel.startsWith('ir/') || f.rel.startsWith('workflows/') || f.rel.startsWith('mcp/'))
      .filter((f) => byteCompare.test(f.text))
      .map((f) => f.rel);

    expect(offenders).toEqual([]);
  });
});
