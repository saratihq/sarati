import { startMailCatcher } from './support/mail-catcher';

const PORT = 2525;

async function main(): Promise<void> {
  const catcher = await startMailCatcher({ port: PORT });
  process.stdout.write(
    `Catching mail on 127.0.0.1:${catcher.port} — set SMTP_HOST=127.0.0.1 SMTP_PORT=${catcher.port} EMAIL_FROM="Sarati <no-reply@example.com>"\n`,
  );
  for (;;) {
    const mail = await catcher.next(2 ** 31 - 1);
    process.stdout.write(
      [`\n--- ${mail.subject}`, `From: ${mail.from}`, `To: ${mail.to.join(', ')}`, '', mail.text].join('\n'),
    );
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
