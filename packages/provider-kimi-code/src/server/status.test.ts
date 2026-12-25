import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { KIMI_CODE_DRIVER_KIND, KimiCodeSettings } from "../settings.ts";
import { makeKimiCodeProvider } from "./status.ts";
import { resolveSlot } from "./config.ts";
import { saveCredential } from "./credentials.ts";
import { fakeSpawner, mockHttp, platform, testHome } from "./testHelpers.ts";

const decodeSettings = Schema.decodeEffect(KimiCodeSettings);
const host = TestProviderHost.layer({
  runBackgroundWork: false,
  settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
}).pipe(Layer.provideMerge(platform), Layer.provideMerge(ProviderLatestVersions.layer));
const harness = Effect.fn("KimiTest.status")(function* (
  enabled: boolean,
  installed = true,
  options?: {
    readonly usageAccess?: Effect.Effect<boolean>;
    readonly meStatus?: () => number;
  },
) {
  const h = yield* testHome();
  const launches: string[] = [];
  let checks = 0;
  const settings = yield* decodeSettings({
    enabled,
    binaryPath: installed ? "kimi" : h.path.join(h.home, "missing-kimi"),
  });
  const make = makeKimiCodeProvider(
    settings,
    h.env,
    (draft) => ({
      ...draft,
      driver: KIMI_CODE_DRIVER_KIND,
      instanceId: ProviderInstanceId.make("kimi-test"),
    }),
    () =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({
          provider: KIMI_CODE_DRIVER_KIND,
          packageName: null,
        }),
      ),
    options?.usageAccess ?? Effect.succeed(true),
  ).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      mockHttp((req) => {
        if (req.url.endsWith("/me")) {
          const status = options?.meStatus?.() ?? 200;
          return status === 200
            ? Response.json({ user_id: "account", user_level_name: "Pro" })
            : new Response(null, { status });
        }
        checks++;
        return Response.json({ usages: { limit_5h: { used_ratio: checks / 10 } } });
      }),
    ),
  );
  const provider = yield* installed
    ? make.pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          fakeSpawner((cmd) => {
            launches.push(cmd.args.join(" "));
            return { code: 0, output: "2.9.0" };
          }),
        ),
      )
    : make;
  return { ...h, provider, launches, checks: () => checks };
});

it.effect("never starts a probe for a disabled instance and reports an unavailable CLI", () =>
  Effect.gen(function* () {
    const off = yield* harness(false);
    assert.equal((yield* off.provider.snapshot.refresh).status, "disabled");
    assert.isEmpty(off.launches);
    const missing = yield* harness(true, false);
    const snapshot = yield* missing.provider.snapshot.refresh;
    assert.isFalse(snapshot.installed);
    assert.equal(snapshot.status, "error");
    assert.isTrue(snapshot.setup?.canAuthenticate);
  }).pipe(Effect.scoped, Effect.provide(host)),
);

it.effect("marks a passive catalog incomplete until ACP discovers the models", () =>
  Effect.gen(function* () {
    const h = yield* harness(true);
    const slot = yield* resolveSlot({}, undefined, {});
    yield* saveCredential(h.home, slot, { access_token: "valid" });
    const passive = yield* h.provider.snapshot.refresh;
    assert.isTrue(passive.modelsIncomplete);
    yield* h.provider.onSessionStarted([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "kimi",
        options: [{ value: "kimi", name: "Kimi" }],
      },
    ]);
    const refreshed = yield* h.provider.snapshot.refresh;
    assert.isNotTrue(refreshed.modelsIncomplete);
    assert.deepEqual(
      refreshed.models.map((model) => model.slug),
      ["kimi"],
    );
  }).pipe(Effect.scoped, Effect.provide(host)),
);

