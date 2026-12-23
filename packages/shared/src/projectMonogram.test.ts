import { describe, expect, it } from "vite-plus/test";

import { countProjectMonogramGraphemes, projectMonogram } from "./projectMonogram.ts";

describe("projectMonogram", () => {
  it("uses two letters for Latin names", () => {
    expect(projectMonogram("Paseo")).toBe("PO");
    expect(projectMonogram("OpenLess")).toBe("OS");
    expect(projectMonogram("Auto Monogram")).toBe("AM");
    expect(projectMonogram("web2 app")).toBe("W2");
    expect(projectMonogram("Café Ünïcode")).toBe("CÜ");
  });

  it("keeps the second initial when the first uppercases to several letters", () => {
    expect(projectMonogram("ß2")).toBe("S2");
  });

  it("keeps Thai and Lao sara am whole", () => {
    expect(projectMonogram("สำนักงาน")).toBe("สน");
    expect(projectMonogram("ສຳນັກງານ")).toBe("ສນ");
    expect(projectMonogram("น้ำใส ทำ")).toBe("น้ท");
  });

  it("uses one character for CJK names", () => {
    expect(projectMonogram("健康顾问")).toBe("健");
    expect(projectMonogram("定时任务与编排")).toBe("定");
    expect(projectMonogram("ひらがな")).toBe("ひ");
    expect(projectMonogram("カタカナ")).toBe("カ");
    expect(projectMonogram("건강 상담")).toBe("건");
    expect(projectMonogram("〆切管理")).toBe("〆");
    expect(projectMonogram("ー長")).toBe("ー");
    expect(projectMonogram("か\u309Aな")).toBe("か\u309A");
  });

  it("keeps combining marks attached to their letter", () => {
    expect(projectMonogram("v\u0301elo")).toBe("V\u0301O");
    expect(projectMonogram("สวัสดี")).toBe("สดี");
    expect(projectMonogram("ǰava")).toBe("J\u030CA");
    expect(projectMonogram("क्षेत्र योजना")).toBe("क्षेयो");
    expect(projectMonogram("क्\u200Dषेत्र योजना")).toBe("क्\u200Dषेयो");
    expect(projectMonogram("वाक्X")).toBe("वाX");
    expect(projectMonogram("वाक्\u200DAPI2")).toBe("वाA");
  });

  it("keeps conjuncts intact in other Brahmic scripts", () => {
    expect(projectMonogram("ক্ষমা")).toBe("ক্ষমা");
    expect(projectMonogram("ਪ੍ਰੀਤ")).toBe("ਪ੍ਰੀਤ");
    expect(projectMonogram("ક્ષમા")).toBe("ક્ષમા");
    expect(projectMonogram("କ୍ଷମା")).toBe("କ୍ଷମା");
    expect(projectMonogram("క్షమ")).toBe("క్షమ");
    expect(projectMonogram("ಕ್ಷಮೆ")).toBe("ಕ್ಷಮೆ");
    expect(projectMonogram("ক্\u200Dষমা দল")).toBe("ক্\u200Dষদ");
    expect(projectMonogram("क्\u200Dবাংলা দল")).toBe("क्দ");
    expect(projectMonogram("ශ්\u200Dරී")).toBe("ශ්\u200Dරී");
    expect(projectMonogram("ශ්\u200Dරී ලංකා")).toBe("ශ්\u200Dරීලං");
    expect(projectMonogram("ප්\u200Dරොජෙක්ට්")).toBe("ප්\u200Dරොට්");
    expect(projectMonogram("ක්\u200DAPI2")).toBe("ක්A");
    expect(projectMonogram("ക്ഷേമം")).toBe("ക്ഷേമം");
    expect(projectMonogram("പ്രോജക്റ്റ്")).toBe("പ്രോക്റ്റ്");
    expect(projectMonogram("ഓര്\u200Dമ")).toBe("ഓമ");
    expect(projectMonogram("\u1000\u1039\u1000 Alpha")).toBe("\u1000\u1039\u1000A");
    expect(projectMonogram("\u1B13\u1B44\u1B31 Alpha")).toBe("\u1B13\u1B44\u1B31A");
    expect(projectMonogram("\u1000\u1039\u1000")).toBe("\u1000\u1039\u1000");
    expect(projectMonogram("\u1B05\u1B44")).toBe("\u1B05\u1B44\u1B05\u1B44");
    expect(projectMonogram("\uA98F\uA9C0\uA9B1 Alpha")).toBe("\uA98F\uA9C0\uA9B1A");
    expect(projectMonogram("\uA98F\uA9C0\uA9B1")).toBe("\uA98F\uA9C0\uA9B1");
    expect(projectMonogram("\u1A20\u1A60\u1A20 Alpha")).toBe("\u1A20\u1A60\u1A20A");
    expect(projectMonogram("\u1A20\u1A60\u1A20")).toBe("\u1A20\u1A60\u1A20");
    expect(projectMonogram("\u1A20\u1A65\u1A75\u1A60\u200D\u1A36 Alpha")).toBe(
      "\u1A20\u1A65\u1A60\u1A75\u200D\u1A36A",
    );
    expect(projectMonogram("श्री")).toBe("श्री");
    expect(projectMonogram("ശ്രീ")).toBe("ശ്രീ");
    expect(projectMonogram("क्")).toBe("क्क्");
    expect(projectMonogram("a्क")).toBe("A्कA्क");
  });

  it("keeps Khmer subscript consonants in the first cluster", () => {
    expect(projectMonogram("ខ្មែរ")).toBe("ខ្មែរ");
    expect(projectMonogram("ថ្មី")).toBe("ថ្មី");
    expect(projectMonogram("ថ្មី ខ្មែរ")).toBe("ថ្មីខ្មែ");
  });

  it("normalizes width and keeps supplementary ideographs whole", () => {
    expect(projectMonogram("ｶﾞﾅ")).toBe("ガ");
    expect(projectMonogram("𠮷野家")).toBe("𠮷");
  });

  it("keys mixed names on their first letter or number", () => {
    expect(projectMonogram("健康App")).toBe("健");
    expect(projectMonogram("  健康 Paseo")).toBe("健");
    expect(projectMonogram("Paseo 健康")).toBe("P健");
    expect(projectMonogram("AI助手")).toBe("A手");
  });

  it("falls back when the name has no letters or digits", () => {
    expect(projectMonogram("")).toBe("PR");
    expect(projectMonogram("—")).toBe("PR");
  });

  it("keeps a Chakma conjunct whole instead of joining its virama to another letter", () => {
    expect(projectMonogram("\u{11107}\u{11133}\u{11125}\u{11122}")).toBe(
      "\u{11107}\u{11133}\u{11125}\u{11122}",
    );
    expect(projectMonogram("a\u{11133}\u{11108}")).toBe("A\u{11133}\u{11108}");
  });

  it("keeps a Newa conjunct whole instead of joining its virama to another letter", () => {
    expect(projectMonogram("\u{1140E}\u{11442}\u{11433}\u{1140F}")).toBe(
      "\u{1140E}\u{11442}\u{11433}\u{1140F}",
    );
    expect(projectMonogram("a\u{11442}\u{1140F}")).toBe("A\u{11442}\u{1140F}");
  });

  it("keeps Brahmi, Grantha, Siddham and Kawi conjunct initials whole", () => {
    expect(projectMonogram("\u{11013}\u{11046}\u{11031}\u{11013} \u{11014}")).toBe(
      "\u{11013}\u{11046}\u{11031}\u{11014}",
    );
    expect(projectMonogram("\u{11315}\u{1134D}\u{11337}")).toBe("\u{11315}\u{1134D}\u{11337}");
    expect(projectMonogram("\u{1158E}\u{115BF}\u{115AC}")).toBe("\u{1158E}\u{115BF}\u{115AC}");
    expect(projectMonogram("\u{11F12}\u{11F42}\u{11F30}")).toBe("\u{11F12}\u{11F42}\u{11F30}");
  });

  it("keeps a conjunct whole when ZWJ comes before the virama", () => {
    expect(projectMonogram("\u09B0\u200D\u09CD\u09AF\u09BE\u09AE")).toBe(
      "\u09B0\u200D\u09CD\u09AF\u09BE\u09AE",
    );
    expect(
      projectMonogram("\u09B0\u200D\u09CD\u09AF\u09BE\u09AE \u099F\u09C7\u09B8\u09CD\u099F"),
    ).toBe("\u09B0\u200D\u09CD\u09AF\u09BE\u099F\u09C7");
    expect(projectMonogram("\u0D9A\u200D\u0DCA\u0DC2")).toBe("\u0D9A\u200D\u0DCA\u0DC2");
  });

  it("shows a lone Tibetan stack once", () => {
    expect(projectMonogram("སྒྲ")).toBe("སྒྲ");
    expect(projectMonogram("སྐ")).toBe("སྐ");
  });
});

