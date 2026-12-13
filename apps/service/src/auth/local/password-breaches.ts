import type { BreachedPasswords } from './breached-passwords';
import type { PwnedPasswords } from './pwned-passwords';

/** The one answer to whether a password is breached, wherever one is set or rechecked: the bundled list on every instance, then, where OPEN_SIGNUP is on, Have I Been Pwned's range API. */
export class PasswordBreaches {
  constructor(
    private readonly list: BreachedPasswords,
    private readonly online: PwnedPasswords,
  ) {}

  /** Whether `password` is on the bundled list or, where the online check is on and answers, in a breach it counts. */
  async includes(password: string): Promise<boolean> {
    return this.list.includes(password) || (await this.online.includes(password));
  }
}
