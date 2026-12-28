/** Where the Google Sheet of that id opens; null for anything else than an id. */
export const sheetPage = (id: unknown): string | null =>
  typeof id === "string" && /^[\w-]+$/.test(id) ? `https://docs.google.com/spreadsheets/d/${id}/edit` : null;
