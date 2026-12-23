import { expect, it } from "vite-plus/test";

import { notebookPlainText, notebookStreamText } from "./notebookOutput.ts";

it.each([
  ["Processing…\r\u001b[2KDone", "Done"],
  ["Status: waiting\r\u001b[9G\u001b[\0Kdone", "Status: done"],
  ["Status: waiting\u001b[7\0D\u001b[Kdone", "Status: done"],
  ["Status: waiting\r\u001b\0[9G\u001b[Kdone", "Status: done"],
  ["NOT READY\r\u001b[4P", "READY"],
  ["12 failed | done\rOK\u001b[7X!", "OK!       | done"],
  ["Status: waiting\r\u001b[9G\u001b[Kdone", "Status: done"],
  ["Status: waiting\u001b[7D\u001b[Kdone", "Status: done"],
  ["Status: waiting\u001b[1;9f\u001b[Kdone", "Status: done"],
  ["界界界界\twaiting\u001b[17G\u001b[Kdone", "界界界界        done"],
  ["12345678waiting\r\t\u001b[Kdone", "12345678done"],
  ["done\t\u001b[K", "done"],
  ["\t\t\t\u001b[1CX\u001b[K", " ".repeat(25) + "X"],
  [("\t".repeat(8) + "X\r\u001b[2K").repeat(20) + "Done", "Done"],
  ["\t".repeat(8) + "waiting" + "\u001b[1K".repeat(20) + "\r\u001b[2KDone", "Done"],
  ["\t".repeat(8) + "waiting" + "\rZ\u001b[72G\u001b[1K".repeat(100) + "\r\u001b[2KDone", "Done"],
  ["\t".repeat(8) + "waiting" + "\u001b[1K".repeat(20) + "\rZ\u001b[1Kdone\u001b[K", " done"],
  ["\u009b31mStatus: waiting\r\u009b9G\u009bKdone", "Status: done"],
  ["HELLO\u001b[s\u001b[1G\u001b[KX\u001b[u!", "X    !"],
  ["HELLO\u001b\u00007\u001b[1G\u001b[KX\u001b\u00008!", "X    !"],
  ["def\u001b[F\u001b[Kdone", "done"],
  ["A\u001b[31ḿ\u001b[K", "Á"],
  ["界界界\rABC\rX\u001b[KDone", "XDone"],
  ["界界界\rABC\rX\u001b[1K!", " !C 界"],
  ["\uD83D\0\uDE00\u001b[2G\u001b[K!", "\uD83D!"],
  ["keep\u001b]0;\u009b2K\u0007end", "keepend"],
  ["keep\u001b\0]0;\u009b2K\u0007end\u001b[K", "keepend"],
  ["keep\u001b]0;\u001b[2K\u0007end", "    end"],
  ["界".repeat(8_000) + "\rX".repeat(5_000) + "\r\u001b[2KDone", "Done"],
  ["á".repeat(110_000) + "\u001b[K".repeat(110_000) + "\r\u001b[2KDone", "Done"],
  [
    "a".repeat(1_000_000) + "\u001b[1K".repeat(1_000_000) + "\r" + "a".repeat(1_000_000),
    "a".repeat(1_000_000),
  ],
  ["a" + "\u001b[999999C\u001b[2Kb\u001b[1G".repeat(100_000), "a" + "b".repeat(100_000)],
  [
    "Before\nInstalling dependencies with npm\r\u001b[JInstalled\nInstalling tools\rReady\u009b0\0J\nAfter\n",
    "Before\nInstalled\nReady\nAfter\n",
  ],
  ["a\tb\u001b[J", "a\tb"],
  ["one\u001b]0;window\ntitle\u0007two\nworking\r\u001b[Jok", "onetwo\nok"],
  ["Result: FAIL\u001b[9`PASS", "Result: PASS"],
  ["Status: FAIL\r\u001b[8aPASS", "Status: PASS"],
  ["FAIL\rPAS\u001b[1b", "PASS"],
  ["=\u001b[79b\r\u001b[2C\u001b[KPASS", "==PASS"],
  ["ABCDE\r\u001b[X\u001b[C\u001b[b", "  CDE"],
  ["10%\b\b\b20%\b\b\b30%", "30%"],
  ["10%\u001b[3D20%", "20%"],
  ["a\tBAD\u001b[ZOK!", "a       OK!"],
  ["lint:   FAIL\r\u001b[IPASS", "lint:   PASS"],
  ["\u001b[I\u001b[5CX", " ".repeat(13) + "X"],
  ["FAIL\u001b[10I!\r\u001b[2K".repeat(30) + "lint:\u001b[IPASS", "lint:   PASS"],
  ["FAIL\u001b[10I!" + "\r\u001b[99X".repeat(30) + "\r\u001b[2KOK", "OK"],
  ["task: ready\r\u001b[6C\u001b[2@✓ ", "task: ✓ ready"],
  ["ready\r\u001b[2@✓ ", "✓ ready"],
  ["\u001b[1mbold\u001b(B\u001b[m text\n", "bold text\n"],
  ["\u001b8\ra\n", "a\n"],
  ["web: FAIL\u0085api: PASS\r\n", "web: FAIL\napi: PASS\r\n"],
  ["web: FAIL\u001bEapi: PASS\r\n", "web: FAIL\napi: PASS\r\n"],
  ["a\u001bPpay\u0085load\u001b\\b\u001b[K\n", "ab\n"],
  ["a\u001bPpayload\u001b\\\u0085b\u001b[K\n", "a\nb\n"],
])(
  "applies horizontal cursor movement and line erases in a notebook stream (%#)",
  (input, expected) => {
    expect(notebookStreamText(input)).toBe(expected);
  },
);

