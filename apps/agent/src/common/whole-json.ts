/** The first `max` characters of `text`, one fewer where the last would be half an emoji; copied, as a slice keeps the whole text in memory. */
export function cutText(text: string, max: number): string {
  const last = text.length > max ? text.charCodeAt(max - 1) : 0;
  return Buffer.from(text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)).toString();
}
