"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import * as api from "@/api/client";
import type { TemplateSetupNote } from "@/api/templates";

/** What became of a Google Sheet somebody had made for a field. */
export type MadeSheet =
  | { is: "making" }
  /** `bare` is one whose headings couldn't be written. */
  | { is: "made"; id: string; title: string; bare: boolean }
  /** It was turned down, so there is none. */
  | { is: "refused"; why: string }
  /** Nobody can tell whether there is one; `looked` once the person went to see. */
  | { is: "unclear"; why?: string; looked: boolean };

// The page that waited for its answer is gone.
const unanswered = (sheet: MadeSheet): MadeSheet => (sheet.is === "making" ? { is: "unclear", looked: false } : sheet);

/** By the field and the account it was made for, for as long as this tab is open: one press makes one sheet, whatever window it was pressed in, and a reload forgets none. */
export const useMadeSheets = create<Record<string, MadeSheet>>()(
  persist(() => ({}), {
    name: "sarati:made-sheets",
    storage: createJSONStorage(() => window.sessionStorage),
    merge: (kept) => Object.fromEntries(Object.entries((kept ?? {}) as Record<string, MadeSheet>).map(([key, sheet]) => [key, unanswered(sheet)])),
  }),
);

export const sheetKey = (scope: string, nodeId: string, field: string, connectionId: string | undefined): string => JSON.stringify([scope, nodeId, field, connectionId]);

const note = (key: string, sheet: MadeSheet): void => void useMadeSheets.setState({ [key]: sheet });

/** The person opened their Drive to see whether the sheet is there. */
export function lookedForSheet(key: string): void {
  const sheet = useMadeSheets.getState()[key];
  if (sheet?.is === "unclear") note(key, { ...sheet, looked: true });
}

// Turned down before anything was made: by the service, a limit or the app itself. Any other failure can have come after.
const TURNED_DOWN = new Set([400, 401, 403, 404, 429]);

function turnedDown(e: unknown): boolean {
  if (!(e instanceof api.ApiError)) return false;
  const { app_status } = (e.body ?? {}) as { app_status?: number };
  return TURNED_DOWN.has(app_status ?? e.status);
}

const act = async (action: string, parameters: Record<string, unknown>) =>
  (await api.testStep({ id: "sheet", node_type: `sheets.${action}`, parameters })).outputs.sheet as Record<string, unknown> | undefined;

/** Makes the sheet a template describes in the Google Drive of `connectionId`, with its headings and example rows; its id, or null where there is none to choose. */
export async function makeSheet(key: string, { title, columns, rows = [] }: NonNullable<TemplateSetupNote["make"]>, connectionId: string | undefined): Promise<string | null> {
  const before = useMadeSheets.getState()[key];
  if (before?.is === "making" || before?.is === "made" || (before?.is === "unclear" && !before.looked)) return null;
  note(key, { is: "making" });
  let made: Record<string, unknown> | undefined;
  try {
    made = await act("create_spreadsheet", { title, connectionId });
  } catch (e) {
    const why = e instanceof Error ? e.message.replace(/^sheets\.\w+ failed: /, "") : "";
    note(key, turnedDown(e) ? { is: "refused", why } : { is: "unclear", why, looked: false });
    return null;
  }
  const id = made?.spreadsheetId;
  if (typeof id !== "string" || id === "") {
    note(key, { is: "unclear", looked: false });
    return null;
  }
  const range = `A:${String.fromCharCode(64 + columns.length)}`;
  const bare = await act("insert_row", { spreadsheetId: id, range, values: [columns, ...rows], connectionId }).then(
    () => false,
    () => true,
  );
  note(key, { is: "made", id, title, bare });
  return id;
}
