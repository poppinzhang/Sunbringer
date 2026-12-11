import { expect, it } from "vite-plus/test";

import { normalizeTailnetControlUrl } from "./tailnetControlUrl";

it.each([
  ["https://headscale.example.com", "https://headscale.example.com"],
  ["  https://headscale.example.com/  ", "https://headscale.example.com"],
  ["headscale.example.com:8443", "https://headscale.example.com:8443"],
  ["HTTPS://Headscale.Example.com", "https://headscale.example.com"],
])("accepts the https control address %s", (input, expected) => {
  expect(normalizeTailnetControlUrl(input)).toBe(expected);
});

it.each([
  "",
  "   ",
  "http://headscale.example.com",
  "ws://headscale.example.com",
  "https://user:secret@headscale.example.com",
  "https://headscale.example.com/admin",
  "https://headscale.example.com/?next=https://elsewhere.example",
  "https://headscale.example.com/#key",
  "https://headscale.example.com\\@elsewhere.example",
  "https://headscale.example.com:0",
  "https://",
  "head scale.example.com",
])("refuses %j as a control address", (input) => {
  expect(normalizeTailnetControlUrl(input)).toBeNull();
});
