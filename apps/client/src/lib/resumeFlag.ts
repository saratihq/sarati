/** `page`, asking it to take up again what `flag` names: where a confirm-it's-you round trip comes back to. */
export const resumeHref = (page: string, flag: string): string => `${page}?${flag}=1`;

/** Whether this page was opened to take up again what `flag` names, taking the flag off the address so a reload doesn't. */
export function takeResumeFlag(flag: string): boolean {
  const url = new URL(window.location.href);
  if (url.searchParams.get(flag) !== "1") return false;
  url.searchParams.delete(flag);
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  return true;
}
