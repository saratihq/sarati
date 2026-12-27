const LINK = /(?<!!)\[([^\]]*)\](?:\((?:[^()\s]*:\/)?\/[^)]*\)|\[\d+\])/g;
const LINK_TARGET = /\s*\[\d+\]:\s*\S+/g;
const ADDRESS = /`?\bhttps?:\/\/(?:[^\s`]*[^\s`.,;:!?)"'])?`?/gi;

/** An app's text with every Markdown link as its words alone; a picture's code stays, since it is there as an example. */
export function withoutLinks(text: string): string {
  return text.replace(LINK_TARGET, "").replace(LINK, "$1");
}

/** An app's own description of a step without its web addresses: a link keeps its words, a bare address becomes "…". */
export function withoutAddresses(text: string): string {
  return withoutLinks(text).replace(ADDRESS, "…");
}
