const LINK = /(?<!!)\[([^\]]*)\](?:\(\s*(?:(?:[^()\s]*:\/|\.\.?)?\/|#)[^)]*\)|\[(?:\d+|[a-z]+)\])/gi;
const LINK_TARGET = /\s*\[\d+\]:\s*\S+/g;
const LINE_BREAK = /([^\s.,:;!?])?\s*<br\s*\/?>\s*/gi;
const TAG_IN_HELP = /<\/?[ab]\b[^>]*>/gi;
const ADDRESS = /`?\bhttps?:\/\/(?:[^\s`]*[^\s`.,;:!?)"'])?`?/gi;
const STYLE = /<style>[\s\S]*?<\/style>/gi;
/** A comment that marks a quote as a warning, with the quote's `>` and its heading. */
const NOTE = /<!--[\s\S]*?-->[\s>]*(?:#+\s*([^>]*?)\s*>\s*)?/g;
const TAG = /<\/?(?:p|div|span|code)\b[^>]*>/gi;
/** `**words**` that is bold; `(**text**)` stays, since it is there as an example. */
const BOLD = /(?<![\w*(])\*\*(?=\S)([^*]+?)\*\*(?![\w*)])/g;

/** An app's text with every Markdown link as its words alone and no HTML of a line break, bold or a link; a picture's code stays, since it is there as an example. */
export function withoutLinks(text: string): string {
  return text
    .replace(LINK_TARGET, "")
    .replace(LINK, "$1")
    .replace(LINE_BREAK, (_, last?: string) => (last ? `${last}. ` : " "))
    .replace(TAG_IN_HELP, "");
}

/** An app's own description of a step as plain words: a link keeps its words, a bare address becomes "…". */
export function withoutAddresses(text: string): string {
  const shown = text
    .replace(STYLE, "")
    .replace(NOTE, (_, heading?: string) => (heading ? `${heading}: ` : ""))
    .replace(TAG, "");
  return withoutLinks(shown).replace(BOLD, "$1").replace(ADDRESS, "…").trim();
}
