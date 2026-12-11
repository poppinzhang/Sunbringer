import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Digest from "effect/crypto/Digest";
import type * as HttpClient from "effect/http/HttpClient";
import {
  businessOriginForFamily,
  finite,
  object,
  requestJson,
  sha256Hex,
  stringValue,
  successStatus,
  validEnvelope,
  type GlmZcodeCredentials,
  type GlmZcodeFamily,
  type GlmZcodeLocation,
  type GlmZcodeOAuthCredential,
} from "./credentials.ts";

export class GlmZcodePatError extends Schema.TaggedError<
  GlmZcodePatError,
  { readonly brand: unique symbol }
>()("GlmZcodePatError", {
  reason: Schema.Literals([
    "network",
    "timeout",
    "http",
    "invalid",
    "changed",
    "disabled",
    "rejected",
  ]),
  status: Schema.optionalKey(Schema.Number),
  retryAfter: Schema.optionalKey(Schema.String),
}) {}
const fail = (reason: GlmZcodePatError["reason"]) => new GlmZcodePatError({ reason });
const temporary = (e: GlmZcodePatError) =>
  e.reason === "network" || e.reason === "timeout" || e.status === 429 || (e.status ?? 0) >= 500;
const rawToken = (s: string) =>
  s
    .trim()
    .replace(/^Bearer\s+/i, "")
    .trim();
const positive = (n: unknown): n is number => finite(n) && n > 0;
const list = (value: unknown) => (Array.isArray(value) ? value.map(object) : []);
const send = Effect.fn("GlmZcode.managementRequest")(function* (
  url: string,
  authorization?: string,
  body?: Record<string, unknown>,
  exchange = false,
) {
  const r = yield* requestJson(
    url,
    { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
    body,
  ).pipe(Effect.mapError((e) => fail(e.reason)));
  if (!successStatus(r.status))
    return yield* new GlmZcodePatError({
      reason: "http",
      status: r.status,
      ...(r.retryAfter ? { retryAfter: r.retryAfter } : {}),
    });
  const code = r.body.code;
  if (
    r.body.success === false ||
    (!(exchange && code == null) && ![0, 200, "0", "200"].includes(code as string | number))
  )
    return yield* fail("invalid");
  return r.body.data;
});
const decodeJwtExpiry = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ exp: Schema.Finite })),
);
function jwtExpiry(token: string) {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  const decoded = decodeJwtExpiry(Buffer.from(payload, "base64url").toString());
  return Option.isSome(decoded) && positive(decoded.value.exp)
    ? decoded.value.exp * 1000
    : undefined;
}
const encodeTuple = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const accountScope = (c: GlmZcodeOAuthCredential) =>
  sha256Hex(
    encodeTuple([
      c.family,
      "individual-coding-plan",
      null,
      c.rawFamilyToken.trim(),
      c.zcodeJwtToken.trim(),
      c.sessionRevision,
      c.accountIdentity,
      c.user.userId,
    ]),
  );
function chooseProject(data: unknown) {
  const orgs = list(object(data).organizations)
    .map((org) => ({
      id: stringValue(org.organizationId),
      name: stringValue(org.organizationName),
      projects: list(org.projects).filter(
        (p) => stringValue(p.projectId) && String(p.projectType ?? "").trim() !== "2",
      ),
    }))
    .filter((o) => o.id && o.projects.length);
  const org = orgs.find((o) => o.name?.includes("默认机构")) ?? orgs[0];
  const project =
    org?.projects.find((p) => stringValue(p.projectName)?.includes("默认项目")) ?? org?.projects[0];
  const projectId = stringValue(project?.projectId);
  return org?.id && projectId ? { orgId: org.id, projectId } : undefined;
}
const keysPath = (loc: Pick<GlmZcodeLocation, "orgId" | "projectId">) =>
  "/api/biz/v1/organization/" +
  encodeURIComponent(loc.orgId) +
  "/projects/" +
  encodeURIComponent(loc.projectId) +
  "/api_keys";

