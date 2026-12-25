import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Request from "effect/http/HttpClientRequest";
import * as Response_ from "effect/http/HttpClientResponse";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import {
  makeGlmZcodeCredentials,
  sha256Hex,
  type GlmZcodeOAuthCredential,
  type GlmZcodeFamily,
} from "./credentials.ts";
import { makeGlmZcodePatManager, verifyPersonalEntitlement } from "./pat.ts";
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

const seed = (family: GlmZcodeFamily): GlmZcodeOAuthCredential => ({
  mode: "oauth",
  family,
  zcodeJwtToken: "product-jwt",
  rawFamilyToken: "family-token",
  user: { userId: "user" },
  accountIdentity: "user",
  sessionRevision: "session",
  generation: 1,
});
const loc = { orgId: "org", projectId: "project", apiKeyId: "key" };
const body = (r: Request.HttpClientRequest) =>
  r.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(r.body.body)) : undefined;
const ok = (data: unknown) => Response.json({ code: "200", data });
const issue = (token: string, expiresIn = 600) =>
  ok({ enable: true, accessToken: token, tokenType: "Bearer", expiresIn, expiresAt: 9999999999 });
const setup = Effect.fnUntraced(function* (
  credential: GlmZcodeOAuthCredential,
  http: HttpClient.HttpClient,
) {
  const credentials = yield* makeGlmZcodeCredentials(instanceId);
  yield* credentials.save(credential);
  const manager = yield* makeGlmZcodePatManager(credentials).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
  );
  return { credentials, manager };
});
it.effect.each(["zai", "bigmodel"] as const)(
  "resolves the personal %s token and coalesces simultaneous lookup and creation",
  (family) =>
    Effect.gen(function* () {
      const original = seed(family);
      const calls: string[] = [];
      const orgs = [
        {
          organizationId: "team",
          organizationName: "默认机构",
          projects: [{ projectId: "team-project", projectType: " 2 " }],
        },
        { organizationId: "other", projects: [{ projectId: "unused" }] },
        {
          organizationId: "org/1",
          organizationName: "我的默认机构",
          projects: [{ projectId: "p0" }, { projectId: "p/1", projectName: "默认项目 A" }],
        },
      ];
      const token = family === "zai" ? "business" : original.rawFamilyToken;
      const { credentials, manager } = yield* setup(
        original,
        mockHttp((req) => {
          calls.push(req.method + " " + new URL(req.url).pathname);
          assert.include(req.headers["content-type"], "application/json");
          assert.equal(
            new URL(req.url).origin,
            family === "zai" ? "https://api.z.ai" : "https://bigmodel.cn",
          );
          if (req.url.endsWith("/z/login")) {
            assert.deepEqual(body(req), { token: original.rawFamilyToken });
            assert.isUndefined(req.headers.authorization);
            return ok({ access_token: token, expires_in: 2000 });
          }
          if (req.url.endsWith("/getCustomerInfo")) {
            assert.equal(req.headers.authorization, token);
            return ok({ organizations: orgs });
          }
          if (req.url.endsWith("/api_keys")) {
            assert.include(req.url, "/org%2F1/projects/p%2F1/");
            assert.equal(req.headers.authorization, family === "zai" ? "Bearer business" : token);
            if (req.method === "GET") return ok([{ name: "different", apiKey: "unrelated" }]);
            assert.deepEqual(body(req), { name: "zcode-api-key", usageScene: 1 });
            return ok({ apiKey: "key/a" });
          }
          assert.include(req.url, "/key%2Fa/access_tokens");
          assert.equal(req.headers.authorization, "Bearer " + token);
          assert.deepEqual(body(req), { clientType: "zcode", clientVersion: "4.0.0" });
          return issue("pat", 600);
        }),
      );
      const [a, b] = yield* Effect.all([manager.resolve(original), manager.resolve(original)], {
        concurrency: 2,
      });
      assert.deepEqual(a, b);
      assert.equal(a.apiKey, "pat");
      assert.equal(a.expiresAtMs, 600000);
      assert.equal(
        a.accountScope,
        yield* sha256Hex(
          JSON.stringify([
            family,
            "individual-coding-plan",
            null,
            "family-token",
            "product-jwt",
            "session",
            "user",
            "user",
          ]),
        ),
      );
      assert.deepEqual(a.credential.location, {
        orgId: "org/1",
        projectId: "p/1",
        apiKeyId: "key/a",
      });
      assert.deepEqual(yield* credentials.get, a.credential);
      assert.equal(calls.length, family === "zai" ? 5 : 4);
      yield* manager.resolve(original);
      assert.equal(calls.length, family === "zai" ? 5 : 4);
    }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect(
  "refreshes only a matching rejected PAT, preserves scope and never reuses the rejected token",
  () =>
    Effect.gen(function* () {
      const c = { ...seed("bigmodel"), location: loc };
      let count = 0;
      const { manager } = yield* setup(
        c,
        mockHttp(() => issue("pat-" + ++count)),
      );
      const a = yield* manager.resolve(c);
      const rejectedProjectTokenFingerprint = yield* sha256Hex(a.apiKey);
      assert.equal(
        (yield* Effect.flip(manager.resolve(c, { rejectedProjectTokenFingerprint }))).reason,
        "changed",
      );
      assert.equal(
        (yield* Effect.flip(manager.resolve(c, { expectedAccountScope: "bad" }))).reason,
        "changed",
      );
      const recovery = { expectedAccountScope: a.accountScope, rejectedProjectTokenFingerprint };
      const b = yield* manager.resolve(c, recovery);
      assert.equal(b.apiKey, "pat-2");
      assert.equal(b.accountScope, a.accountScope);
      assert.equal((yield* manager.resolve(c, recovery)).apiKey, b.apiKey);
      assert.equal(count, 2);
    }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect(
  "retries a Z.ai Bearer 401 with a fresh business token and never exchanges the previous business token",
  () =>
    Effect.gen(function* () {
      const c = {
        ...seed("zai"),
        businessToken: "expired-at-server",
        businessTokenExpiresAtMs: 500000,
        location: loc,
      };
      const auth: string[] = [];
      const { manager } = yield* setup(
        c,
        mockHttp((r) => {
          if (r.url.endsWith("/z/login")) {
            assert.deepEqual(body(r), { token: "family-token" });
            return ok({ accessToken: "fresh", expiresIn: 1000 });
          }
          auth.push(r.headers.authorization!);
          return r.headers.authorization === "Bearer fresh"
            ? issue("pat")
            : Response.json({}, { status: 401 });
        }),
      );
      assert.equal((yield* manager.resolve(c)).businessToken, "fresh");
      assert.deepEqual(auth, ["Bearer expired-at-server", "Bearer fresh"]);
    }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect(
  "does not retry the raw customer-info 401 or create a key over a malformed same-name record",
  () =>
    Effect.gen(function* () {
      const c = { ...seed("zai"), businessToken: "cached", businessTokenExpiresAtMs: 500000 };
      let n = 0;
      const { manager } = yield* setup(
        c,
        mockHttp((req) => {
          n++;
          assert.isTrue(req.url.endsWith("getCustomerInfo"));
          return Response.json({}, { status: 401 });
        }),
      );
      assert.equal((yield* Effect.flip(manager.resolve(c))).status, 401);
      assert.equal(n, 1);
      const { manager: other } = yield* setup(
        c,
        mockHttp((req) => {
          assert.equal(req.method, "GET");
          return ok(
            req.url.endsWith("getCustomerInfo")
              ? { organizations: [{ organizationId: "org", projects: [{ projectId: "p" }] }] }
              : [{ name: "zcode-api-key" }],
          );
        }),
      );
      assert.equal((yield* Effect.flip(other.resolve(c))).reason, "invalid");
    }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect(
  "uses the earlier PAT expiry, backs off after an early refresh failure, then invalidates a missing key location",
  () =>
    Effect.gen(function* () {
      const c = { ...seed("bigmodel"), location: loc };
      let count = 0;
      const { manager, credentials } = yield* setup(
        c,
        mockHttp(() => {
          count++;
          return count === 1
            ? ok({ accessToken: "first", tokenType: "Bearer", expiresIn: 400, expiresAt: 300 })
            : Response.json({}, { status: count === 2 ? 503 : 404 });
        }),
      );
      assert.equal((yield* manager.resolve(c)).expiresAtMs, 300000);
      yield* TestClock.adjust("151 seconds");
      assert.equal((yield* manager.resolve(c)).apiKey, "first");
      assert.equal(count, 2);
      yield* TestClock.adjust("4 seconds");
      yield* manager.resolve(c);
      assert.equal(count, 2);
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* Effect.flip(manager.resolve(c))).status, 404);
      const saved = yield* credentials.get;
      assert.isTrue(saved?.mode === "oauth" && saved.location === undefined);
    }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect(
  "retries cold issuance once, honors long Retry-After, and discards an in-flight generation on logout",
  () =>
    Effect.gen(function* () {
      const c = { ...seed("bigmodel"), location: loc };
      let count = 0;
      const { manager } = yield* setup(
        c,
        mockHttp(() => (++count === 1 ? Response.json({}, { status: 502 }) : issue("recovered"))),
      );
      assert.equal((yield* manager.resolve(c)).apiKey, "recovered");
      assert.equal(count, 2);
      const { manager: limited } = yield* setup(
        c,
        mockHttp(() => Response.json({}, { status: 429, headers: { "retry-after": "8" } })),
      );
      assert.equal((yield* Effect.flip(limited.resolve(c))).status, 429);
      const entered = yield* Deferred.make<void>();
      const { manager: pending, credentials } = yield* setup(
        c,
        HttpClient.make(() =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      );
      const fiber = yield* Effect.flip(pending.resolve(c)).pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* credentials.remove;
      yield* pending.invalidateGeneration();
      assert.equal((yield* Fiber.join(fiber)).reason, "changed");
      assert.isUndefined(yield* credentials.get);
    }).pipe(Effect.scoped, Effect.provide(host)),
);
it.effect.each([
  [200, { code: 0, data: [] }, "not_entitled"],
  [
    200,
    { data: [{ productName: "coding", status: "EXPIRED", inCurrentPeriod: false }] },
    "not_entitled",
  ],
  [
    200,
    { data: [{ productId: "personal-CODING", status: "VALID", inCurrentPeriod: true }] },
    "entitled",
  ],
  [200, { data: [{ productName: "coding", status: "VALID" }] }, "unknown"],
  [403, {}, "auth_failed"],
  [502, {}, "unknown"],
] as const)("classifies personal entitlement %s %j", ([status, payload, expected]) =>
  verifyPersonalEntitlement("bigmodel", "test-pat").pipe(
    Effect.tap((r) => Effect.sync(() => assert.equal(r, expected))),
    Effect.provideService(
      HttpClient.HttpClient,
      mockHttp((r) => {
        assert.equal(r.headers.authorization, "test-pat");
        assert.equal(r.url, "https://bigmodel.cn/api/biz/subscription/list");
        return Response.json(payload, { status });
      }),
    ),
  ),
);

it.effect(
  "renews the business JWT before its embedded expiry while retaining the live model PAT",
  () =>
    Effect.gen(function* () {
      const c = { ...seed("zai"), location: loc };
      const jwt = "test." + Buffer.from('{"exp":250}').toString("base64url") + ".fixture";
      let exchanges = 0;
      let issued = 0;
      const { manager, credentials } = yield* setup(
        c,
        mockHttp((req) => {
          if (req.url.endsWith("/z/login")) {
            assert.deepEqual(body(req), { token: "family-token" });
            return ok({
              access_token: ++exchanges === 1 ? jwt : "fresh-business",
              expires_in: 1800,
            });
          }
          issued++;
          return issue("good-pat", 1200);
        }),
      );
      const first = yield* manager.resolve(c, { passive: true });
      assert.equal(first.credential.businessTokenExpiresAtMs, 250000);
      yield* TestClock.adjust("131 seconds");
      const next = yield* manager.resolve(c, { passive: true });
      assert.equal(next.businessToken, "fresh-business");
      assert.equal(next.apiKey, "good-pat");
      assert.equal(issued, 1);
      assert.equal(exchanges, 2);
      assert.deepEqual(yield* credentials.get, next.credential);
    }).pipe(Effect.scoped, Effect.provide(host)),
);

it.effect(
  "refuses a reissued rejected token and ignores a late result after stored credentials change",
  () =>
    Effect.gen(function* () {
      const c = { ...seed("bigmodel"), location: loc };
      const { manager } = yield* setup(
        c,
        mockHttp(() => issue("rejected-pat")),
      );
      const first = yield* manager.resolve(c);
      const rejected = yield* sha256Hex(first.apiKey);
      assert.equal(
        (yield* Effect.flip(
          manager.resolve(c, {
            expectedAccountScope: first.accountScope,
            rejectedProjectTokenFingerprint: rejected,
          }),
        )).reason,
        "rejected",
      );
      assert.equal((yield* Effect.flip(manager.resolve(c))).reason, "rejected");
      const waiting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const other = yield* setup(
        c,
        HttpClient.make((req) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(waiting, undefined);
            yield* Deferred.await(release);
            return Response_.fromWeb(req, issue("stale-pat"));
          }),
        ),
      );
      const call = yield* Effect.flip(other.manager.resolve(c)).pipe(Effect.forkScoped);
      yield* Deferred.await(waiting);
      yield* other.credentials.save({ ...c, generation: 2, sessionRevision: "new" });
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(call)).reason, "changed");
    }).pipe(Effect.scoped, Effect.provide(host)),
);

it.effect("keeps shared PAT issuance running when one session cancels its request", () =>
  Effect.gen(function* () {
    const c = { ...seed("bigmodel"), location: loc };
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let calls = 0;
    const { manager } = yield* setup(
      c,
      HttpClient.make((req) =>
        Effect.gen(function* () {
          calls++;
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          return Response_.fromWeb(req, issue("shared"));
        }),
      ),
    );
    const first = yield* manager.resolve(c).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(first);
    const second = yield* manager.resolve(c).pipe(Effect.forkScoped);
    yield* Deferred.succeed(release, undefined);
    assert.equal((yield* Fiber.join(second)).apiKey, "shared");
    assert.equal(calls, 1);
  }).pipe(Effect.scoped, Effect.provide(host)),
);
