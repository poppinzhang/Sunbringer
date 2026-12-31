import { describe, expect, it } from "vite-plus/test";

import { filterSettingsSections } from "./settings-search";

const SECTIONS = [
  { rows: [{ id: "usage", label: "Usage" }] },
  {
    title: "Connections",
    rows: [{ id: "SettingsEnvironments", label: "Environments" }],
  },
  {
    title: "Interface",
    rows: [
      { id: "SettingsAppearance", label: "Appearance" },
      { id: "SettingsFollowUp", label: "Chat" },
      { id: "SettingsKeyboard", label: "Keyboard" },
      { id: "SettingsVoice", label: "Voice" },
    ],
  },
  { title: "Preferences", rows: [{ id: "SettingsOrganization", label: "General" }] },
  {
    title: "Code",
    rows: [
      { id: "SettingsProjectOverview", label: "Projects" },
      { id: "SettingsWorktrees", label: "Worktrees" },
    ],
  },
  {
    title: "Server settings",
    rows: [
      { id: "SettingsProviderAccounts", label: "Provider accounts" },
      { id: "SettingsEnvironmentSourceControl", label: "Source control & issues" },
    ],
  },
];

function visible(query: string) {
  return filterSettingsSections(SECTIONS, query).map((section) => [
    section.title ?? null,
    section.rows.map((row) => row.label),
  ]);
}

describe("filterSettingsSections", () => {
  it.each([
    {
      query: "",
      expected: SECTIONS.map((section) => [
        section.title ?? null,
        section.rows.map((row) => row.label),
      ]),
    },
    { query: "   ", expected: visible("") },
    { query: "appear", expected: [["Interface", ["Appearance"]]] },
    { query: "KEYBOARD", expected: [["Interface", ["Keyboard"]]] },
    { query: "dark mode", expected: [["Interface", ["Appearance"]]] },
    { query: "microphone", expected: [["Interface", ["Voice"]]] },
    { query: "agent credits", expected: [["Server settings", ["Source control & issues"]]] },
    { query: "vibration", expected: [["Interface", ["Chat"]]] },
    { query: "haptics", expected: [["Interface", ["Chat"]]] },
    { query: "opening threads", expected: [["Interface", ["Chat"]]] },
    { query: "read aloud", expected: [["Interface", ["Voice"]]] },
    { query: "unarchive project", expected: [["Code", ["Projects"]]] },
    { query: "automatic updates", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "status checks", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "compact idle threads", expected: [["Server settings", ["Provider accounts"]]] },
    {
      query: "server settings",
      expected: [["Server settings", ["Provider accounts", "Source control & issues"]]],
    },
    {
      query: "accounts",
      expected: [["Server settings", ["Provider accounts", "Source control & issues"]]],
    },
    {
      query: "usage",
      expected: [
        [null, ["Usage"]],
        ["Interface", ["Appearance"]],
        ["Server settings", ["Provider accounts"]],
      ],
    },
    { query: "GLM ZCode", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "zcode", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "glm", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "Z.ai", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "bigmodel", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "pin", expected: [["Code", ["Projects"]]] },
    { query: "pin project", expected: [["Code", ["Projects"]]] },
    { query: "pinned projects", expected: [["Code", ["Projects"]]] },
    { query: "zzzz", expected: [] },
    { query: "boring sidebar", expected: [["Preferences", ["General"]]] },
    { query: "fast worktree checkout", expected: [["Code", ["Worktrees"]]] },
  ])("$query", ({ query, expected }) => {
    expect(visible(query)).toEqual(expected);
  });

  it("drops sections that start empty", () => {
    expect(filterSettingsSections([{ rows: [] }, ...SECTIONS], "").length).toBe(SECTIONS.length);
  });
});
