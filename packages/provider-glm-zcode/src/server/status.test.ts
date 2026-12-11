import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as Request from "effect/http/HttpClientRequest";
import * as Response_ from "effect/http/HttpClientResponse";
import { type ResolvedProviderInstanceEnvironment } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { GLM_ZCODE_DRIVER_KIND, GlmZcodeSettings } from "../settings.ts";
import { makeGlmZcodeCredentials, type GlmZcodeOAuthCredential } from "./credentials.ts";
import { glmZcodeMaintenance } from "./maintenance.ts";
import { makeGlmZcodeProvider } from "./status.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
const instanceId = ProviderInstanceId.make("glm-test");
const platform = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const host = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(platform),
);
const mockHttp = (respond: (req: Request.HttpClientRequest) => Response) =>
  HttpClient.make((req) => Effect.sync(() => Response_.fromWeb(req, respond(req))));

const decodeSettings = Schema.decodeEffect(GlmZcodeSettings);
const harness = Effect.fnUntraced(function* (
  opts: {
    enabled?: boolean;
    installed?: boolean;
    env?: ResolvedProviderInstanceEnvironment;
    request?: (r: Request.HttpClientRequest) => Response;
    http?: HttpClient.HttpClient;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  const binary = path.join(home, "zcode.cjs");
  if (opts.installed !== false) yield* fs.writeFileString(binary, "");
  const settings = yield* decodeSettings({
    enabled: opts.enabled ?? true,
    binaryPath: binary,
    customModels: ["custom"],
  });
  const requests: string[] = [];
  const provider = yield* makeGlmZcodeProvider({
    settings,
    instanceId,
    environment: opts.env ?? [],
    stamp: (d) => ({ ...d, driver: GLM_ZCODE_DRIVER_KIND, instanceId }),
    resolveMaintenance: () => Effect.succeed(glmZcodeMaintenance(binary)),
  }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      opts.http ??
        mockHttp((req) => {
          requests.push(req.url);
          return (
            opts.request?.(req) ??
            Response.json({
              code: 0,
              data: {
                level: "lite",
                limits: [
                  {
                    type: "TOKENS_LIMIT",
                    unit: 3,
                    number: 5,
                    percentage: 100,
                    nextResetTime: 100000,
                  },
                ],
              },
            })
          );
        }),
    ),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {
      PATH: "",
      ZAI_API_KEY: "ambient",
      BIGMODEL_API_KEY: "ambient",
    }),
  );
  return { provider, requests, fs, path, home };
});
it.effect("extends slow account probes when the GLM ZCode timeout is configured", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const h = yield* harness({
      env: [
        { name: "SUNBRINGER_GLMZCODE_PROBE_TIMEOUT_MS", value: "30000", sensitive: false },
        { name: "ZAI_API_KEY", value: "fixture", sensitive: true },
      ],
      http: HttpClient.make((req) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          return Response_.fromWeb(req, Response.json({ data: { level: "pro", limits: [] } }));
        }),
      ),
    });
    const first = yield* h.provider.snapshot.streamChanges.pipe(
      Stream.filter((snapshot) => snapshot.installed),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(entered);
    yield* TestClock.adjust("20 seconds");
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(first);
    assert.equal((yield* h.provider.snapshot.getSnapshot).auth.label, "GLM Coding Pro");
  }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect(
  "reports disabled and missing runtimes without probing credentials or contacting the service",
  () =>
    Effect.gen(function* () {
      for (const [enabled, installed, status] of [
        [false, true, "disabled"],
        [true, false, "error"],
      ] as const) {
        const h = yield* harness({ enabled, installed });
        const s = yield* h.provider.snapshot.refresh;
        assert.equal(s.status, status);
        assert.isFalse(s.setup?.canAuthenticate);
        assert.isEmpty(h.requests);
      }
    }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect(
  "offers instance sign-in, retains custom models and treats a workstation sign-in as a hint",
  () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* h.fs.makeDirectory(h.path.join(h.home, ".zcode", "v2"), { recursive: true });
      yield* h.fs.writeFileString(
        h.path.join(h.home, ".zcode", "v2", "credentials.json"),
        '{"zcodejwttoken":"encrypted","oauth:bigmodel:access_token":"encrypted"}',
      );
      const s = yield* h.provider.snapshot.refresh;
      assert.equal(s.displayName, "GLM ZCode");
      assert.isTrue(s.showInteractionModeToggle);
      assert.deepEqual(s.supportedRuntimeModes, [
        "approval-required",
        "auto-accept-edits",
        "full-access",
      ]);
      assert.isTrue(s.installed);
      assert.isTrue(s.setup?.canAuthenticate);
      assert.isFalse(s.setup?.canInstall);
      assert.equal(s.setup?.documentationUrl, "https://zcode.z.ai/");
      assert.equal(s.auth.status, "unauthenticated");
      assert.include(s.message, "ZCode Desktop");
      assert.include(
        s.models.map((m) => m.slug),
        "custom",
      );
      assert.isEmpty(h.requests);
      assert.isDefined(h.provider.auth);
      assert.isUndefined(yield* h.provider.activeAuth);
    }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect(
  "uses only the instance key and publishes live catalog, quota, reset time and credential transitions",
  () =>
    Effect.gen(function* () {
      const h = yield* harness({
        env: [{ name: "BIGMODEL_API_KEY", value: "instance", sensitive: true }],
        request: (req) => {
          assert.equal(req.headers.authorization, "instance");
          assert.equal(req.url, "https://bigmodel.cn/api/monitor/usage/quota/limit");
          return Response.json({
            data: {
              level: "pro",
              limits: [
                {
                  type: "TOKENS_LIMIT",
                  unit: 3,
                  number: 5,
                  percentage: 100,
                  nextResetTime: 100000,
                },
              ],
            },
          });
        },
      });
      const s = yield* h.provider.snapshot.refresh;
      assert.equal(s.auth.label, "GLM Coding Pro");
      assert.equal(s.auth.type, "apiKey");
      assert.isFalse(s.auth.canLogout);
      assert.isFalse(s.setup?.canAuthenticate);
      assert.isUndefined(h.provider.auth);
      assert.equal(h.provider.getResetAt(), "1970-01-01T00:01:40.000Z");
      const prep = yield* h.provider.prepareProcess;
      assert.isUndefined(prep.env.ZAI_API_KEY);
      assert.equal(prep.env.BIGMODEL_API_KEY, "instance");
      assert.include(
        yield* h.fs.readFileString(prep.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE!),
        "sunbringer-bigmodel-api",
      );
      yield* h.provider.onCatalogUpdated([
        { slug: "live", name: "Live", isCustom: false, capabilities: null },
      ]);
      assert.deepEqual(
        (yield* h.provider.snapshot.getSnapshot).models.map((m) => m.slug),
        ["live", "custom"],
      );
      yield* h.provider.onAuthRequired;
      assert.equal((yield* h.provider.snapshot.getSnapshot).auth.status, "unauthenticated");
      assert.isUndefined(h.provider.getResetAt());
      yield* h.provider.onChanged;
      assert.equal((yield* h.provider.snapshot.getSnapshot).auth.status, "authenticated");
    }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect(
  "reports stored OAuth email and reset credits, reuses an unconfirmed redemption key, and clears cached usage on logout",
  () =>
    Effect.gen(function* () {
      let attempts = 0;
      const keys: string[] = [];
      const c: GlmZcodeOAuthCredential = {
        mode: "oauth",
        family: "bigmodel",
        user: { userId: "a", email: "a@invalid.test" },
        accountIdentity: "a",
        rawFamilyToken: "management",
        zcodeJwtToken: "product",
        sessionRevision: "rev1",
        generation: 1,
        location: { orgId: "org", projectId: "project", apiKeyId: "key" },
      };
      const store = yield* makeGlmZcodeCredentials(instanceId);
      yield* store.save(c);
      const h = yield* harness({
        request: (r) => {
          if (r.url.endsWith("/access_tokens"))
            return Response.json({
              code: 200,
              data: { accessToken: "pat", tokenType: "Bearer", expiresIn: 600, expiresAt: 50000 },
            });
          if (r.url.endsWith("/limit"))
            return Response.json({ data: { level: "max", limits: [] } });
          assert.equal(r.headers.authorization, "Bearer product");
          assert.equal(r.headers["x-bigmodel-authorization"], "management");
          if (r.url.endsWith("/status"))
            return Response.json({
              code: 0,
              data: {
                available_five_hour_resets: [{ expire_at: 3000 }],
                available_week_resets: [],
                has_unread_history: false,
                latest_week_reset_history: null,
                latest_five_hour_reset_history: null,
              },
            });
          assert.isTrue(r.url.endsWith("/use"));
          keys.push(
            JSON.parse(r.body._tag === "Uint8Array" ? new TextDecoder().decode(r.body.body) : "")
              .idempotency_key,
          );
          return attempts++
            ? Response.json({ code: 0, data: { used: true } })
            : Response.json({}, { status: 503 });
        },
      });
      const s = yield* h.provider.snapshot.refresh;
      assert.equal(s.auth.email, "a@invalid.test");
      assert.equal(s.auth.type, "oauth");
      assert.isTrue(s.auth.canLogout);
      assert.equal(s.usageLimits?.resetCredits?.availableCount, 1);
      assert.isEmpty(keys);
      yield* Effect.flip(h.provider.consumeResetCredit(undefined));
      yield* Effect.flip(h.provider.consumeResetCredit("five_hour"));
      assert.equal(yield* h.provider.consumeResetCredit("five_hour"), "reset");
      assert.lengthOf(keys, 2);
      assert.equal(keys[0], keys[1]);
      yield* h.provider.onCatalogUpdated([
        {
          slug: "GLM-5.3-Live",
          name: "GLM-5.3-Live",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ]);
      yield* h.provider.onAuthRequired;
      const afterAuthReq = yield* h.provider.snapshot.getSnapshot;
      assert.equal(afterAuthReq.auth.status, "unauthenticated");
      assert.equal(afterAuthReq.models[0]?.slug, "GLM-5.3-Live");
      yield* h.provider.auth!.logout(Effect.void);
      const out = yield* h.provider.snapshot.getSnapshot;
      assert.equal(out.auth.status, "unauthenticated");
      assert.isUndefined(out.usageLimits);
    }).pipe(Effect.scoped, Effect.provide(host)),
);

it.effect(
  "retains quota only for the current saved key across failed probes and account replacement",
  () =>
    Effect.gen(function* () {
      const store = yield* makeGlmZcodeCredentials(instanceId);
      const c = { mode: "api-key", family: "zai", apiKey: "first", generation: 1 } as const;
      yield* store.save(c);
      let status = 200;
      const h = yield* harness({
        request: () =>
          Response.json(
            {
              data: {
                level: "pro",
                limits: [{ type: "CREDIT_LIMIT", unit: 6, number: 1, percentage: 64 }],
              },
            },
            { status },
          ),
      });
      const ready = yield* h.provider.snapshot.refresh;
      assert.isTrue(ready.auth.canLogout);
      assert.equal(ready.usageLimits?.windows[0]?.usedPercent, 64);
      status = 503;
      const failed = yield* h.provider.snapshot.refresh;
      assert.equal(failed.usageLimits?.windows[0]?.usedPercent, 64);
      yield* store.save({ ...c, apiKey: "second", generation: 2 });
      yield* h.provider.onChanged;
      const switched = yield* h.provider.snapshot.getSnapshot;
      assert.isEmpty(switched.usageLimits?.windows);
      assert.equal(switched.usageLimits?.unavailable?.reason, "probeFailed");
      status = 401;
      const denied = yield* h.provider.snapshot.refresh;
      assert.equal(denied.auth.status, "unauthenticated");
      assert.isTrue(denied.auth.canLogout);
      assert.isUndefined(denied.usageLimits);
    }).pipe(Effect.scoped, Effect.provide(host)),
);