type Entitlement = "entitled" | "not_entitled" | "auth_failed" | "unknown";
export const verifyPersonalEntitlement = Effect.fn("GlmZcode.verifyEntitlement")(function* (
  family: GlmZcodeFamily,
  pat: string,
): Effect.fn.Return<Entitlement, never, HttpClient.HttpClient> {
  const r = yield* requestJson(businessOriginForFamily(family) + "/api/biz/subscription/list", {
    authorization: pat,
    "content-type": "application/json",
  }).pipe(Effect.result);
  if (Result.isFailure(r)) return "unknown";
  const { status, body } = r.success;
  if (status === 401 || status === 403) return "auth_failed";
  if (!successStatus(status) || !validEnvelope(body) || !Array.isArray(body.data)) return "unknown";
  let malformed = false;
  for (const entry of body.data) {
    const row = object(entry);
    if (!stringValue(row.productId) && !stringValue(row.productName)) {
      malformed = true;
      continue;
    }
    if (!/coding/i.test([row.productId, row.productName].join(" "))) continue;
    if (row.status === "VALID" && row.inCurrentPeriod === true) return "entitled";
    if (!stringValue(row.status) || typeof row.inCurrentPeriod !== "boolean") malformed = true;
  }
  return malformed ? "unknown" : "not_entitled";
});