it.effect(
  "passively detects sign-in, updates live model choices and refreshes quota after turns",
  () =>
    Effect.gen(function* () {
      const h = yield* harness(true);
      yield* h.fs.writeFileString(
        h.path.join(h.home, "config.toml"),
        `default_model = "one"
[models.one]
provider = "managed:kimi-code"
model = "wire-one"
display_name = "First"`,
      );
      const first = yield* h.provider.snapshot.refresh;
      assert.equal(first.status, "warning");
      assert.equal(first.version, "2.9.0");
      assert.deepEqual(first.auth, { status: "unauthenticated", canLogout: false });
      assert.deepEqual(first.setup, { canAuthenticate: true, canInstall: false });
      assert.equal(h.checks(), 0);
      const slot = yield* resolveSlot({}, undefined, {});
      yield* saveCredential(h.home, slot, { access_token: "valid", expires_at: 9999999999 });
      yield* h.provider.onChanged;
      const ready = yield* h.provider.snapshot.getSnapshot;
      assert.equal(ready.auth.status, "authenticated");
      assert.equal(ready.status, "ready");
      assert.equal(ready.usageLimits?.windows[0]?.usedPercent, 10);
      assert.equal(ready.models[0]?.slug, "one");
      yield* h.provider.onSessionStarted([
        {
          id: "model",
          category: "model",
          type: "select",
          name: "Model",
          currentValue: "one",
          options: [
            { value: "one", name: "First" },
            { value: "two", name: "Second" },
          ],
        },
      ]);
      yield* h.provider.onConfigOptionsUpdated([
        {
          id: "model",
          category: "model",
          type: "select",
          name: "Model",
          currentValue: "two",
          options: [
            { value: "one", name: "First" },
            { value: "two", name: "Second" },
          ],
        },
        {
          id: "thinking",
          category: "thought_level",
          type: "select",
          name: "Thinking",
          currentValue: "high",
          options: [{ value: "high", name: "High" }],
        },
      ]);
      assert.equal(
        (yield* h.provider.snapshot.getSnapshot).models[1]?.capabilities?.optionDescriptors?.[0]
          ?.id,
        "thinking",
      );
      const beforeTurn = h.launches.length;
      yield* h.provider.onTurnCompleted;
      const updated = yield* h.provider.snapshot.streamChanges.pipe(
        Stream.filter((s) => s.usageLimits?.windows[0]?.usedPercent === 20),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(updated.models[1]?.slug, "two");
      assert.equal(h.launches.length, beforeTurn);
      assert.deepEqual([...new Set(h.launches)], ["--version"]);
      yield* h.provider.onAuthRequired;
      const signedOut = yield* h.provider.snapshot.getSnapshot;
      assert.equal(signedOut.auth.status, "unauthenticated");
      assert.isUndefined(signedOut.usageLimits);
    }).pipe(Effect.scoped, Effect.provide(host)),
);

it.effect(
  "gates quota reads behind usageAccess and preserves plan label across transient /me failures",
  () =>
    Effect.gen(function* () {
      let allowed = false;
      let meStatus = 200;
      const h = yield* harness(true, true, {
        usageAccess: Effect.sync(() => allowed),
        meStatus: () => meStatus,
      });
      const slot = yield* resolveSlot({}, undefined, {});
      yield* saveCredential(h.home, slot, { access_token: "valid", expires_at: 9999999999 });
      const gated = yield* h.provider.snapshot.refresh;
      assert.equal(gated.status, "ready");
      assert.equal(gated.auth.status, "authenticated");
      assert.isTrue(gated.usageLimits?.needsUsageAccess);
      assert.equal(h.checks(), 0);

      allowed = true;
      const loaded = yield* h.provider.snapshot.refresh;
      assert.equal(loaded.auth.label, "Pro");
      assert.equal(loaded.usageLimits?.windows[0]?.usedPercent, 10);
      assert.equal(h.checks(), 1);

      meStatus = 502;
      const resilient = yield* h.provider.snapshot.refresh;
      assert.equal(resilient.auth.label, "Pro");
      assert.equal(resilient.usageLimits?.windows[0]?.usedPercent, 20);
    }).pipe(Effect.scoped, Effect.provide(host)),
);
