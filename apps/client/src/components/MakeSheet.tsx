"use client";

import { FieldNote } from "@/components/StepField";
import { Button } from "@/components/ui/button";
import type { TemplateSetupNote } from "@/api/templates";
import { sentenced } from "@/lib/format";
import { sheetPage } from "@/lib/sheetPage";
import { lookedForSheet, type MadeSheet } from "@/store/useMadeSheets";

type Make = NonNullable<TemplateSetupNote["make"]>;

const DRIVE = "https://drive.google.com/drive/recent";
const NOTE = { className: "text-[11px] leading-snug m-0 mt-1", style: { color: "var(--orchestr-ink-subtle)" } };
const WARNED = { ...NOTE, style: { color: "var(--orchestr-warning)" } };

const list = (words: string[]) => new Intl.ListFormat("en-GB").format(words);

function Elsewhere({ href, children, onClick }: { href: string; children: string; onClick?: () => void }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" onClick={onClick} className="underline underline-offset-2" style={{ color: "var(--orchestr-ink)" }}>
      {children}
    </a>
  );
}

/** The sheet that was made: where it is, and what it lacks. */
export function SheetMade({ sheet, columns }: { sheet: Extract<MadeSheet, { is: "made" }>; columns: string[] }) {
  const page = sheetPage(sheet.id);
  return (
    <>
      <FieldNote role="status" {...NOTE}>
        {`“${sheet.title}” is in your Google Drive. `}
        {page && <Elsewhere href={page}>Open it</Elsewhere>}
      </FieldNote>
      {sheet.bare && <FieldNote {...WARNED}>{`Its headings couldn't be written. Put ${list(columns)} in its first row.`}</FieldNote>}
    </>
  );
}

/** The button that makes the sheet a template describes, over what a press will do and what became of the last one. */
export default function MakeSheet({ make, sheet, sheetKey, onMake }: { make: Make; sheet: MadeSheet | undefined; sheetKey: string; onMake: () => void }) {
  const making = sheet?.is === "making";
  const unclear = sheet?.is === "unclear" ? sheet : undefined;
  const examples = make.rows?.length ?? 0;
  const what = `“${make.title}” in your Google Drive${examples > 0 ? `, with ${examples === 1 ? "an example row" : `${examples} example rows`}` : ""}`;
  return (
    <div className="mt-2">
      {(!unclear || unclear.looked) && (
        <>
          <Button variant="secondary" size="sm" onClick={onMake} pending={making}>
            Make a sheet for me
          </Button>
          <p {...NOTE}>{making ? `Making ${what}…` : `Creates ${what}.`}</p>
        </>
      )}
      <div role="status">
        {sheet?.is === "refused" && <p {...WARNED}>{`No sheet was made. ${sentenced(sheet.why)}`}</p>}
        {unclear && !unclear.looked && (
          <p {...WARNED}>
            {`It isn't clear whether “${make.title}” was made. ${unclear.why ? `${sentenced(unclear.why)} ` : ""}`}
            <Elsewhere href={DRIVE} onClick={() => lookedForSheet(sheetKey)}>
              Look in your Google Drive first
            </Elsewhere>
          </p>
        )}
      </div>
    </div>
  );
}
