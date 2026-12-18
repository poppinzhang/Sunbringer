import { expect, it } from "vite-plus/test";

import { formatWithContext } from "./itn.ts";

const number = (words: string) =>
  formatWithContext("number", words.split(" "), undefined, undefined);

it("leaves spoken fractions intact while combining compound ordinals", () => {
  expect(number("one third")).toBeUndefined();
  expect(number("one fourth")).toBeUndefined();
  expect(number("twenty third")).toBe("23rd");
  expect(number("one hundred first")).toBe("101st");
});
