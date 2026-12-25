import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { autoDispatchUsageWindow, exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { driverKind } from "./acpSupport.ts";
import { miniMaxAccount } from "./auth.ts";
import { miniMaxQuotaWindows, makeMiniMaxQuotaProbe } from "./usageLimits.ts";

const row = {
  model_name: "MiniMax-M*",
  end_time: 1776373200000,
  weekly_end_time: 1776614400000,
  current_interval_total_count: 1500,
  current_interval_usage_count: 228,
  current_interval_remaining_percent: 15,
  current_interval_status: 1,
  current_weekly_total_count: 0,
  current_weekly_remaining_percent: 80,
  current_weekly_status: 1,
};
it("reports epoch-ms resets and remaining percentages including zero-total weekly windows", () => {
  const windows = miniMaxQuotaWindows([row]);
  expect(windows.map((w) => [w.kind, w.usedPercent, w.resetsAt])).toEqual([
    ["session", 85, "2026-04-16T21:00:00.000Z"],
    ["weekly", 20, "2026-04-19T16:00:00.000Z"],
  ]);
  const checkedAt = "2026-04-15T00:00:00Z";
  const provider = {
    instanceId: ProviderInstanceId.make("minimaxCode"),
    driver: driverKind,
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "unknown" as const },
    checkedAt,
    models: [
      { slug: "minimax/MiniMax-M3#thinking", name: "M3", isCustom: false, capabilities: null },
    ],
    skills: [],
    slashCommands: [],
    usageLimits: { windows, checkedAt },
  };
  for (const model of [
    "default",
    "MiniMax-M3#thinking",
    "minimax/MiniMax-M3#thinking",
    "minimax_api/MiniMax-M3#none-thinking",
    "minimax/MiniMax-M4",
    "m:minimax:MiniMax-M3:v:thinking",
    "m:minimax_api:MiniMax-M3:v:",
    "m:minimax:MiniMax-M4:u",
  ]) {
    expect(autoDispatchUsageWindow(provider, 0, model, 20)?.kind).toBe("session");
  }
  expect(autoDispatchUsageWindow(provider, 0, "m:minimax:Another:u", 20)).toBeUndefined();
  expect(autoDispatchUsageWindow(provider, 0, "m:custom:MiniMax-M4:u", 20)).toBeUndefined();
  const exhausted = {
    ...provider,
    usageLimits: {
      checkedAt,
      windows: miniMaxQuotaWindows([{ ...row, model_name: "New pool", current_weekly_status: 2 }]),
    },
  };
  for (const model of [
    "default",
    "minimax/Future#thinking",
    "minimax_api/Future",
    "m:minimax:Future:v:",
    "m:minimax_api:New%20pool:u",
  ]) {
    expect(exhaustedUsageWindow(exhausted, 0, model)?.kind).toBe("weekly");
  }
  expect(exhaustedUsageWindow(exhausted, 0, "m:other:Future:u")).toBeUndefined();
});
it("omits unlimited windows, out-of-plan rows, and ambiguous counts", () => {
  expect(miniMaxQuotaWindows([{ ...row, current_interval_status: 3 }]).map((w) => w.kind)).toEqual([
    "weekly",
  ]);
  expect(
    miniMaxQuotaWindows([
      {
        ...row,
        current_interval_total_count: 0,
        current_interval_status: 3,
        current_weekly_status: 3,
      },
    ]),
  ).toEqual([]);
  const legacy = {
    model_name: "Legacy",
    current_interval_total_count: 100,
    current_interval_usage_count: 0,
  };
  expect(miniMaxQuotaWindows([legacy])).toEqual([]);
  expect(miniMaxQuotaWindows([{ ...legacy, current_weekly_status: 3 }, row])).toEqual(
    miniMaxQuotaWindows([row]),
  );
  expect(
    miniMaxQuotaWindows([{ model_name: "Example", current_weekly_status: 2 }])[0]?.usedPercent,
  ).toBe(100);
});
it.layer(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer))("MiniMax quota HTTP", (it) => {
  it.effect(
    "caches each credential and reports a rejected OAuth sign-in without disclosing the response",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const account = yield* miniMaxAccount("global", yield* fs.makeTempDirectoryScoped());
        yield* fs.makeDirectory(account.directory, { recursive: true });
        yield* fs.writeFileString(
          account.credentialFile,
          JSON.stringify({
            schemaVersion: 1,
            records: {
              [account.recordKey]: {
                clientId: "mcode-public",
                tokenType: "Bearer",
                accessToken: "fixture-oauth",
                expiresAtMs: 4102444800000,
              },
            },
          }),
        );
        let calls = 0;
        let rejectionStatus = 200;
        const http = HttpClient.make((request) =>
          Effect.sync(() => {
            calls++;
            const accepted = request.headers.authorization === "Bearer fixture-key";
            expect(request.url).toBe(
              accepted
                ? "https://api.minimax.io/v1/token_plan/remains"
                : "https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode",
            );
            expect(request.headers.accept).toBe("application/json");
            return HttpClientResponse.fromWeb(
              request,
              accepted
                ? Response.json({ base_resp: { status_code: 0 }, model_remains: [row] })
                : Response.json(
                    {
                      base_resp: { status_code: 1004, status_msg: "sensitive upstream text" },
                      model_remains: null,
                    },
                    { status: rejectionStatus },
                  ),
            );
          }),
        );
        const oauth = yield* makeMiniMaxQuotaProbe(account, undefined).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
        );
        expect((yield* oauth).unavailable).toMatchObject({
          reason: "unsupported",
          message: expect.stringContaining("this sign-in"),
        });
        yield* oauth;
        const key = yield* makeMiniMaxQuotaProbe(account, "fixture-key").pipe(
          Effect.provideService(HttpClient.HttpClient, http),
        );
        expect((yield* key).windows).toHaveLength(2);
        yield* key;
        expect(calls).toBe(2);
        yield* TestClock.adjust("59 seconds");
        yield* key;
        expect(calls).toBe(2);
        yield* TestClock.adjust("2 seconds");
        yield* key;
        expect(calls).toBe(3);
        for (const status of [401, 403]) {
          rejectionStatus = status;
          yield* TestClock.adjust("61 seconds");
          expect((yield* oauth).unavailable).toEqual({
            reason: "unsupported",
            message:
              "Quota is unavailable for this sign-in. Set an M Plan API key to view remaining quota.",
          });
        }
      }),
  );
});
