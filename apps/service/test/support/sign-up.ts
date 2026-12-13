import type { Server } from 'node:http';

import request from 'supertest';

import type { CaughtMail, MailCatcher } from './mail-catcher';

/** The subject of a sign-up code email, and of the notice an address that already has an account gets instead. */
export const CODE_SUBJECT = 'Your Sarati code';
export const ACCOUNT_EXISTS_SUBJECT = 'You already have a Sarati account';

/** The code a sign-up code email carries, alone on its line. */
export function codeIn(mail: CaughtMail): string {
  const code = /^(\d{6})\r?$/m.exec(mail.text)?.[1];
  if (!code) throw new Error(`no code in the email "${mail.subject}"`);
  return code;
}

/** A sign-up through `body.invite_token` that waits for its code, confirmed with the code `catcher` received at its address: the verify answer. */
export async function signUpConfirmed(
  server: Server,
  catcher: MailCatcher,
  body: { email: string; password: string; name?: string; invite_token: string },
): Promise<request.Response> {
  const pending = await request(server).post('/api/auth/local/register').send(body).expect(202);
  const mail = await catcher.to(body.email.trim().toLowerCase(), CODE_SUBJECT);
  return request(server)
    .post('/api/auth/local/register/verify')
    .send({ challenge_id: pending.body.challenge_id as string, code: codeIn(mail) })
    .expect(201);
}