it.each([
  ["a\tbc\rXYZW", "XYZW    bc"],
  ["abcdefghij\r\tX", "abcdefghXj"],
  ["ab\u009b31mcdefg\th\rZ", "Zbcdefg h"],
  ["ab\u001b]0;title\u0007cdefg\th\rZ", "Zbcdefg h"],
  ["a\tb\rX\bY", "Y       b"],
])("uses tab stops in a carriage-return redraw (%#)", (input, expected) => {
  expect(notebookStreamText(input)).toBe(expected);
});

it.each([
  ["\u001b7", "\u001b8"],
  ["\u001b[s", "\u001b[u"],
  ["\u009bs", "\u009bu"],
])("replays a cursor restore within the same saved notebook line (%#)", (save, restore) => {
  expect(notebookStreamText(`Status: ${save}10%${restore}20%\nReady\n`)).toBe(
    "Status: 20%\nReady\n",
  );
  expect(notebookStreamText(`Status: ${save}10%\n${restore}20%\n`)).toBe("Status: 10%\n20%\n");
});

it("hides a terminal reset in a saved notebook stream, as it hides a screen clear", () => {
  // Python scripts clear the console with print("\033c"); the rows before it stay.
  expect(notebookStreamText("Epoch 1: loss 0.52\n\u001bcEpoch 2: loss 0.31\n")).toBe(
    "Epoch 1: loss 0.52\nEpoch 2: loss 0.31\n",
  );
  expect(notebookStreamText("\u001bcStatus: 10%\r\u001b[KStatus: done\n")).toBe("Status: done\n");
  // A reset's ESC also ends an open control string or CSI, so the text after it stays.
  expect(notebookStreamText("A\n\u001bPp\u001bcText\u001b[K\n")).toBe("A\nText\n");
  expect(notebookStreamText("A\n\u001b[\u001bcPASS\u001b[K\n")).toBe("A\nPASS\n");
});

it("bounds cursor padding across many short notebook lines", () => {
  const input = "\u001b[999999999C\u001b[Kb\n\u009b999999999G\u009bKc\n".repeat(200);
  const output = notebookStreamText(input);
  expect(output.length).toBeLessThanOrEqual(input.length + 400);
  expect(
    output
      .trim()
      .split("\n")
      .map((line) => line.trimStart()),
  ).toEqual(Array.from({ length: 200 }, () => ["b", "c"]).flat());
  expect(notebookStreamText("\u001b[999999999Id")).toBe(" ".repeat(256) + "d");
});

