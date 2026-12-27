/** What a workflow is called until somebody names it. */
export const UNTITLED_WORKFLOW = "Untitled workflow";

/** Whether nobody has named it yet; the second such workflow has a number too. */
export const isUntitled = (name: string): boolean => name === "" || /^Untitled workflow( \d+)?$/.test(name);

/** `name`, or with the first free number behind it where `taken` has it already: "Leads", "Leads 2", "Leads 3". */
export function numbered(name: string, taken: string[]): string {
  if (!taken.includes(name)) return name;
  let n = 2;
  while (taken.includes(`${name} ${n}`)) n++;
  return `${name} ${n}`;
}
