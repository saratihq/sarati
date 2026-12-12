import { render, type MailContent } from './letter';

/** The message `sarati-test-mail` sends. */
export function testMail(frontendUrl: string): MailContent {
  return render(
    {
      subject: 'Sarati test email',
      heading: 'Your Sarati can send email',
      paragraphs: [
        "sarati-test-mail sent this message to check this instance's mail settings. It arrived, so they work.",
      ],
    },
    frontendUrl,
  );
}
