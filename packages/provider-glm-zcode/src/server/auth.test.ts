import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Request from "effect/http/HttpClientRequest";
import * as Response_ from "effect/http/HttpClientResponse";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { makeGlmZcodeAuth } from "./auth.ts";
import { makeGlmZcodeCredentials, type GlmZcodeFamily } from "./credentials.ts";
import { makeGlmZcodePatManager } from "./pat.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
const instanceId = ProviderInstanceId.make("glm-test");
const platform = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const host = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(platform),
);
const mockHttp = (respond: (req: Request.HttpClientRequest) => Response) =>
  HttpClient.make((req) => Effect.sync(() => Response_.fromWeb(req, respond(req))));

const harness = Effect.fnUntraced(function* (http: HttpClient.HttpClient) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* fs.makeTempDirectoryScoped();
  const file = path.join(temp, "private", "provider_config.json");
  const credentials = yield* makeGlmZcodeCredentials(instanceId);
  const patManager = yield* makeGlmZcodePatManager(credentials).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
  );
  let changed = 0;
  const controller = yield* makeGlmZcodeAuth({
    instanceId,
    credentials,
    patManager,
    personalConfigPath: file,
    onChanged: Effect.sync(() => {
      changed++;
    }),
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  const phase = (p: ProviderAuthState["phase"]) =>
    controller.subscribe("owner").pipe(
      Stream.filter((s) => s.phase === p),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const submit = Effect.fnUntraced(function* (family: GlmZcodeFamily, key: string) {
    yield* controller.start("owner", Effect.void, family + "-api-key");
    const waiting = yield* phase("waiting");
    assert.deepEqual(waiting.interaction, {
      type: "credentials",
      id: "apiKey",
      fields: [
        {
          name: "apiKey",
          label: family === "zai" ? "Z.ai Coding Plan API key" : "BigModel Coding Plan API key",
          secret: true,
        },
      ],
    });
    yield* controller.respond!("owner", {
      instanceId,
      flowId: waiting.flowId!,
      interactionId: "apiKey",
      response: { type: "credentials", values: { apiKey: key } },
    });
  });
  return { fs, file, credentials, controller, phase, submit, changed: () => changed };
});
it.effect.each(["zai", "bigmodel"] as const)(
  "verifies and stores a %s key, preserves it after failed replacement, and clears personal rules on logout",
  (family) =>
    Effect.gen(function* () {
      const h = yield* harness(
        mockHttp((req) => {
          assert.isTrue(req.url.endsWith("/api/monitor/usage/quota/limit"));
          return Response.json(
            req.headers.authorization === "valid-key"
              ? { code: 0, data: { limits: [], level: "pro" } }
              : { code: 1000, msg: "invalid-key echoed by remote" },
          );
        }),
      );
      assert.deepEqual(h.controller.credentialBinding, { owner: "t3", key: "glm-zcode:glm-test" });
      yield* h.submit(family, "valid-key");
      const succeeded = yield* h.phase("succeeded");
      assert.deepEqual(
        succeeded.methods?.map((m) => m.id),
        ["zai-subscription", "bigmodel-subscription", "zai-api-key", "bigmodel-api-key"],
      );
      const before = yield* h.credentials.get;
      assert.isTrue(before?.mode === "api-key" && before.apiKey === "valid-key");
      const file = yield* h.fs.readFileString(h.file);
      assert.include(file, "valid-key");
      assert.equal((yield* h.fs.stat(h.file)).mode & 0o777, 0o600);
      yield* h.submit(family, "invalid-key");
      const failed = yield* h.phase("failed");
      assert.include(failed.message, "rejected");
      assert.notInclude(JSON.stringify(failed), "invalid-key");
      assert.deepEqual(yield* h.credentials.get, before);
      assert.equal(h.changed(), 1);
      yield* h.controller.logout(Effect.void);
      assert.isUndefined(yield* h.credentials.get);
      assert.notInclude(yield* h.fs.readFileString(h.file), "valid-key");
      assert.equal(h.changed(), 2);
    }).pipe(Effect.scoped, Effect.provide(host)),
);
const init = (url = "https://login.invalid/authorize") =>
  Response.json({
    code: 0,
    data: {
      flow_id: "flow/id",
      authorize_url: url,
      server_time: 500,
      expires_at: 505,
      poll_interval_sec: 1,
    },
  });
it.effect.each(["zai", "bigmodel"] as const)(
  "completes %s OAuth with one retry, selected family credentials and PAT verification",
  (family) =>
    Effect.gen(function* () {
      const polled = yield* Deferred.make<void>();
      let polls = 0;
      let pollToken = "";
      const http = HttpClient.make((req) =>
        Effect.gen(function* () {
          let response;
          if (req.url.endsWith("/cli/init")) {
            assert.equal(req.method, "POST");
            pollToken = req.headers.authorization!;
            assert.match(pollToken, /^Bearer [a-f0-9]{64}$/);
            assert.deepEqual(
              req.body._tag === "Uint8Array" && JSON.parse(new TextDecoder().decode(req.body.body)),
              { provider: family },
            );
            response = init();
          } else if (req.url.endsWith("/cli/poll/flow%2Fid")) {
            assert.equal(req.headers.authorization, pollToken);
            polls++;
            if (polls === 1) {
              yield* Deferred.succeed(polled, undefined);
              response = Response.json({}, { status: 503 });
            } else
              response = Response.json({
                code: 0,
                data: {
                  status: "ready",
                  token: "product",
                  user: { user_id: "u", email: "user@test.invalid" },
                  [family]: { accessToken: "raw", refresh_token: "refresh" },
                },
              });
          } else if (req.url.endsWith("/z/login")) {
            assert.equal(family, "zai");
            response = Response.json({ data: { access_token: "business", expires_in: 1000 } });
          } else if (req.url.endsWith("/getCustomerInfo"))
            response = Response.json({
              code: 0,
              data: { organizations: [{ organizationId: "org", projects: [{ projectId: "p" }] }] },
            });
          else if (req.url.endsWith("/api_keys"))
            response = Response.json({ code: 0, data: [{ name: "zcode-api-key", apiKey: "key" }] });
          else if (req.url.endsWith("/access_tokens"))
            response = Response.json({
              code: 200,
              data: {
                enable: true,
                accessToken: "pat",
                tokenType: "Bearer",
                expiresAt: 9999,
                expiresIn: 600,
              },
            });
          else {
            assert.isTrue(req.url.endsWith("/subscription/list"));
            assert.equal(req.headers.authorization, "pat");
            response = Response.json({
              code: 0,
              data: [{ productId: "coding-pro", status: "VALID", inCurrentPeriod: true }],
            });
          }
          return Response_.fromWeb(req, response);
        }),
      );
      const h = yield* harness(http);
      yield* h.controller.start("owner", Effect.void, family + "-subscription");
      yield* Deferred.await(polled);
      assert.deepEqual((yield* h.phase("waiting")).interaction, {
        id: "oauth",
        type: "browser",
        url: "https://login.invalid/authorize",
        requiresConsent: false,
        acceptsCallback: false,
      });
      yield* TestClock.adjust("1 second");
      yield* h.phase("succeeded");
      const c = yield* h.credentials.get;
      assert.isTrue(c?.mode === "oauth");
      if (c?.mode !== "oauth") throw new Error("missing OAuth credential");
      assert.equal(c.family, family);
      assert.equal(c.rawFamilyToken, "raw");
      assert.equal(c.zcodeJwtToken, "product");
      assert.equal(c.refreshToken, "refresh");
      assert.equal(c.businessToken, family === "zai" ? "business" : undefined);
      assert.equal(c.location?.apiKeyId, "key");
      assert.equal(c.user.email, "user@test.invalid");
      if (family === "bigmodel") assert.match(c.accountIdentity, /^key-[a-f0-9]{24}$/);
      assert.equal(h.changed(), 1);
      assert.deepEqual(
        JSON.parse(yield* h.fs.readFileString(h.file)).config.providerConfigRules.providerRules,
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect.each(["url", "expired", "refused", "timeout", "cancelled"] as const)(
  "ends OAuth safely on %s",
  (how) =>
    Effect.gen(function* () {
      let polls = 0;
      const polled = yield* Deferred.make<void>();
      const http = HttpClient.make((req) =>
        Effect.gen(function* () {
          if (req.url.endsWith("/init"))
            return Response_.fromWeb(
              req,
              init(how === "url" ? "http://insecure.invalid" : undefined),
            );
          polls++;
          yield* Deferred.succeed(polled, undefined);
          return Response_.fromWeb(
            req,
            how === "expired"
              ? Response.json({ code: 3004 }, { status: 400 })
              : Response.json({
                  code: 0,
                  data: { status: how === "refused" ? "failed" : "pending" },
                }),
          );
        }),
      );
      const h = yield* harness(http);
      yield* h.controller.start("owner", Effect.void, "zai-subscription");
      if (how === "timeout" || how === "cancelled") {
        yield* Deferred.await(polled);
        const waiting = yield* h.phase("waiting");
        if (how === "cancelled") {
          yield* h.controller.cancel("owner", waiting.flowId!);
          yield* TestClock.adjust("6 seconds");
          assert.equal(polls, 1);
        } else yield* TestClock.adjust("5 seconds");
      }
      const final = yield* h.phase(how === "cancelled" ? "cancelled" : "failed");
      assert.isNull(final.interaction);
      assert.isUndefined(yield* h.credentials.get);
      assert.equal(h.changed(), 0);
    }).pipe(Effect.scoped, Effect.provide(host)),
);
