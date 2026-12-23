import { defaultHighlightStyle, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { oneDarkHighlightStyle, Prec } from "@uiw/react-codemirror";

/** The library's colours too faint to read at 4.5:1, each with one close to it that isn't. */
const READABLE: Record<string, string> = {
  "#e06c75": "#e57d85",
  "#7d8799": "#919bac",
  "#c678dd": "#c97fdf",
  "#e40": "#cc3a00",
  "#085": "#007f4f",
  "#f00": "#d90000",
};

const readable = (style: HighlightStyle) =>
  HighlightStyle.define(style.specs.map((spec) => ({ ...spec, color: READABLE[spec.color as string] ?? spec.color })));

/** The library's code colours for each theme, with the faint ones replaced. */
export const codeStyles = { light: readable(defaultHighlightStyle), dark: readable(oneDarkHighlightStyle) };

/** {@link codeStyles} as an editor extension that wins over the built-in theme's. */
export const codeColours = {
  light: Prec.highest(syntaxHighlighting(codeStyles.light)),
  dark: Prec.highest(syntaxHighlighting(codeStyles.dark)),
};