interface Recovery {
  expectedAccountScope?: string;
  rejectedProjectTokenFingerprint?: string;
  passive?: boolean;
}
interface Material {
  apiKey: string;
  apiKeyId: string;
  accountScope: string;
  expiresAtMs: number;
  credential: GlmZcodeOAuthCredential;
  businessToken: string;
}
export const makeGlmZcodePatManager = Effect.fn("GlmZcode.makePatManager")(function* (
  credentials: GlmZcodeCredentials,
) {
  const services = yield* Effect.context<
    HttpClient.HttpClient | Digest.Digest | SecureRandom.SecureRandom
  >();
  const random = yield* SecureRandom.SecureRandom;
  const owner = yield* Scope.Scope;
  const issueLock = yield* Semaphore.make(1);
  const rejectedFingerprints = new Map<string, string>();
  let generation = yield* Deferred.make<void>();
  let cached: { material: Material; fingerprint: string; retryAt: number } | undefined;
  let businessCache:
    | { session: string; token: string; expires: number; known: boolean }
    | undefined;
  const inFlight = new Map<string, Fiber.Fiber<Material, GlmZcodePatError>>();
  const invalidateGeneration = Effect.fn("GlmZcode.invalidateGeneration")(function* () {
    const previous = generation;
    generation = yield* Deferred.make<void>();
    cached = undefined;
    businessCache = undefined;
    inFlight.clear();
    rejectedFingerprints.clear();
    yield* Deferred.succeed(previous, undefined);
  });
  const resolve = Effect.fn("GlmZcode.resolvePat")(function* (
    original: GlmZcodeOAuthCredential,
    recovery: Recovery = {},
    candidate = false,
  ) {
    const captured = generation;
    const initialScope = yield* accountScope(original);
    if (
      (recovery.expectedAccountScope !== undefined &&
        recovery.expectedAccountScope !== initialScope) ||
      (recovery.rejectedProjectTokenFingerprint !== undefined &&
        !/^[a-f0-9]{64}$/.test(recovery.rejectedProjectTokenFingerprint)) ||
      (recovery.rejectedProjectTokenFingerprint && recovery.expectedAccountScope !== initialScope)
    )
      return yield* fail("changed");
    const scopeKey = encodeTuple([
      initialScope,
      original.generation,
      recovery.rejectedProjectTokenFingerprint ?? null,
      candidate,
      recovery.passive ?? false,
    ]);
    const fetch = Effect.gen(function* () {
      let credential = original;
      const readCurrent = Effect.gen(function* () {
        const current = yield* credentials.get.pipe(Effect.mapError(() => fail("changed")));
        if (
          current?.mode !== "oauth" ||
          current.sessionRevision !== original.sessionRevision ||
          current.generation !== original.generation ||
          (yield* accountScope(current)) !== initialScope
        )
          return yield* fail("changed");
        return current;
      });
      if (!candidate) credential = yield* readCurrent;
      const now = yield* Clock.currentTimeMillis;
      const previous =
        cached?.material.accountScope === initialScope &&
        cached.material.credential.generation === credential.generation &&
        cached.material.apiKeyId === credential.location?.apiKeyId &&
        cached.material.credential.location?.orgId === credential.location?.orgId &&
        cached.material.credential.location?.projectId === credential.location?.projectId
          ? cached
          : undefined;
      const rejected =
        previous && previous.fingerprint === recovery.rejectedProjectTokenFingerprint;
      if (rejected || (!previous && recovery.rejectedProjectTokenFingerprint)) {
        rejectedFingerprints.set(initialScope, recovery.rejectedProjectTokenFingerprint!);
        cached = undefined;
      }
      const canReusePat =
        previous &&
        !rejected &&
        previous.material.expiresAtMs > now &&
        (previous.material.expiresAtMs > now + 150000 || previous.retryAt > now);
      if (canReusePat && !recovery.passive) return previous.material;
      const fallback = Effect.fn("GlmZcode.patRefreshFallback")(function* (
        error: GlmZcodePatError,
      ) {
        const failedAt = yield* Clock.currentTimeMillis;
        if (previous && !rejected && temporary(error) && previous.material.expiresAtMs > failedAt) {
          previous.retryAt = failedAt + 5000;
          return previous.material;
        }
        if (cached === previous) cached = undefined;
        return yield* error;
      });
      const origin = businessOriginForFamily(credential.family);
      const persist = () =>
        candidate
          ? Effect.void
          : credentials.updateOAuth(credential).pipe(Effect.mapError(() => fail("changed")));
      const business = Effect.fnUntraced(function* (force = false) {
        if (credential.family === "bigmodel") return rawToken(credential.rawFamilyToken);
        const start = yield* Clock.currentTimeMillis;
        const stored = credential.businessToken;
        const knownExpiry = credential.businessTokenExpiresAtMs ?? (stored && jwtExpiry(stored));
        const known =
          businessCache?.session === credential.sessionRevision
            ? businessCache
            : stored && typeof knownExpiry === "number"
              ? { token: stored, expires: knownExpiry, known: true }
              : undefined;
        if (known && !force && known.expires > start + 120000) return known.token;
        const exchange = yield* send(
          origin + "/api/auth/z/login",
          undefined,
          { token: credential.rawFamilyToken },
          true,
        ).pipe(Effect.result);
        if (Result.isFailure(exchange)) {
          if (
            !force &&
            known?.known &&
            known.expires > (yield* Clock.currentTimeMillis) &&
            temporary(exchange.failure)
          )
            return known.token;
          return yield* exchange.failure;
        }
        const data = object(exchange.success);
        const value = stringValue(data.access_token) ?? stringValue(data.accessToken);
        const token = value && rawToken(value);
        if (!token) return yield* fail("invalid");
        const ttl = data.expires_in ?? data.expiresIn;
        const expiry = Math.min(
          jwtExpiry(token) ?? Infinity,
          positive(ttl) ? start + ttl * 1000 : Infinity,
        );
        if (expiry <= start) return yield* fail("invalid");
        const { businessTokenExpiresAtMs: _old, ...rest } = credential;
        credential = {
          ...rest,
          businessToken: token,
          ...(Number.isFinite(expiry) ? { businessTokenExpiresAtMs: expiry } : {}),
        };
        businessCache = {
          session: credential.sessionRevision,
          token,
          expires: Number.isFinite(expiry) ? expiry : start + 300000,
          known: Number.isFinite(expiry),
        };
        yield* persist();
        return token;
      });
      const login = yield* business().pipe(Effect.result);
      if (Result.isFailure(login)) return yield* fallback(login.failure);
      let token = login.success;
      let retriedBusinessLogin = false;
      if (canReusePat) {
        previous.material = { ...previous.material, credential, businessToken: token };
        return previous.material;
      }
      const call = Effect.fnUntraced(function* (
        route: string,
        bearer: boolean,
        body?: Record<string, unknown>,
      ) {
        const request = () => send(origin + route, bearer ? "Bearer " + token : token, body);
        const r = yield* request().pipe(Effect.result);
        if (Result.isSuccess(r)) return r.success;
        if (
          credential.family !== "zai" ||
          !bearer ||
          retriedBusinessLogin ||
          r.failure.status !== 401
        )
          return yield* r.failure;
        retriedBusinessLogin = true;
        token = yield* business(true);
        return yield* request();
      });
      let loc = credential.location;
      if (!loc) {
        const project = chooseProject(yield* call("/api/biz/customer/getCustomerInfo", false));
        if (!project) return yield* fail("invalid");
        const route = keysPath(project);
        const bearer = credential.family === "zai";
        const keys = yield* call(route, bearer);
        if (!Array.isArray(keys)) return yield* fail("invalid");
        const existing = keys.find((k) => object(k).name === "zcode-api-key");
        if (!existing && recovery.passive) return yield* fail("invalid");
        const key =
          existing ?? (yield* call(route, bearer, { name: "zcode-api-key", usageScene: 1 }));
        const apiKeyId = stringValue(object(key).apiKey);
        if (!apiKeyId) return yield* fail("invalid");
        loc = { ...project, apiKeyId };
        const identity =
          credential.family === "bigmodel" && candidate
            ? "key-" + (yield* sha256Hex(encodeTuple([loc.orgId, loc.projectId]))).slice(0, 24)
            : credential.accountIdentity;
        credential = { ...credential, location: loc, accountIdentity: identity };
        yield* persist();
      }
      const route = keysPath(loc) + "/" + encodeURIComponent(loc.apiKeyId) + "/access_tokens";
      const issue = Effect.fnUntraced(function* () {
        const started = yield* Clock.currentTimeMillis;
        const data = object(
          yield* call(route, true, { clientType: "zcode", clientVersion: "4.0.0" }),
        );
        if (data.enable === false) return yield* fail("disabled");
        const apiKey = stringValue(data.accessToken);
        if (
          (data.enable !== undefined && data.enable !== true) ||
          !apiKey ||
          data.tokenType !== "Bearer" ||
          !positive(data.expiresIn) ||
          !positive(data.expiresAt)
        )
          return yield* fail("invalid");
        const expiresAtMs = Math.min(started + data.expiresIn * 1000, data.expiresAt * 1000);
        if (expiresAtMs <= (yield* Clock.currentTimeMillis)) return yield* fail("invalid");
        return { apiKey, expiresAtMs };
      });
      const retry = Effect.fnUntraced(function* (error: GlmZcodePatError) {
        if (
          !temporary(error) ||
          (previous &&
            !rejected &&
            previous.material.expiresAtMs > (yield* Clock.currentTimeMillis))
        )
          return yield* error;
        if (error.status === 429) {
          const after = error.retryAfter;
          const minimum = !after
            ? 0
            : Number.isFinite(Number(after))
              ? Number(after) * 1000
              : Date.parse(after) - (yield* Clock.currentTimeMillis);
          if (minimum > 1000) return yield* error;
          yield* Effect.sleep(
            Math.max(Number.isFinite(minimum) ? minimum : 0, yield* random.intBetween(250, 1000)),
          );
        }
        return yield* issue();
      });
      const issued = yield* issue().pipe(Effect.catch(retry), Effect.result);
      if (Result.isFailure(issued)) {
        const err = issued.failure;
        if (err.status === 404) {
          const { location: _obsolete, ...rest } = credential;
          credential = rest;
          yield* persist();
        }
        return yield* fallback(err);
      }
      const fingerprint = yield* sha256Hex(issued.success.apiKey);
      if (
        fingerprint === recovery.rejectedProjectTokenFingerprint ||
        rejectedFingerprints.get(initialScope) === fingerprint
      )
        return yield* fail("rejected");
      if (!candidate) {
        const active = yield* readCurrent;
        if (
          active.location?.apiKeyId !== loc.apiKeyId ||
          active.location.orgId !== loc.orgId ||
          active.location.projectId !== loc.projectId
        )
          return yield* fail("changed");
      }
      if (captured !== generation) return yield* fail("changed");
      const material = {
        ...issued.success,
        apiKeyId: loc.apiKeyId,
        accountScope: yield* accountScope(credential),
        credential,
        businessToken: token,
      };
      if (!candidate) cached = { material, fingerprint, retryAt: 0 };
      return material;
    }).pipe(
      Effect.provide(services),
      issueLock.withPermit,
      Effect.raceFirst(Deferred.await(captured).pipe(Effect.andThen(Effect.fail(fail("changed"))))),
    );
    if (candidate) return yield* fetch;
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const running = inFlight.get(scopeKey);
        if (running) return yield* restore(Fiber.join(running));
        // Session cancellation releases only that caller. Logout and the provider scope own issuance.
        const fiber = yield* fetch.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (captured === generation) inFlight.delete(scopeKey);
            }),
          ),
          Effect.forkIn(owner),
        );
        inFlight.set(scopeKey, fiber);
        return yield* restore(Fiber.join(fiber));
      }),
    );
  }, Effect.provide(services));
  return {
    resolve: (credential: GlmZcodeOAuthCredential, recovery?: Recovery) =>
      resolve(credential, recovery),
    verifyLogin: (credential: GlmZcodeOAuthCredential) => resolve(credential, {}, true),
    invalidateGeneration,
    verifyPersonalEntitlement: (family: GlmZcodeFamily, pat: string) =>
      verifyPersonalEntitlement(family, pat).pipe(Effect.provide(services)),
  };
});
export type GlmZcodePatManager = Effect.Success<ReturnType<typeof makeGlmZcodePatManager>>;
