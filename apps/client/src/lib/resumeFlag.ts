/** `page`, asking it to take up again what `flag` names, with `params` beside it: where a confirm-it's-you round trip comes back to. */
export function resumeHref(page: string, flag: string, params: Record<string, string> = {}): string {
  return `${page}?${new URLSearchParams({ [flag]: "1", ...params }).toString()}`;
}

/** The value of `name` this page was opened with, taken off the address so a reload doesn't see it again; null when there is none. */
export function takeResumeParam(name: string): string | null {
  const url = new URL(window.location.href);
  const value = url.searchParams.get(name);
  if (value === null) return null;
  url.searchParams.delete(name);
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  return value;
}

/** Whether this page was opened to take up again what `flag` names, taking the flag off the address so a reload doesn't. */
export const takeResumeFlag = (flag: string): boolean => takeResumeParam(flag) === "1";
