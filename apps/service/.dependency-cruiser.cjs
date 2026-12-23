/**
 * Open-core boundary enforcement (PRD §5.1 / E18):
 * OSS core must never import from ee/ — the dependency direction is one-way
 * (ee -> core seams). This rule is the thing that keeps the boundary honest.
 */
module.exports = {
  forbidden: [
    {
      name: 'core-must-not-import-ee',
      severity: 'error',
      comment: 'OSS core cannot depend on commercial modules (PRD E18).',
      from: { path: '^src', pathNot: '^src/ee' },
      to: { path: '^src/ee' },
    },
    {
      name: 'moat-ir-is-pure',
      severity: 'error',
      comment:
        'The IR (diff/merge canon) is the moat core — it depends on nothing but ' +
        'itself and common. Peripheral concerns never leak in (src/domain/README.md).',
      from: { path: '^src/ir', pathNot: '\\.spec\\.ts$' },
      to: { path: '^src', pathNot: '^src/(ir|common)' },
    },
    {
      name: 'moat-compiler-bounded',
      severity: 'error',
      comment:
        'The compiler lowers IR to RunPlans — it may see ir/runtime/common and ' +
        'nothing else (src/domain/README.md).',
      from: { path: '^src/compiler', pathNot: '\\.spec\\.ts$' },
      to: { path: '^src', pathNot: '^src/(compiler|ir|runtime|common)' },
    },
    {
      name: 'moat-dbos-confined',
      severity: 'error',
      comment:
        'A durable run issues its ops through its sequencer, so only src/dbos talks to DBOS ' +
        '(constitution #19).',
      from: { path: '^src', pathNot: '^src/dbos' },
      to: { path: '@dbos-inc/dbos-sdk' },
    },
    {
      name: 'moat-pg-boss-confined',
      severity: 'error',
      comment:
        'Only src/jobs talks to pg-boss: a job is sent through JobSender and a worker attaches through ' +
        'JobRegistry, so a stop drains every worker (constitution #23).',
      from: { path: '^src', pathNot: ['^src/jobs', '\\.spec\\.ts$'] },
      to: { path: '(^|/)pg-boss/' },
    },
    {
      name: 'moat-sandbox-confined',
      severity: 'error',
      comment:
        'Only the sandbox thread loads QuickJS, so a Code step never runs on the service thread and stays ' +
        'inside its time and memory limits (src/domain/README.md).',
      from: { path: '^src', pathNot: '^src/runtime/code-sandbox\\.worker\\.ts$' },
      to: { path: '(quickjs-emscripten|@jitl/quickjs)' },
    },
    {
      name: 'moat-mail-confined',
      severity: 'error',
      comment:
        'Only the SMTP transport talks to nodemailer, so every message goes out verified, through the one ' +
        'Mailer that logs it by row id and never by its recipient (src/domain/README.md).',
      from: { path: '^src', pathNot: '^src/mail/smtp\\.transport\\.ts$' },
      to: { path: '(^|/)nodemailer/' },
    },
    {
      name: 'moat-mail-through-mailer',
      severity: 'error',
      comment:
        'Only the transport factory builds a transport, so a message reaches SMTP or Resend only through the ' +
        'Mailer, which checks its recipient and logs it by row id, never by its recipient (src/domain/README.md).',
      from: { path: '^src', pathNot: '^src/mail/transports\\.ts$' },
      to: { path: '^src/mail/(smtp|resend)\\.transport\\.ts$' },
    },
    {
      name: 'moat-session-mint',
      severity: 'error',
      comment:
        'An access token is minted only for a session row, so only auth/sessions may sign one; a token ' +
        'minted anywhere else would name no row anyone can revoke (constitution #30).',
      from: { path: '^src', pathNot: ['^src/auth/sessions/', '\\.spec\\.ts$'] },
      to: { path: '^src/auth/sessions/access-token\\.ts$' },
    },
    {
      name: 'moat-mcp-answers-nothing-itself',
      severity: 'error',
      comment:
        'The MCP surface is a thin caller onto services that already enforce the invariants ' +
        '(ADR 0052). It may name IR types, but it never compares, merges or compiles a ' +
        'document — that would be a second content oracle.',
      from: { path: '^src/mcp', pathNot: '\\.spec\\.ts$' },
      to: { path: '^src/(ir/(diff|merge)|compiler)' },
    },
    {
      name: 'tracing-off-loads-nothing',
      severity: 'error',
      comment:
        'Tracing is off unless an address is set, and then no file of it or of OpenTelemetry is loaded. ' +
        'Only src/tracing/load.ts may reach src/tracing/on, behind that switch.',
      from: { path: '^src', pathNot: '^src/tracing/(on/|load\\.ts$)' },
      to: { path: ['@opentelemetry/', '^src/tracing/on/'] },
    },
    {
      name: 'no-orphans',
      severity: 'error',
      comment:
        'A module nothing imports and that imports nothing is dead weight — delete it ' +
        'or wire it in. Exempt: the Nest bootstrap entry (main.ts), tests (*.spec), ' +
        'migrations, standalone scripts, and type-only declarations (*.d.ts).',
      from: {
        orphan: true,
        pathNot: [
          '(^|/)main\\.ts$', // Nest bootstrap entry point
          '\\.spec\\.ts$', // unit tests reference their subject, but guard anyway
          '\\.d\\.ts$', // ambient/type-only declarations
          '(^|/)(migrations?|scripts)/', // one-shot migration + script entry points
        ],
      },
      to: {},
    },
    {
      name: 'no-circular',
      severity: 'error',
      comment:
        'TypeORM bidirectional relations are deliberately circular (deferred via ' +
        'closure refs) — entities are exempt; everything else must stay acyclic.',
      from: { pathNot: '^src/database/entities' },
      to: { circular: true, pathNot: '^src/database/entities' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: 'tsconfig.json' },
    // Count `import type` edges: many modules here are pure type carriers
    // (run-plan/dag-plan/review-test.types) reached only via type-only imports.
    // Without this the cruiser sees them as orphans and mis-scopes the moat rules.
    tsPreCompilationDeps: true,
  },
};
