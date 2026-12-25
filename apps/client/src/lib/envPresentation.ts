// Environment & tag PRESENTATION — the client cell of the invariant vault.
// Vault rule: meaning derives from FLAGS and ids (`is_prod`); names are display only.

const TAG_COLORS: Record<string, { bg: string; text: string }> = {
  prod: { bg: "var(--orchestr-success-tint)", text: "var(--orchestr-success)" },
  production: { bg: "var(--orchestr-success-tint)", text: "var(--orchestr-success)" },
  uat: { bg: "var(--orchestr-warning-tint)", text: "var(--orchestr-warning)" },
  staging: { bg: "var(--orchestr-info-tint)", text: "var(--orchestr-info)" },
  dev: { bg: "var(--orchestr-violet-tint)", text: "var(--orchestr-violet)" },
  latest: { bg: "var(--orchestr-accent-tint)", text: "var(--orchestr-ink-subtle)" },
};

/** An environment's colours while its workflow is switched off and nothing starts there. */
export const OFF_TAG_COLOR = { bg: "var(--orchestr-accent-tint)", text: "var(--orchestr-ink-subtle)" } as const;

export function getTagColor(tag: string): { bg: string; text: string } {
  return TAG_COLORS[tag] || { bg: "var(--orchestr-accent-tint)", text: "var(--orchestr-ink-muted)" };
}

/** Predefined environments: locked name, undeletable. */
export function isProtectedEnv(env: { is_prod: boolean; name: string }): boolean {
  return env.is_prod || env.name === "uat";
}