it("strips terminal control strings in a notebook stream without line edits", () => {
  expect(notebookStreamText("a\u001bPpayload\u001b\\b\n")).toBe("ab\n");
  expect(notebookStreamText("a\u001b_Ga=T;foo\rbar\u001b\\b\n")).toBe("ab\n");
  expect(
    notebookStreamText("a\u0090dcs\u009cb\u0098sos\u009c\u009epm\u009c\u009fapc\u009cc\n"),
  ).toBe("abc\n");
});

it("strips ESC-opened control strings that span lines", () => {
  // A sixel image is a DCS payload with one row per line; kitty graphics use APC.
  const sixel = "a\u001bPq#0;2;0;0;0\n#0!10~\u001b\\b\nnext\n";
  expect(notebookStreamText(sixel)).toBe("ab\nnext\n");
  expect(notebookPlainText(sixel)).toBe("ab\nnext\n");
  expect(notebookStreamText("a\u001b_Ga=T;foo\r\nbar\u001b\\b\u001b[K\n")).toBe("ab\n");
  // The string cancels an unfinished CSI before it, so the text after it stays.
  expect(notebookStreamText("a\u001b[12;34\u001bPpay\nload\u001b\\PASS\n")).toBe("aPASS\n");
  expect(notebookPlainText("a\u001b[12;34\u001bPpay\nload\u001b\\PASS\n")).toBe("aPASS\n");
  // Output cut off inside the payload hides the rest of it.
  expect(notebookStreamText("a\u001bPfirst\nsecond")).toBe("a");
  expect(notebookPlainText("a\u001bPfirst\nsecond")).toBe("a");
  // An unfinished 8-bit CSI before an ESC-opened control string is dropped as in plain text.
  const canceled = "a\u009b12;34\u001bPpay\nload\u001b\\PASS\n";
  expect(notebookStreamText(canceled)).toBe("aPASS\n");
  expect(notebookPlainText(canceled)).toBe("aPASS\n");
  expect(notebookStreamText("a\u009b12;34\u001bPfirst\nsecond")).toBe("a");
  // A CSI that interrupts the string and is itself canceled still goes through replay.
  expect(notebookStreamText("a\u001bPpay\nload\u001b[12;3\u001b[32mDone")).toBe("aDone");
});

it("drops unfinished CSI sequences canceled by a later escape", () => {
  expect(notebookStreamText("a\u001b[12;34\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u009b12;34\u001b\0Eb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001b[12;34\u001bEb\u001b[K\n")).toBe("a\nb\n");
  // A finished control string before ESC E is left for replay to hide, terminator included.
  expect(notebookStreamText("a\u001bPpay\u001b\\\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001b_Ga=T;foo\nbar\u001b\\\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("status: \u001b[12;34\u001b[32mOK\u001b[0m\n")).toBe("status: OK\n");
  expect(notebookStreamText("status: \u009b12;34\u001b[32mOK\u001b[K\n")).toBe("status: OK\n");
  // A carriage return inside the canceled CSI still runs, so the redraw replaces the row.
  expect(notebookStreamText("50%\u001b[1\r\u001b[K100%\n")).toBe("100%\n");
  expect(notebookPlainText("status: \u001b[12;34\u001b[32mOK\u001b[0m\n")).toBe("status: OK\n");
  expect(notebookPlainText("a\u001b[12;34\n\u001b[32mOK\u001b[0m\n")).toBe("a\nOK\n");
  expect(notebookPlainText("a\u001b]0;broken\n\u001b[12;34\u001b[32mOK\u001b[0m\n")).toBe(
    "a\u001b]0;broken\nOK\n",
  );
});

it("keeps rows between 8-bit control string bytes, which are letters in latin-1 text", () => {
  const series = "0 Bo\u009eena\n1 Anna\n2 c\u009cur\n3 x";
  expect(notebookPlainText(series)).toBe(series);
  expect(notebookStreamText(series)).toBe("0 Bo\n1 Anna\n2 c\u009cur\n3 x");
});
