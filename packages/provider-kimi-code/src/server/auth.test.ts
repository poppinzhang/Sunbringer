import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { makeKimiCodeAuth } from "./auth.ts";
import { regionProfiles, resolveSlot, type KimiRegion } from "./config.ts";
import { readCredential, saveCredential } from "./credentials.ts";
import { fakeSpawner, mockHttp, platform, testHome } from "./testHelpers.ts";

const harness = Effect.fn("KimiTest.auth")(function* (
  region: KimiRegion,
  replies: string[],
  provisionCode = 0,
  expiresIn = 90,
) {
  const { fs, home, path, env } = yield* testHome();
  yield* fs.writeFileString(path.join(home, "region"), region);
  const commands: string[][] = [];
  const clock = yield* Clock.Clock;
  const polls: number[] = [];
  let changed = 0;
  const controller = yield* makeKimiCodeAuth({
    instanceId: ProviderInstanceId.make("kimi-test"),
    binaryPath: "kimi",
    cwd: home,
    env,
    version: Effect.succeed(null),
    onChanged: Effect.sync(() => {
      changed++;
    }),
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      fakeSpawner((cmd) => {
        const args = cmd.args.map(String);
        commands.push(args);
        assert.equal(cmd.options.env?.KIMI_CODE_HOME, home);
        if (args[0] === "login") {
          assert.equal(cmd.options.stdin, "ignore");
          assert.isFalse(cmd.options.extendEnv);
        }
        return { code: provisionCode };
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      mockHttp((req) => {
        assert.equal(req.method, "POST");
        assert.equal(new URL(req.url).origin, regionProfiles[region].oauthHost);
        assert.include(req.headers["content-type"], "application/x-www-form-urlencoded");
        const fields = new URLSearchParams(
          req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "",
        );
        assert.equal(fields.get("client_id"), "17e5f671-d194-4dfb-9706-5516cb48c098");
        if (req.url.endsWith("device_authorization"))
          return Response.json({
            device_code: "device",
            user_code: "TEST-CODE",
            verification_uri: "https://test.invalid/verify",
            ...(region === "global"
              ? { verification_uri_complete: "https://test.invalid/complete" }
              : {}),
            expires_in: expiresIn,
            interval: 1,
          });
        assert.equal(fields.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
        assert.equal(fields.get("device_code"), "device");
        polls.push(clock.currentTimeMillisUnsafe());
        const reply = replies.shift();
        if (reply === "503") return new Response(null, { status: 503 });
        return reply === "ok"
          ? Response.json({
              access_token: "test-access",
              refresh_token: "test-refresh",
              expires_in: 3600,
              scope: "code",
              token_type: "Bearer",
            })
          : Response.json({ error: reply }, { status: 400 });
      }),
    ),
  );
  const phase = (name: ProviderAuthState["phase"]) =>
    controller.subscribe("owner").pipe(
      Stream.filter((s) => s.phase === name),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  return {
    controller,
    phase,
    polls,
    commands,
    changed: () => changed,
    fs,
    home,
    path,
    slot: yield* resolveSlot({}, region, {}),
  };
});

it.effect.each(["mainland-cn", "global"] as const)(
  "completes the %s device flow, honoring pending, transient 5xx and slow_down",
  (region) =>
    Effect.gen(function* () {
      const h = yield* harness(region, ["authorization_pending", "503", "slow_down", "ok"]);
      assert.equal(h.controller.credentialBinding?.key, "kimiCode:home:" + h.home);
      // Omitting the method exercises default selection from the region file.
      yield* h.controller.start("owner");
      const waiting = yield* h.phase("waiting");
      assert.deepEqual(waiting.interaction, {
        type: "deviceCode",
        id: "deviceCode",
        url: region === "global" ? "https://test.invalid/complete" : "https://test.invalid/verify",
        userCode: "TEST-CODE",
      });
      yield* TestClock.adjust("9 seconds");
      yield* h.phase("succeeded");
      assert.deepEqual(
        h.polls.map((t) => t - h.polls[0]!),
        [0, 1000, 2000, 8000],
      );
      assert.deepEqual(h.commands, [["login", "--region", region]]);
      assert.equal(h.changed(), 1);
      assert.equal((yield* readCredential(h.home, h.slot))?.access_token, "test-access");
      if ((yield* HostProcess.Platform) !== "win32")
        assert.equal((yield* h.fs.stat(h.path.join(h.home, "device_id"))).mode & 0o777, 0o600);
    }).pipe(Effect.scoped, Effect.provide(platform)),
);
it.effect.each([
  { reply: "access_denied", message: "denied" },
  { reply: "expired_token", message: "expired" },
  { reply: "deadline", message: "expired" },
  { reply: "bad", message: "complete" },
] as const)("stops device polling on $reply", ({ reply, message }) =>
  Effect.gen(function* () {
    const h = yield* harness("global", [reply], 0, reply === "deadline" ? 1 : 90);
    yield* h.controller.start("owner");
    yield* h.phase("waiting");
    yield* TestClock.adjust("2 seconds");
    assert.include((yield* h.phase("failed")).message, message);
    assert.isEmpty(h.commands);
    assert.isUndefined(yield* readCredential(h.home, h.slot));
  }).pipe(Effect.scoped, Effect.provide(platform)),
);
it.effect("cancellation interrupts pending device polling without provisioning", () =>
  Effect.gen(function* () {
    const h = yield* harness("global", ["ok"]);
    yield* h.controller.start("owner");
    const waiting = yield* h.phase("waiting");
    yield* h.controller.cancel("owner", waiting.flowId!);
    yield* TestClock.adjust("30 seconds");
    assert.isEmpty(h.polls);
    assert.isEmpty(h.commands);
    assert.isUndefined(yield* readCredential(h.home, h.slot));
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect(
  "rolls back credentials when provisioning fails and removes all managed slots on logout",
  () =>
    Effect.gen(function* () {
      const h = yield* harness("global", ["ok"], 2);
      yield* h.controller.start("owner");
      yield* h.phase("waiting");
      yield* TestClock.adjust("1 second");
      const state = yield* h.phase("failed");
      assert.include(state.message, "provision");
      assert.notInclude(state.message, "test-access");
      assert.isUndefined(yield* readCredential(h.home, h.slot));
      const mainland = yield* resolveSlot({}, undefined, {});
      yield* saveCredential(h.home, h.slot, { access_token: "global-token" });
      yield* saveCredential(h.home, mainland, { access_token: "stale-mainland-token" });
      yield* h.controller.logout(Effect.void);
      assert.isUndefined(yield* readCredential(h.home, h.slot));
      assert.isUndefined(yield* readCredential(h.home, mainland));
      yield* h.controller.logout(Effect.void);
      assert.equal(h.commands.filter(([op]) => op === "acp").length, 2);
      assert.equal(h.changed(), 2);
    }).pipe(Effect.scoped, Effect.provide(platform)),
);
