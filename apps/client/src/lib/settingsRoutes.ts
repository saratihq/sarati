/** Each Settings page's address, for every link, return target and redirect that names one. */
export const SETTINGS_PAGE = {
  profile: "/settings",
  security: "/settings/security",
  keys: "/settings/keys",
  preferences: "/settings/preferences",
} as const;

/** Where a workspace's variables are set. */
export const VARIABLES_PAGE = "/integrations?picker=0#variables";
/** Where an environment's accounts are set, without the picker of apps in front. */
export const ENVIRONMENTS_PAGE = "/integrations?picker=0#environments";

/** The Settings page of organization `orgId`. */
export const orgSettingsPage = (orgId: string): string => `/settings/organizations/${orgId}`;
