const LINK = /\[([^\]]*)\](?:\([^()\s]*:\/\/[^)]*\)|\[\d+\])/g;
const LINK_TARGET = /\s*\[\d+\]:\s*\S+/g;
const ADDRESS = /`?\bhttps?:\/\/(?:[^\s`]*[^\s`.,;:!?)"'])?`?/gi;

/** An app's own description of a step without its web addresses: a link keeps its words, a bare address becomes "…". */
export function withoutAddresses(text: string): string {
  return text.replace(LINK_TARGET, "").replace(LINK, "$1").replace(ADDRESS, "…");
}
