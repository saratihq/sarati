import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';

import { errorMessage } from '../common/error-message';
import { ShutdownDeadline, settlesWithin } from '../common/shutdown-deadline';
import { cleanProviderText, MailError, MailThrottled, MailUnavailable } from './mail-errors';
import { Mailer, type MailEnvelope } from './mailer';
import type { MailContent } from './templates/letter';

/** How long a send the provider was unavailable for, or throttled, waits before each try again. */
export const MAIL_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000];

const retryable = (err: unknown): boolean => err instanceof MailUnavailable || err instanceof MailThrottled;

/** Sends a message once the transaction that owes it has committed, off the request that asked, so every answer takes the same time whatever it mails; it holds no lock while it sends. */
@Injectable()
export class MailDispatcher implements OnModuleDestroy {
  private readonly logger = new Logger('Mail');
  private readonly sending = new Set<Promise<void>>();

  constructor(
    private readonly mailer: Mailer,
    private readonly deadline: ShutdownDeadline,
  ) {}

  /** Send what `compose` writes to `envelope.to`, trying again after each of {@link MAIL_RETRY_DELAYS_MS} while the provider is unavailable or throttles it. */
  dispatch(envelope: MailEnvelope, compose: () => Promise<MailContent>): void {
    const sent: Promise<void> = this.deliver(envelope, compose).finally(() => this.sending.delete(sent));
    this.sending.add(sent);
  }

  /** Waits, within the stop's deadline, for every message still being sent. */
  async onModuleDestroy(): Promise<void> {
    await settlesWithin(Promise.all(this.sending), this.deadline.remainingMs());
  }

  private async deliver(envelope: MailEnvelope, compose: () => Promise<MailContent>): Promise<void> {
    const named = `${envelope.purpose} ${envelope.ref}`;
    try {
      const content = await compose();
      for (const delay of [0, ...MAIL_RETRY_DELAYS_MS]) {
        if (delay > 0 && !(await this.waited(delay))) {
          this.logger.warn(`The service is stopping, so ${named} was not emailed`);
          return;
        }
        try {
          await this.mailer.send(envelope, () => content);
          return;
        } catch (err) {
          if (!retryable(err)) throw err;
        }
      }
      this.logger.warn(`Gave up emailing ${named} after ${MAIL_RETRY_DELAYS_MS.length + 1} tries`);
    } catch (err) {
      // The mailer has already logged its own refusals; anything else is named here, addresses taken out.
      if (!(err instanceof MailError)) {
        this.logger.error(`Could not email ${named}: ${cleanProviderText(errorMessage(err))}`);
      }
    }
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
