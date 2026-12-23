/** How a run is carried out: false for real, else dry, and whether its steps may use accounts and keys. */
export type DryRun = false | { readsAccounts: boolean };

/** Whether a run's steps are held back from every account and key, one typed into a step included: a dry run that doesn't say it may use them is. */
export function holdsAccountsBack(dryRun: DryRun | undefined): boolean {
  return !!dryRun && dryRun.readsAccounts !== true;
}
