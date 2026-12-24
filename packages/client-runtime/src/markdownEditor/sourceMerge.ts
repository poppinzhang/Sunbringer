import { diffArrays } from "diff";

// Han and kana have no spaces between words, so each character stands alone. Otherwise one edit in
// a sentence would replace all of it.
const TOKEN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}\p{M}]+|[^\S\r\n]+|\r?\n|[\s\S]/gu;

const tokensOf = (text: string): string[] => text.match(TOKEN) ?? [];

/** Replaces the base tokens from `from` up to `to` with `text`. */
interface Change {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

function changesTo(base: readonly string[], text: string): Change[] {
  const changes: Change[] = [];
  let at = 0;
  let open: { from: number; to: number; text: string } | null = null;
  for (const part of diffArrays(base as string[], tokensOf(text))) {
    if (!part.added && !part.removed) {
      at += part.value.length;
      open = null;
      continue;
    }
    if (!open) changes.push((open = { from: at, to: at, text: "" }));
    if (part.added) open.text += part.value.join("");
    else open.to = at += part.value.length;
  }
  return changes;
}

const distance = (left: Change, right: Change) =>
  Math.max(0, left.from - right.to, right.from - left.to);

/**
 * Carries an edit from what the serializer printed over to the author's source.
 *
 * `printed` and `edited` come from the serializer, before and after the edit. `source` says the same
 * as `printed` in the author's own style: other bullets, a bare URL, an unescaped `&`. The result
 * keeps that style wherever the edit did not reach.
 */
export function planMarkdownMerge(source: string, printed: string, edited: string) {
  const base = tokensOf(printed);
  const edits = changesTo(base, edited);
  const style = changesTo(base, source)
    .map((change) => ({
      change,
      distance: Math.min(...edits.map((edit) => distance(change, edit))),
    }))
    .sort((left, right) => right.distance - left.distance)
    .map(({ change }) => change);

  /**
   * One way to merge. It is a guess about text, so the caller has to parse the result and check
   * that it says the same as `edited`. If it does not, the style closest to the edit is the likely
   * reason, and `dropped` leaves out that many of those style changes.
   */
  const merge = (options: {
    readonly dropped: number;
    /** Where both sides add text at one place, whether the edit comes first. */
    readonly editFirst: boolean;
    readonly rewriteAdded?: ((text: string) => string) | undefined;
  }): string => {
    const added = Array.from({ length: base.length + 1 }, () => ({ style: "", edit: "" }));
    const keptByStyle = base.map(() => true);
    const keptByEdit = base.map(() => true);
    for (const { from, to, text } of style.slice(0, style.length - options.dropped)) {
      added[from]!.style = text;
      keptByStyle.fill(false, from, to);
    }
    for (const { from, to, text } of edits) {
      added[from]!.edit = options.rewriteAdded?.(text) ?? text;
      keptByEdit.fill(false, from, to);
    }
    return added
      .map(({ style: own, edit }, index) => {
        // Style inside deleted text goes with that text.
        const inDeleted =
          index > 0 && index < base.length && !keptByEdit[index - 1] && !keptByEdit[index];
        const kept = index < base.length && keptByStyle[index] && keptByEdit[index];
        const parts = options.editFirst
          ? [edit, inDeleted ? "" : own]
          : [inDeleted ? "" : own, edit];
        return parts.join("") + (kept ? base[index]! : "");
      })
      .join("");
  };
  return { merge, styleChanges: style.length };
}
