/**
 * A project note is Markdown source, edited one source line per block. Each line keeps its exact
 * block prefix (`## `, `  * `, `- [x] `) beside its text, so a line the user never touched is
 * written back character for character, and Markdown this editor does not style stays literal text.
 */
export interface NoteLine {
  readonly prefix: string;
  readonly text: string;
}

export type NoteHeadingLevel = 1 | 2 | 3;

export type NoteLineFormat =
  | { readonly kind: "text" }
  | { readonly kind: "heading"; readonly level: NoteHeadingLevel }
  | { readonly kind: "bullet"; readonly indent: string; readonly marker: string }
  | {
      readonly kind: "task";
      readonly indent: string;
      readonly marker: string;
      readonly checked: boolean;
    };

/** A heading target without a level matches any heading and creates the default one. */
export type NoteFormatTarget =
  | { readonly kind: "heading"; readonly level?: NoteHeadingLevel }
  | { readonly kind: "bullet" }
  | { readonly kind: "task" };

const TEXT_FORMAT: NoteLineFormat = { kind: "text" };
const DEFAULT_HEADING_LEVEL: NoteHeadingLevel = 2;

// dotAll keeps a stray carriage return inside the text instead of failing the match.
const HEADING_LINE = /^(#{1,3} )(.*)$/s;
const LIST_LINE = /^([ \t]*[-*+] )(.*)$/s;
const TASK_BOX = /^(\[[ xX]\])(?: (.*))?$/s;
const PREFIX = /^(?:(#{1,3}) |([ \t]*)([-*+]) (?:\[([ xX])\] ?)?)$/;
const INDENT_STEP = "  ";

export function describeNotePrefix(prefix: string): NoteLineFormat {
  const match = PREFIX.exec(prefix);
  if (!match) return TEXT_FORMAT;
  const [, hashes, indent = "", marker = "-", check] = match;
  if (hashes !== undefined) return { kind: "heading", level: hashes.length as NoteHeadingLevel };
  if (check === undefined) return { kind: "bullet", indent, marker };
  return { kind: "task", indent, marker, checked: check !== " " };
}

export function notePrefix(format: NoteLineFormat): string {
  switch (format.kind) {
    case "text":
      return "";
    case "heading":
      return `${"#".repeat(format.level)} `;
    case "bullet":
      return `${format.indent}${format.marker} `;
    case "task":
      return `${format.indent}${format.marker} [${format.checked ? "x" : " "}] `;
  }
}

function splitSource(source: string): NoteLine {
  const heading = HEADING_LINE.exec(source);
  if (heading) return { prefix: heading[1]!, text: heading[2]! };
  const list = LIST_LINE.exec(source);
  if (!list) return { prefix: "", text: source };
  const box = TASK_BOX.exec(list[2]!);
  if (!box) return { prefix: list[1]!, text: list[2]! };
  // `- [ ]` with nothing after it is an empty task; the missing space stays missing on the way out.
  return box[2] === undefined
    ? { prefix: `${list[1]}${box[1]}`, text: "" }
    : { prefix: `${list[1]}${box[1]} `, text: box[2] };
}

// Text that would read back as a different block once joined to its prefix: `# x` in a plain line
// (after undoing the automatic heading), or `[ ] x` in a bullet. Leading backslashes are skipped so
// text that already starts with one escapes the same way.
function readsAsOtherBlock(prefix: string, text: string): boolean {
  const bare = text.replace(/^\\+/, "");
  const format = describeNotePrefix(prefix);
  if (format.kind === "text") return splitSource(bare).prefix !== "";
  return format.kind === "bullet" && TASK_BOX.test(bare);
}

export function splitNoteLine(source: string): NoteLine {
  const line = splitSource(source);
  return line.text.startsWith("\\") && readsAsOtherBlock(line.prefix, line.text.slice(1))
    ? { prefix: line.prefix, text: line.text.slice(1) }
    : line;
}

export function joinNoteLine({ prefix, text }: NoteLine): string {
  if (text === "") return prefix;
  const separator = prefix === "" || prefix.endsWith(" ") ? "" : " ";
  return `${prefix}${separator}${readsAsOtherBlock(prefix, text) ? "\\" : ""}${text}`;
}

export function parseNoteLines(value: string): NoteLine[] {
  return value.split("\n").map(splitNoteLine);
}

export function serializeNoteLines(lines: ReadonlyArray<NoteLine>): string {
  return lines.map(joinNoteLine).join("\n");
}

export function matchesNoteFormat(format: NoteLineFormat, target: NoteFormatTarget): boolean {
  if (format.kind !== "heading" || target.kind !== "heading") return format.kind === target.kind;
  return target.level === undefined || format.level === target.level;
}

/** The prefix that turns a line into `target`, keeping a list line's indent and marker. */
export function convertNotePrefix(prefix: string, target: NoteFormatTarget): string {
  const format = describeNotePrefix(prefix);
  if (target.kind === "heading") {
    return notePrefix({ kind: "heading", level: target.level ?? DEFAULT_HEADING_LEVEL });
  }
  if (format.kind === target.kind) return prefix;
  const { indent, marker } =
    format.kind === "bullet" || format.kind === "task" ? format : { indent: "", marker: "-" };
  return notePrefix(
    target.kind === "bullet"
      ? { kind: "bullet", indent, marker }
      : { kind: "task", indent, marker, checked: false },
  );
}

/** The prefix of the line Enter opens below a list line: the same list, unchecked. */
export function continueNotePrefix(prefix: string): string {
  const format = describeNotePrefix(prefix);
  return format.kind === "task" ? notePrefix({ ...format, checked: false }) : prefix;
}

export function setNoteChecked(prefix: string, checked: boolean): string {
  return prefix.replace(/\[[ xX]\]/, checked ? "[x]" : "[ ]");
}

export function noteIndentDepth(format: NoteLineFormat): number {
  if (format.kind !== "bullet" && format.kind !== "task") return 0;
  let columns = 0;
  for (const character of format.indent) columns += character === "\t" ? INDENT_STEP.length : 1;
  return Math.floor(columns / INDENT_STEP.length);
}

export function indentNotePrefix(prefix: string): string {
  return `${INDENT_STEP}${prefix}`;
}

/** One level less indentation, or null for a prefix that has none to give up. */
export function outdentNotePrefix(prefix: string): string | null {
  const outdented = prefix.replace(/^(?: {1,2}|\t)/, "");
  return outdented === prefix ? null : outdented;
}

export interface NoteLineCut {
  readonly line: NoteLine;
  readonly offset: number;
}

/**
 * The lines left after pasted Markdown replaces the range from `head` to `tail`, and where the caret
 * lands. A paste at the start of a line takes the pasted line's own block style; one after other
 * text stays literal. Text after the paste continues the line it was cut from, like Enter does.
 */
export function pasteNoteSource(
  head: NoteLineCut,
  tail: NoteLineCut,
  source: string,
): { lines: NoteLine[]; caret: { line: number; offset: number } } {
  const pasted = source.replace(/\r\n?/g, "\n").split("\n");
  const before = head.line.text.slice(0, head.offset);
  const after = tail.line.text.slice(tail.offset);
  const parsed = pasted.map(splitNoteLine);
  const first = parsed[0]!;
  const lines: NoteLine[] = [
    before !== ""
      ? { prefix: head.line.prefix, text: before + pasted[0]! }
      : first.prefix !== ""
        ? first
        : { prefix: head.line.prefix, text: first.text },
    ...parsed.slice(1),
  ];
  const lastIndex = lines.length - 1;
  const last = lines[lastIndex]!;
  lines[lastIndex] = {
    prefix:
      lastIndex > 0 && last.prefix === "" ? continueNotePrefix(tail.line.prefix) : last.prefix,
    text: last.text + after,
  };
  return { lines, caret: { line: lastIndex, offset: last.text.length } };
}
