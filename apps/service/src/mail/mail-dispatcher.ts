import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';

import { errorMessage } from '../common/error-message';
import { ShutdownDeadline, settlesWithin } from '../common/shutdown-deadline';
import { cleanProviderText, MailError, MailThrottled, MailUnavailable } from './mail-errors';
import { UNAVAILABLE_PAUSE_MS } from './mail-pause';
import { Mailer, type MailEnvelope } from './mailer';
import type { MailContent } from './templates/letter';

/** How long a send the provider was unavailable for, or throttled, waits before each try again, at least. */
export const MAIL_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000];

/** The most each wait in {@link MAIL_RETRY_DELAYS_MS} is stretched by at random, as a share of it, so sends refused together are not all tried again at once. */
export const MAIL_RETRY_JITTER = 0.2;

const retryable = (err: unknown): boolean => err instanceof MailUnavailable || err instanceof MailThrottled;
const jittered = (ms: number): number => ms * (1 + Math.random() * MAIL_RETRY_JITTER);

/** Sends a message once the transaction that owes it has committed, off the request that asked, so every answer takes the same time whatever it mails; it holds no lock while it sends. */
@Injectable()
export class MailDispatcher implements OnModuleDestroy {
  private readonly logger = new Logger('Mail');
  private readonly sending = new Set<Promise<void>>();

  constructor(
    private readonly mailer: Mailer,
    private readonly deadline: ShutdownDeadline,
  ) {}

  /** Send what `compose` writes to `envelope.to`, trying again after each of {@link MAIL_RETRY_DELAYS_MS} while the provider is unavailable or throttles it; once the last try finds it unavailable, mail pauses for {@link UNAVAILABLE_PAUSE_MS}. `unsent` runs once it is given up and no try can have sent it; a try whose answer was lost may have. */
  dispatch(
    envelope: MailEnvelope,
    compose: () => Promise<MailContent>,
    unsent?: () => Promise<unknown>,
  ): void {
    const sent: Promise<void> = this.deliver(envelope, compose, unsent).finally(() =>
      this.sending.delete(sent),
    );
    this.sending.add(sent);
  }

  /** Waits, within the stop's deadline, for every message still being sent. */
  async onModuleDestroy(): Promise<void> {
    await settlesWithin(Promise.all(this.sending), this.deadline.remainingMs());
  }

  private async deliver(
    envelope: MailEnvelope,
    compose: () => Promise<MailContent>,
    unsent?: () => Promise<unknown>,
  ): Promise<void> {
    if ((await this.maySend(envelope, compose)) || !unsent) return;
    try {
      await unsent();
    } catch (err) {
      this.logger.error(
        `Could not note that ${envelope.purpose} ${envelope.ref} was not emailed: ${cleanProviderText(errorMessage(err))}`,
      );
    }
  }

  // Every try of one message; whether it may have been sent.
  private async maySend(envelope: MailEnvelope, compose: () => Promise<MailContent>): Promise<boolean> {
    const named = `${envelope.purpose} ${envelope.ref}`;
    let mayBeOut = false;
    try {
      const content = await compose();
      let last: unknown;
      for (const delay of [0, ...MAIL_RETRY_DELAYS_MS]) {
        if (delay > 0 && !(await this.waited(jittered(delay)))) {
          this.logger.warn(`The service is stopping, so ${named} was not emailed`);
          return mayBeOut;
        }
        try {
          return (await this.mailer.send(envelope, () => content)).sent || mayBeOut;
        } catch (err) {
          mayBeOut ||= !(err instanceof MailError && err.surelyUnsent);
          if (!retryable(err)) throw err;
          last = err;
        }
      }
      if (last instanceof MailUnavailable) {
        this.mailer.pauseFor({ reason: 'unavailable', until: new Date(Date.now() + UNAVAILABLE_PAUSE_MS) });
      }
      this.logger.warn(`Gave up emailing ${named} after ${MAIL_RETRY_DELAYS_MS.length + 1} tries`);
    } catch (err) {
      // The mailer has already logged its own refusals; anything else is named here, addresses taken out.
      if (!(err instanceof MailError)) {
        this.logger.error(`Could not email ${named}: ${cleanProviderText(errorMessage(err))}`);
      }
    }
    return mayBeOut;
  }

  // False once the service starts stopping, so a retry never holds up a stop.
  private waited(ms: number): Promise<boolean> {
    const { signal } = this.deadline;
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(false);
      const stop = (): void => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', stop);
        resolve(true);
      }, ms);
      timer.unref();
      signal.addEventListener('abort', stop, { once: true });
    });
  }
}
