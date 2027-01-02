const ADDRESS = /(https:\/\/\S*[^\s.,;:!?)”"'])/;

/** A text of ours with each web address in it as a link that opens in a new tab, written without its `https://`. */
export default function LinkedText({ text }: { text: string }) {
  return text.split(ADDRESS).map((part, i) =>
    ADDRESS.test(part) ? (
      <a key={i} href={part} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2" style={{ color: "var(--orchestr-ink)" }}>
        {part.slice("https://".length)}
      </a>
    ) : (
      part
    ),
  );
}
