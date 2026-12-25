import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Path from "effect/Path";
import * as Base64Url from "effect/encoding/Base64Url";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { MiniMaxCodeDriver } from "./driver.ts";
import { miniMaxAccount } from "./auth.ts";

const layer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected quota request")),
    ),
  ),
);
it.layer(layer)("MiniMax driver", (it) => {
  it.effect(
    "uses only the instance's M Plan key for its regional quota and keeps its ACP data separate",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const executable = writeFakeCli({
          directory,
          name: "mcode",
          source:
            'if(process.env.MCODE_PROVIDER_API_KEY || process.argv[2] !== "--version") process.exit(1); console.log("0.8.4");',
        });
        let allowed = false;
        let requests = 0;
        const http = HttpClient.make((request) =>
          Effect.sync(() => {
            requests++;
            expect(request.url).toBe("https://api.minimax.cn/v1/token_plan/remains");
            expect(request.headers.authorization === "Bearer instance-fixture").toBe(true);
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                base_resp: { status_code: 0 },
                model_remains: [
                  {
                    model_name: "Test",
                    current_weekly_status: 1,
                    current_weekly_remaining_percent: 75,
                  },
                ],
              }),
            );
          }),
        );
        const instance = yield* MiniMaxCodeDriver.create({
          instanceId: ProviderInstanceId.make("minimax-key"),
          usageAccess: Effect.sync(() => allowed),
          enabled: true,
          displayName: undefined,
          config: { ...MiniMaxCodeDriver.defaultConfig(), region: "cn", binaryPath: executable },
          environment: [
            { name: "MINIMAX_DATA_DIR", value: directory, sensitive: false },
            { name: "MCODE_PROVIDER_API_KEY", value: "instance-fixture", sensitive: true },
          ],
        }).pipe(Effect.provideService(HttpClient.HttpClient, http));
        const capabilities = yield* instance.orchestrationAdapter.getCapabilities();
        expect(capabilities.sessions.supportsRuntimeModeSwitchInSession).toBe(true);
        expect(capabilities.threads.canForkThread).toBe(true);
        expect((yield* instance.snapshot.refresh).usageLimits?.needsUsageAccess).toBe(true);
        expect(requests).toBe(0);
        allowed = true;
        const status = yield* instance.snapshot.refresh;
        expect(status.models.map((model) => model.slug)).toEqual(["default"]);
        expect(status).toMatchObject({
          status: "ready",
          auth: { type: "api_key" },
          usageLimits: { windows: [{ kind: "weekly", usedPercent: 25 }] },
        });
        expect(instance.auth).toBeUndefined();
        expect(instance.continuationIdentity.continuationKey).not.toContain(directory);
        expect(requests).toBe(1);
        allowed = false;
        expect((yield* instance.snapshot.refresh).usageLimits).toMatchObject({
          windows: [],
          needsUsageAccess: true,
        });
        expect(requests).toBe(1);
      }),
  );
  it.effect(
    "clears key-mode configuration on teardown and both legacy regions on key removal",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const home = yield* fs.makeTempDirectoryScoped();
        const id = ProviderInstanceId.make("removed");
        const root = path.join(host.paths.stateDir, "minimax-code", Base64Url.encode(id));
        const global = path.join(root, "global", "config.yaml");
        const cn = path.join(root, "cn", "config.yaml");
        const config = { ...MiniMaxCodeDriver.defaultConfig(), enabled: false };
        const create = (key: string) =>
          MiniMaxCodeDriver.create({
            instanceId: id,
            enabled: false,
            displayName: undefined,
            config,
            environment: [
              { name: "MCODE_PROVIDER_API_KEY", value: key, sensitive: true },
              { name: "MINIMAX_DATA_DIR", value: home, sensitive: false },
            ],
          });
        yield* Effect.gen(function* () {
          yield* create("fixture");
          yield* fs.makeDirectory(path.dirname(global), { recursive: true });
          yield* fs.writeFileString(global, "key-mode fixture");
        }).pipe(Effect.scoped);
        expect(yield* fs.exists(global)).toBe(false);
        yield* fs.makeDirectory(path.dirname(cn), { recursive: true });
        yield* fs.writeFileString(global, "legacy fixture");
        yield* fs.writeFileString(cn, "legacy fixture");
        const subscription = path.join(home, "config.yaml");
        yield* fs.writeFileString(subscription, "subscription profile");
        const instance = yield* create("  ");
        expect(instance.continuationIdentity.continuationKey).toContain(home);
        expect(yield* fs.exists(global)).toBe(false);
        expect(yield* fs.exists(cn)).toBe(false);
        expect(yield* fs.readFileString(subscription)).toBe("subscription profile");
      }),
  );
  it.effect("honors OAuth usage access, revocation and expiry even with cached windows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const account = yield* miniMaxAccount("cn", home);
      yield* fs.makeDirectory(account.directory, { recursive: true });
      const credentials = (expiresAtMs: number) =>
        JSON.stringify({
          schemaVersion: 1,
          records: {
            [account.recordKey]: {
              clientId: "mcode-public",
              tokenType: "Bearer",
              accessToken: "fixture-oauth",
              expiresAtMs,
            },
          },
        });
      yield* fs.writeFileString(account.credentialFile, credentials(4102444800000));
      const executable = writeFakeCli({
        directory: home,
        name: "mcode",
        source: 'console.log("0.8.4")',
      });
      let allowed = false;
      let calls = 0;
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          calls++;
          expect(request.url).toBe(
            "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode",
          );
          expect(request.headers.authorization === "Bearer fixture-oauth").toBe(true);
          expect(request.headers["x-group-id"]).toBeUndefined();
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              base_resp: { status_code: 0 },
              model_remains: [
                { model_name: "Speech", current_weekly_status: 2 },
                null,
                { model_name: "bad", current_weekly_status: {} },
                {
                  model_name: "MiniMax-M*",
                  current_weekly_remaining_percent: 73,
                  current_interval_remaining_percent: 90,
                },
                { model_name: "Image", current_weekly_status: 2 },
                {
                  model_name: "Video",
                  current_interval_total_count: 10,
                  current_interval_usage_count: 4,
                  current_weekly_status: 2,
                },
              ],
            }),
          );
        }),
      );
      const instance = yield* MiniMaxCodeDriver.create({
        instanceId: ProviderInstanceId.make("oauth"),
        enabled: true,
        displayName: undefined,
        config: { ...MiniMaxCodeDriver.defaultConfig(), region: "cn", binaryPath: executable },
        environment: [{ name: "MINIMAX_DATA_DIR", value: home, sensitive: false }],
        usageAccess: Effect.sync(() => allowed),
      }).pipe(Effect.provideService(HttpClient.HttpClient, http));
      expect((yield* instance.snapshot.refresh).usageLimits?.needsUsageAccess).toBe(true);
      expect(calls).toBe(0);
      allowed = true;
      const limits = (yield* instance.snapshot.refresh).usageLimits;
      expect(limits?.windows.map(({ kind, usedPercent }) => [kind, usedPercent])).toEqual([
        ["session", 10],
        ["weekly", 27],
        ["other", 60],
      ]);
      allowed = false;
      expect((yield* instance.snapshot.refresh).usageLimits).toMatchObject({
        needsUsageAccess: true,
        windows: [],
      });
      allowed = true;
      yield* fs.writeFileString(account.credentialFile, credentials(-1));
      const expired = (yield* instance.snapshot.refresh).usageLimits;
      expect(expired).toMatchObject({
        windows: [],
        unavailable: { message: expect.stringContaining("expired") },
      });
      expect((yield* fs.readFileString(account.credentialFile)) === credentials(-1)).toBe(true);
      expect(calls).toBe(1);
    }),
  );
  it.effect(
    "offers a selectable provider, region-bound terminal login/logout and separately authorized usage",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        const account = yield* miniMaxAccount("cn", home);
        const executable = writeFakeCli({
          directory: home,
          name: "mcode",
          source: `
      import assert from "node:assert/strict";
      import {writeFileSync} from "node:fs";
      const args=process.argv.slice(2);
      assert.equal(process.env.MAVIS_REGION, "cn");
      assert.equal(process.env.MCODE_PROVIDER_API_KEY, undefined);
      if(args[0] === "logout"){
        assert.deepEqual(args,["logout","--region","cn"]);
        writeFileSync(${JSON.stringify(account.stateFile)},'{"status":"anonymous","generation":4}');
      } else {
        assert.deepEqual(args,["--version"]);console.log("0.8.4");
      }
    `,
        });
        const env = yield* HostProcess.Environment;
        let launched: PtyAdapter.PtySpawnInput | undefined;
        let finish: ((event: PtyAdapter.PtyExitEvent) => void) | undefined;
        const instance = yield* MiniMaxCodeDriver.create({
          instanceId: ProviderInstanceId.make("minimax-work"),
          enabled: true,
          displayName: "Work",
          config: { ...MiniMaxCodeDriver.defaultConfig(), binaryPath: executable, region: "cn" },
          environment: [{ name: "MINIMAX_DATA_DIR", value: home, sensitive: false }],
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            ...env,
            MCODE_PROVIDER_API_KEY: "ambient-fixture",
          }),
          Effect.provideService(PtyAdapter.PtyAdapter, {
            spawn: (input) =>
              Effect.sync(() => {
                launched = input;
                return {
                  pid: 2,
                  write: () => {},
                  resize: () => {},
                  kill: () => {},
                  onData: () => () => {},
                  onExit: (callback) => {
                    finish = callback;
                    return () => {};
                  },
                };
              }),
          }),
        );
        const initial = yield* instance.snapshot.refresh;
        expect(initial).toMatchObject({
          displayName: "Work",
          installed: true,
          status: "ready",
          version: "0.8.4",
          auth: { status: "unknown" },
          setup: { canAuthenticate: true },
          usageLimits: { needsUsageAccess: true },
        });
        const auth = instance.auth;
        if (!auth) throw Error("Expected terminal sign-in");
        yield* auth.start("owner", Effect.void, "login");
        yield* auth.subscribe("owner").pipe(
          Stream.filter((state) => state.phase === "waiting"),
          Stream.runHead,
        );
        expect(launched?.args).toEqual(["login", "--region", "cn", "--no-browser"]);
        expect(launched?.env.MCODE_PROVIDER_API_KEY).toBeUndefined();
        yield* fs.makeDirectory(account.directory, { recursive: true });
        yield* fs.writeFileString(account.stateFile, '{"status":"authenticated","generation":3}');
        finish?.({ exitCode: 0, signal: null });
        yield* auth.subscribe("owner").pipe(
          Stream.filter((state) => state.phase === "succeeded"),
          Stream.runHead,
        );
        expect((yield* instance.snapshot.getSnapshot).auth.status).toBe("authenticated");
        yield* auth.logout(Effect.void);
        expect((yield* instance.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
      }),
  );
});
