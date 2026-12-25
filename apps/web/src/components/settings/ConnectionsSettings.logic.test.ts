import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";
import {
  formatPairingCode,
  isServerNetworkAccessible,
  resolveLocalVersionStatusLabel,
} from "./ConnectionsSettings.logic";

describe("formatPairingCode", () => {
  it.each([
    {
      label: "groups 12-character alphabet codes",
      input: "Q8RZ3NWD5KTC",
      expected: "Q8RZ-3NWD-5KTC",
    },
    { label: "uppercases lowercase codes", input: "q8rz3nwd5ktc", expected: "Q8RZ-3NWD-5KTC" },
    { label: "leaves shorter test stubs unchanged", input: "PAIRCODE", expected: "PAIRCODE" },
    {
      label: "leaves codes with excluded alphabet characters unchanged",
      input: "01IO23456789",
      expected: "01IO23456789",
    },
    {
      label: "leaves already-hyphenated or prefixed codes unchanged",
      input: "AUTO-Q8RZ3NWD5KTC",
      expected: "AUTO-Q8RZ3NWD5KTC",
    },
    {
      label: "leaves legacy longer tokens unchanged",
      input: "legacy-pairing-token-1234",
      expected: "legacy-pairing-token-1234",
    },
  ])("$label", ({ input, expected }) => {
    expect(formatPairingCode(input)).toBe(expected);
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: [], expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
    { authPolicy: null, directEndpoints: served, expected: false },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