describe("countProjectMonogramGraphemes", () => {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

  it("counts each conjunct as one grapheme where ICU splits it", () => {
    expect(countProjectMonogramGraphemes("क्षेत्र")).toBe(2);
    expect(countProjectMonogramGraphemes("\u1100\u1100A")).toBe(2);
    expect(countProjectMonogramGraphemes("\u0C95\u0CCD\u0CB7\u0C95\u0CCD\u0CB7", segmenter)).toBe(
      2,
    );
    expect(countProjectMonogramGraphemes("\u0A15\u0A4D\u0A38\u0A15\u0A4D\u0A38", segmenter)).toBe(
      2,
    );
    expect(
      countProjectMonogramGraphemes("\u0D9A\u0DCA\u200D\u0DC2\u0D9A\u0DCA\u200D\u0DC2", segmenter),
    ).toBe(2);
    expect(countProjectMonogramGraphemes("\u0D9A\u200D\u0DCA\u0DC2", segmenter)).toBe(1);
    expect(countProjectMonogramGraphemes("\u0CB8\u0CCD\u0CA4\u0CCD\u0CB0\u0CC0", segmenter)).toBe(
      1,
    );
    expect(countProjectMonogramGraphemes("\u{11315}\u{1134D}\u{11337}", segmenter)).toBe(1);
  });

  it("counts Burmese vowel and tone signs with their letter", () => {
    expect(countProjectMonogramGraphemes("ကားခါ", segmenter)).toBe(2);
  });

  it("counts Thai and Lao sara am after NFKC with its letter", () => {
    expect(countProjectMonogramGraphemes("ทำง".normalize("NFKC"), segmenter)).toBe(2);
    expect(countProjectMonogramGraphemes("ຄຳນ".normalize("NFKC"), segmenter)).toBe(2);
  });

  it("still counts separate letters", () => {
    expect(countProjectMonogramGraphemes("\u0D05\u0D28\u0D4D\u200D")).toBe(2);
    expect(countProjectMonogramGraphemes("क्\u200Cष")).toBe(2);
    expect(countProjectMonogramGraphemes("\u0C95\u0C95\u0C95", segmenter)).toBe(3);
    expect(countProjectMonogramGraphemes("ABC", segmenter)).toBe(3);
  });
});
