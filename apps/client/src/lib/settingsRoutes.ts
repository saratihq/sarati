/** Each Settings page's address, for every link, return target and redirect that names one. */
export const SETTINGS_PAGE = {
  profile: "/settings",
  security: "/settings/security",
  keys: "/settings/keys",
  preferences: "/settings/preferences",
} as const;

/** The Settings page of organization `orgId`. */
export const orgSettingsPage = (orgId: string): string => `/settings/organizations/${orgId}`;
