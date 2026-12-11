import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import {
  configuredModels,
  API_KEY_MODEL,
  kimiRuntimeConfig,
  kimiEnvironment,
  parseKimiConfig,
  readKimiConfig,
  resolveSlot,
} from "./config.ts";
import { platform, testHome } from "./testHelpers.ts";

it.effect("matches Kimi's regional and custom endpoint credential filenames", () =>
  Effect.gen(function* () {
    const mainland = yield* resolveSlot({}, undefined, {});
    assert.equal(mainland.oauthKey, "oauth/kimi-code");
    const global = yield* resolveSlot({}, "global\n", {});
    assert.equal(global.storageName, "kimi-code-env-0e4f99c69cc27850");
    const custom = yield* resolveSlot({}, undefined, {
      KIMI_CODE_BASE_URL: "https://example.test/api/",
      KIMI_OAUTH_HOST: "https://auth.example.test/",
    });
    assert.equal(custom.storageName, "kimi-code-env-3e6ecb15a9497d6d");
    const switched = yield* resolveSlot(
      {
        providers: {
          "managed:kimi-code": {
            base_url: global.baseUrl,
            oauth: { key: global.oauthKey, oauth_host: global.oauthHost },
          },
        },
      },
      "global",
      {},
      "mainland-cn",
    );
    assert.deepEqual(switched, mainland);
  }).pipe(Effect.provide(platform)),
);

it.effect(
  "reads the configured default alias, model-specific efforts and persisted endpoint pair",
  () =>
    Effect.gen(function* () {
      const { home, fs, path, env } = yield* testHome();
      yield* fs.writeFileString(
        path.join(home, "config.toml"),
        `default_model = "team/main"
[providers."managed:kimi-code"]
type = "kimi"
base_url = "https://api.kimi.ai/coding/v1"
[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/kimi-code"
oauth_host = "https://auth.kimi.ai"
[models."team/main"]
provider = "managed:kimi-code"
model = "wire-name"
display_name = "Team"
max_context_size = 8192
capabilities = ["thinking", "always_thinking", "image_in"]
support_efforts = ["low", "high"]
default_effort = "low"`,
      );
      const { config, slot } = yield* readKimiConfig(env);
      assert.equal(slot.region, "global");
      assert.equal(slot.storageName, "kimi-code-env-0e4f99c69cc27850");
      const [model] = configuredModels(config);
      assert.equal(model?.slug, "team/main");
      assert.isTrue(model?.isDefault);
      assert.equal(model?.name, "Team");
      assert.deepInclude(model?.capabilities?.optionDescriptors?.[0], {
        id: "thinking",
        role: "reasoning",
        currentValue: "low",
        options: [
          { id: "low", label: "low", isDefault: true },
          { id: "high", label: "high" },
        ],
      });
      assert.throws(() => parseKimiConfig("broken = ["));
      const salvaged = parseKimiConfig(`default_model = "good"
[models.good]
provider = "managed:kimi-code"
model = "wire-good"
[models.bad]
max_context_size = "not-a-number"`);
      assert.deepEqual(Object.keys(salvaged.models ?? {}), ["good"]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect(
  "isolates ambient credentials and endpoint overrides while retaining explicit instance values",
  () =>
    Effect.gen(function* () {
      const { home, path } = yield* testHome();
      const env = yield* kimiEnvironment({ homePath: "~/work" }, [
        { name: "KIMI_API_KEY", value: "instance", sensitive: true },
      ]).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {
          PATH: "/bin",
          KIMI_CODE_HOME: "/ambient",
          KIMI_API_KEY: "ambient",
          KIMI_OAUTH_HOST: "ambient",
          KIMI_CODE_OAUTH_HOST: "ambient",
          KIMI_CODE_BASE_URL: "ambient",
        }),
      );
      assert.equal(env.KIMI_API_KEY, "instance");
      assert.equal(env.KIMI_CODE_HOME, path.join(home, "work"));
      assert.isUndefined(env.KIMI_CODE_OAUTH_HOST);
      assert.isUndefined(env.KIMI_OAUTH_HOST);
      assert.isUndefined(env.KIMI_CODE_BASE_URL);
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect(
  "keeps a key instance on models bound to its key when its home also has a subscription",
  () =>
    Effect.gen(function* () {
      const config = parseKimiConfig(`default_model = "subscription"
[providers."managed:kimi-code".oauth]
key = "oauth/kimi-code"
[providers.key]
api_key_env = "KIMI_API_KEY"
[models.subscription]
provider = "managed:kimi-code"
model = "wire-model"
[models.key]
provider = "key"
model = "wire-model"`);
      const slot = yield* resolveSlot(config, undefined, {});
      const env = { KIMI_CODE_HOME: "/test", KIMI_API_KEY: "explicit" };
      const runtime = kimiRuntimeConfig(env, config, slot);
      assert.equal(runtime.env.KIMI_MODEL_API_KEY, "explicit");
      assert.equal(runtime.env.KIMI_MODEL_NAME, "wire-model");
      assert.deepEqual([...(runtime.allowedModels ?? [])], ["key", API_KEY_MODEL]);
      const configured = kimiRuntimeConfig(env, { ...config, default_model: "key" }, slot);
      assert.equal(configured.defaultModel, "key");
      assert.deepEqual(configured.env, env);
    }).pipe(Effect.provide(platform)),
);
