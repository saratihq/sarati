"use client";

import { useMemo } from "react";
import CodeMirror, { EditorView, Prec } from "@uiw/react-codemirror";
import { javascript } from "@codemirror/lang-javascript";
import { useTheme } from "next-themes";
import { codeColours } from "@/lib/codeColours";
import { useFieldNameId, useFieldProps } from "@/components/StepField";

export interface CodeMirrorEditorProps {
  value: string;
  /** Drives the language mode (TS is type-stripped before it runs). */
  language: "js" | "ts";
  onChange: (value: string) => void;
}

/** Frame overlay only — token colours come from `codeColours`, over @uiw's built-in light/dark themes. */
const frame = EditorView.theme({
  "&": {
    fontSize: "11px",
    borderRadius: "0.5rem",
    border: "1px solid var(--orchestr-line)",
    /* Tinted with the theme's own chrome ink so the well recesses in both themes. */
    background: "rgb(var(--orchestr-chrome-rgb) / 0.05)",
    overflow: "hidden",
  },
  "&.cm-focused": { outline: "2px solid var(--orchestr-focus)", outlineOffset: "2px" },
  ".cm-scroller": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    lineHeight: "1.5",
  },
  ".cm-content": { caretColor: "var(--orchestr-ink)" },
  ".cm-gutters": {
    background: "transparent",
    border: "none",
  },
  ".cm-activeLine": { background: "rgb(var(--orchestr-chrome-rgb) / 0.04)" },
  ".cm-activeLineGutter": { background: "rgb(var(--orchestr-chrome-rgb) / 0.04)" },
});

// Above the built-in dark theme, whose own line numbers are too faint.
const lineNumbers = Prec.highest(EditorView.theme({ ".cm-gutters": { color: "var(--orchestr-ink-subtle)" } }));

/** CodeMirror surface for the Code node snippet; must load behind an `ssr:false` boundary. */
export default function CodeMirrorEditor({ value, language, onChange }: CodeMirrorEditorProps) {
  // `resolvedTheme`, not `theme`: it collapses "system" to the concrete light/dark the palette needs.
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === "light" ? "light" : "dark";
  const { id, "aria-describedby": describedBy, "aria-required": required } = useFieldProps();
  const nameId = useFieldNameId();
  // On the editable text itself: its box isn't what holds the focus.
  const field = useMemo(
    () =>
      EditorView.contentAttributes.of({
        ...(id && { id }),
        ...(nameId && { "aria-labelledby": nameId }),
        ...(describedBy && { "aria-describedby": describedBy }),
        ...(required && { "aria-required": "true" }),
      }),
    [id, nameId, describedBy, required],
  );
  // Rebuild the language extension when the mode flips so TS syntax parses.
  const extensions = useMemo(
    () => [javascript({ typescript: language === "ts", jsx: false }), frame, lineNumbers, codeColours[theme], EditorView.lineWrapping, field],
    [language, theme, field],
  );
  return (
    // Escape stays with the editor: CodeMirror's Escape-then-Tab is how keyboard focus leaves it.
    <div
      data-testid="code-editor"
      onKeyDown={(e) => {
        if (e.key === "Escape") e.preventDefault();
      }}
    >
      <CodeMirror
        value={value}
        onChange={onChange}
        theme={theme}
        extensions={extensions}
        minHeight="140px"
        maxHeight="360px"
        basicSetup={{
          lineNumbers: true,
          foldGutter: false,
          highlightActiveLine: true,
          autocompletion: false,
          searchKeymap: false,
        }}
      />
    </div>
  );
}
