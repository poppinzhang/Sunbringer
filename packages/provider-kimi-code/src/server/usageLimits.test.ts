import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import { resolveSlot } from "./config.ts";
import { credentialPath, readCredential, saveCredential } from "./credentials.ts";
import {
  checkKimiAccount,
  hasExhaustedKimiUsageWindow,
  kimiCodeUsageLimitResetAt,
  passiveKimiAccount,
} from "./usageLimits.ts";
import { mockHttp, platform, testHome } from "./testHelpers.ts";

it.effect(
  "maps Kimi quota percentages, monthly spend, profile and cross-environment fingerprint",
  () =>
    Effect.gen(function* () {
      const { home, env } = yield* testHome();
      const slot = yield* resolveSlot({}, undefined, {});
      yield* saveCredential(home, slot, {
        access_token: "ok",
        refresh_token: "refresh",
        expires_at: 9999999999,
      });
      const client = mockHttp((r) => {
        assert.equal(r.headers.authorization, "Bearer ok");
        assert.equal(r.headers["user-agent"], "kimi-code-cli/3.0.1");
        assert.match(r.headers["x-msh-device-id"]!, /^[\da-f-]{36}$/u);
        return Response.json(
          r.url.endsWith("/me")
            ? {
                user_id: "user1",
                email: "test@example.test",
                user_level_name: "Pro",
                workspace_name: "Work",
              }
            : {
                usages: {
                  limit_5h: { used_ratio: "1", reset_time: "2030-01-01T00:00:00Z" },
                  limit_7d: { used_ratio: 1.3, reset_time: "2030-02-01T00:00:00Z" },
                  limit_month_total: { used_ratio: 0.22 },
                  limit_month_code: { used_ratio: 0.7 },
                },
                boosterWallet: {
                  monthlyChargeLimitEnabled: true,
                  monthlyChargeLimit: { priceInCents: 400 },
                  monthlyUsed: { priceInCents: 100 },
                },
              },
        );
      });
      const got = yield* checkKimiAccount(env, slot, "3.0.1").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      assert.deepEqual(got.auth, {
        status: "authenticated",
        type: "oauth",
        canLogout: true,
        label: "Pro",
        email: "test@example.test",
        workspaceId: "Work",
      });
      assert.deepEqual(
        got.usageLimits?.windows.map((w) => [w.id, w.usedPercent]),
        [
          ["five_hour", 100],
          ["seven_day", 100],
          ["monthly", 22],
          ["monthly_spend", 25],
        ],
      );
      assert.equal(
        got.usageLimits?.credentialFingerprint,
        "7b9401fcce4bc059f648ae0757945807be6c559341f244178461396b8dd88273",
      );
      assert.equal(kimiCodeUsageLimitResetAt(got.usageLimits, 0), "2030-02-01T00:00:00.000Z");
      assert.isTrue(hasExhaustedKimiUsageWindow(got.usageLimits, 0));
      assert.isUndefined(kimiCodeUsageLimitResetAt(got.usageLimits, Date.parse("2031-01-01")));
      assert.isFalse(hasExhaustedKimiUsageWindow(got.usageLimits, Date.parse("2031-01-01")));
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect(
  "keeps quota windows when boosterWallet has an unexpected shape and omits secret fingerprints",
  () =>
    Effect.gen(function* () {
      const { home, env } = yield* testHome();
      const slot = yield* resolveSlot({}, undefined, {});
      yield* saveCredential(home, slot, {
        access_token: "ok",
        refresh_token: "secret-refresh-token",
        expires_at: 9999999999,
      });
      const client = mockHttp((r) =>
        r.url.endsWith("/me")
          ? new Response(null, { status: 502 })
          : Response.json({
              usages: { limit_5h: { used_ratio: 0.4 } },
              boosterWallet: { monthlyChargeLimitEnabled: "unexpected-string" },
            }),
      );
      const first = yield* checkKimiAccount(env, slot, "2.9.0").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      assert.deepEqual(
        first.usageLimits?.windows.map((w) => [w.id, w.usedPercent]),
        [["five_hour", 40]],
      );
      assert.isUndefined(first.usageLimits?.credentialFingerprint);
      const preserved = yield* checkKimiAccount(env, slot, "2.9.0", {
        auth: { status: "authenticated", type: "oauth", label: "Pro", canLogout: true },
        credentialFingerprint: "stable-user-hash",
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));
      assert.equal(preserved.auth.label, "Pro");
      assert.equal(preserved.usageLimits?.credentialFingerprint, "stable-user-hash");

      const passive = yield* passiveKimiAccount(env, slot);
      assert.equal(passive.auth.status, "authenticated");
      assert.isTrue(passive.usageLimits?.needsUsageAccess);
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect.each([
  { force: true, name: "refreshes exactly once after a 401" },
  { force: false, name: "rotates near-expiry tokens before probing" },
])("$name", ({ force }) =>
  Effect.gen(function* () {
    const { fs, home, env, path } = yield* testHome();
    const slot = yield* resolveSlot({}, undefined, {});
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    yield* saveCredential(home, slot, {
      access_token: "old",
      refresh_token: "refresh1",
      expires_at: now + (force ? 600 : 120),
    });
    const calls: string[] = [];
    const client = mockHttp((r) => {
      calls.push(r.url);
      if (r.url.endsWith("/token"))
        return Response.json({
          access_token: "new",
          refresh_token: "refresh2",
          expires_in: 3600,
        });
      if (r.url.endsWith("/me")) return new Response(null, { status: 503 });
      if (r.headers.authorization === "Bearer old") return new Response(null, { status: 401 });
      assert.equal(r.headers.authorization, "Bearer new");
      return Response.json({ usages: { limit_month_code: { used_ratio: "0.75" } } });
    });
    const got = yield* checkKimiAccount(env, slot, null).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );
    assert.equal(calls.filter((c) => c.endsWith("/token")).length, 1);
    assert.equal(calls.filter((c) => c.endsWith("/usages")).length, force ? 2 : 1);
    assert.equal(got.usageLimits?.windows[0]?.id, "monthly_code");
    assert.isUndefined(got.usageLimits?.credentialFingerprint);
    assert.deepEqual(got.auth, {
      status: "authenticated",
      type: "oauth",
      label: "Kimi Code",
      canLogout: true,
    });
    assert.equal((yield* readCredential(home, slot))?.refresh_token, "refresh2");
    if ((yield* HostProcess.Platform) !== "win32") {
      assert.equal((yield* fs.stat(yield* credentialPath(home, slot))).mode & 0o777, 0o600);
      assert.equal((yield* fs.stat(path.join(home, "credentials"))).mode & 0o777, 0o700);
    }
    assert.deepEqual(yield* fs.readDirectory(path.join(home, "credentials")), ["kimi-code.json"]);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);
it.effect(
  "avoids account requests for missing credentials, revoked tokens and explicitly configured API keys",
  () =>
    Effect.gen(function* () {
      const { home, env, fs, path } = yield* testHome();
      const slot = yield* resolveSlot({}, "global", {});
      const check = (input: typeof env & { KIMI_API_KEY?: string }) =>
        checkKimiAccount(input, slot, null).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            mockHttp(() => {
              throw new Error("Unexpected account request");
            }),
          ),
        );
      assert.deepEqual((yield* check(env)).auth, { status: "unauthenticated", canLogout: false });
      yield* saveCredential(home, slot, {
        access_token: "",
        refresh_token: "revoked",
        revoked_reason_code: "revoked",
      });
      assert.isUndefined((yield* check(env)).usageLimits);
      const key = yield* check({ ...env, KIMI_API_KEY: "key" });
      assert.equal(key.auth.type, "api_key");
      assert.equal(key.usageLimits?.unavailable?.reason, "unsupported");
      assert.equal(key.usageLimits?.externalUsage?.url, "https://www.kimi.ai/code/console");
      assert.isFalse(yield* fs.exists(path.join(home, "device_id")));
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect.each([401, 403, 404, 500, 400])("handles account endpoint HTTP %i", (status) =>
  Effect.gen(function* () {
    const { home, env } = yield* testHome();
    const slot = yield* resolveSlot({}, undefined, {});
    yield* saveCredential(home, slot, {
      access_token: "token",
      refresh_token: "refresh",
      expires_at: status === 400 || status === 403 ? 0 : 9999999999,
    });
    let tokenCalls = 0;
    const result = yield* checkKimiAccount(env, slot, null).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        mockHttp((r) => {
          if (r.url.endsWith("/token")) {
            tokenCalls++;
            return status === 401
              ? Response.json({ access_token: "second", expires_in: 3600 })
              : Response.json({ error: "invalid_grant" }, { status });
          }
          return new Response(null, { status });
        }),
      ),
    );
    if (status === 404 || status === 500)
      assert.equal(
        result.usageLimits?.unavailable?.reason,
        status === 404 ? "unsupported" : "probeFailed",
      );
    else {
      assert.equal(tokenCalls, 1);
      assert.equal(result.auth.status, "unauthenticated");
      assert.isUndefined(result.usageLimits);
    }
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("shares a rotated credential between simultaneous probes for one CLI home", () =>
  Effect.gen(function* () {
    const { home, env } = yield* testHome();
    const slot = yield* resolveSlot({}, undefined, {});
    yield* saveCredential(home, slot, {
      access_token: "old",
      refresh_token: "once",
      expires_at: 0,
    });
    let refreshes = 0;
    const client = mockHttp((request) => {
      if (request.url.endsWith("/token")) {
        refreshes++;
        return Response.json({ access_token: "new", refresh_token: "rotated", expires_in: 3600 });
      }
      assert.equal(request.headers.authorization, "Bearer new");
      return Response.json(
        request.url.endsWith("/me")
          ? { user_id: "test" }
          : { usages: { limit_5h: { used_ratio: 0.5 } } },
      );
    });
    const probe = checkKimiAccount(env, slot, null).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );
    const accounts = yield* Effect.all([probe, probe], { concurrency: 2 });
    assert.equal(refreshes, 1);
    assert.deepEqual(
      accounts.map((a) => a.usageLimits?.windows[0]?.usedPercent),
      [50, 50],
    );
  }).pipe(Effect.scoped, Effect.provide(platform)),
);
