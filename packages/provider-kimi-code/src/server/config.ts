import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { buildSelectOptionDescriptor } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import { parse } from "smol-toml";
import type { KimiCodeSettings } from "../settings.ts";

export const regionProfiles = {
  "mainland-cn": {
    oauthHost: "https://auth.kimi.com",
    baseUrl: "https://api.kimi.com/coding/v1",
    consoleUrl: "https://www.kimi.com/code/console",
  },
  global: {
    oauthHost: "https://auth.kimi.ai",
    baseUrl: "https://api.kimi.ai/coding/v1",
    consoleUrl: "https://www.kimi.ai/code/console",
  },
} as const;
export type KimiRegion = keyof typeof regionProfiles;
const protectedNames = new Set([
  "KIMI_API_KEY",
  "KIMI_CODE_OAUTH_HOST",
  "KIMI_OAUTH_HOST",
  "KIMI_CODE_BASE_URL",
  "KIMI_CODE_CUSTOM_HEADERS",
  "KIMI_BASE_URL",
]);
export const kimiEnvironment = Effect.fn("KimiCode.environment")(function* (
  settings: Pick<KimiCodeSettings, "homePath">,
  variables: ProviderInstanceEnvironment | undefined,
) {
  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  const path = yield* Path.Path;
  const ambient = yield* HostProcess.Environment;
  const base = Object.fromEntries(
    Object.entries(ambient).filter(([name]) => {
      const key = windows ? name.toUpperCase() : name;
      return !protectedNames.has(key) && !key.startsWith("KIMI_MODEL_");
    }),
  );
  const env = yield* mergeProviderInstanceEnvironment(variables, base);
  const homeDir = path.resolve(
    expandHomePath(
      settings.homePath.trim() || env.KIMI_CODE_HOME?.trim() || path.join(home, ".kimi-code"),
      home,
    ),
  );
  // A native install can exist before a desktop process has inherited the installer's PATH.
  const key =
    Object.keys(env).find((name) => (windows ? name.toUpperCase() === "PATH" : name === "PATH")) ??
    "PATH";
  const bin = path.join(home, ".kimi-code", "bin");
  const delimiter = windows ? ";" : ":";
  const entries = env[key]?.split(delimiter) ?? [];
  return {
    ...env,
    [key]: entries.includes(bin) ? env[key] : [...entries, bin].join(delimiter),
    KIMI_CODE_HOME: homeDir,
  };
});
export type KimiEnvironment = NodeJS.ProcessEnv & { KIMI_CODE_HOME: string };

const ProviderEntry = Schema.Struct({
  base_url: Schema.optionalKey(Schema.String),
  api_key_env: Schema.optionalKey(Schema.String),
  api_key: Schema.optionalKey(Schema.String),
  oauth: Schema.optionalKey(
    Schema.Struct({
      key: Schema.optionalKey(Schema.String),
      oauth_host: Schema.optionalKey(Schema.String),
    }),
  ),
});
const Model = Schema.Struct({
  provider: Schema.optionalKey(Schema.String),
  provider_id: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  api_key: Schema.optionalKey(Schema.String),
  oauth: Schema.optionalKey(Schema.Unknown),
  display_name: Schema.optionalKey(Schema.String),
  max_context_size: Schema.optionalKey(Schema.Number),
  capabilities: Schema.optionalKey(Schema.Array(Schema.String)),
  support_efforts: Schema.optionalKey(Schema.Array(Schema.String)),
  default_effort: Schema.optionalKey(Schema.String),
});
const Config = Schema.Struct({
  default_model: Schema.optionalKey(Schema.String),
  providers: Schema.optionalKey(Schema.Record(Schema.String, ProviderEntry)),
  models: Schema.optionalKey(Schema.Record(Schema.String, Model)),
});
export type KimiConfig = typeof Config.Type;
const decodeProviderEntry = Schema.decodeUnknownOption(ProviderEntry);
const decodeModelEntry = Schema.decodeUnknownOption(Model);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const parseKimiConfig = (contents: string): KimiConfig => {
  const raw: unknown = parse(contents);
  if (!isRecord(raw)) return {};
  const providers: Record<string, typeof ProviderEntry.Type> = {};
  if (isRecord(raw.providers)) {
    for (const [key, value] of Object.entries(raw.providers)) {
      const decoded = decodeProviderEntry(value);
      if (decoded._tag === "Some") providers[key] = decoded.value;
    }
  }
  const models: Record<string, typeof Model.Type> = {};
  if (isRecord(raw.models)) {
    for (const [key, value] of Object.entries(raw.models)) {
      const decoded = decodeModelEntry(value);
      if (decoded._tag === "Some") models[key] = decoded.value;
    }
  }
  return {
    ...(typeof raw.default_model === "string" ? { default_model: raw.default_model } : {}),
    ...(Object.keys(providers).length > 0 ? { providers } : {}),
    ...(Object.keys(models).length > 0 ? { models } : {}),
  };
};
const normalize = (endpoint: string) => endpoint.trim().replace(/\/+$/u, "");
const encodeEndpoints = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ oauthHost: Schema.String, baseUrl: Schema.String })),
);
export const resolveSlot = Effect.fn("KimiCode.resolveSlot")(function* (
  config: KimiConfig,
  marker: string | undefined,
  env: NodeJS.ProcessEnv,
  method?: KimiRegion,
) {
  const managed = config.providers?.["managed:kimi-code"];
  const envHost = env.KIMI_CODE_OAUTH_HOST || env.KIMI_OAUTH_HOST;
  const mainland = regionProfiles["mainland-cn"];
  const inferredHost = normalize(envHost || managed?.oauth?.oauth_host || "");
  const persistedRegion =
    inferredHost === regionProfiles.global.oauthHost ||
    (inferredHost !== mainland.oauthHost &&
      managed?.oauth?.key !== "oauth/kimi-code" &&
      marker?.trim() === "global")
      ? "global"
      : "mainland-cn";
  const region = method ?? persistedRegion;
  const profile = regionProfiles[region];
  const overrides = Boolean(envHost || env.KIMI_CODE_BASE_URL);
  const useConfig = !method || overrides;
  const defaultOAuthHost =
    overrides || (useConfig && managed?.oauth) ? mainland.oauthHost : profile.oauthHost;
  const oauthHost = normalize(
    envHost || (!overrides && useConfig && managed?.oauth?.oauth_host) || defaultOAuthHost,
  );
  const baseUrl = normalize(
    env.KIMI_CODE_BASE_URL ||
      (useConfig && managed?.base_url) ||
      (overrides ? mainland.baseUrl : profile.baseUrl),
  );
  // The CLI disregards stale persisted keys when the configured endpoints change.
  const storageName =
    oauthHost === mainland.oauthHost && baseUrl === mainland.baseUrl
      ? "kimi-code"
      : "kimi-code-env-" +
        (yield* (yield* Digest.Digest).digestHex(
          Digest.sha256,
          new TextEncoder().encode(encodeEndpoints({ oauthHost, baseUrl })),
        )).slice(0, 16);
  return {
    region,
    oauthHost,
    baseUrl,
    consoleUrl: profile.consoleUrl,
    storageName,
    oauthKey: "oauth/" + storageName,
  };
});
export type KimiSlot = Effect.Success<ReturnType<typeof resolveSlot>>;

class KimiConfigError extends Schema.TaggedError<
  KimiConfigError,
  { readonly brand: unique symbol }
>()("KimiConfigError", { cause: Schema.Defect() }) {}

export const readKimiConfig = Effect.fn("KimiCode.readConfig")(function* (env: KimiEnvironment) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (name: string) =>
    fs.readFileString(path.join(env.KIMI_CODE_HOME, name)).pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
  const [contents, marker] = yield* Effect.all([read("config.toml"), read("region")], {
    concurrency: 2,
  });
  const config = yield* Effect.try({
    try: () => parseKimiConfig(contents),
    catch: (cause) => new KimiConfigError({ cause }),
  });
  return { config, slot: yield* resolveSlot(config, marker, env) };
});

export function configuredModels(config: KimiConfig): ServerProviderModel[] {
  return Object.entries(config.models ?? {}).map(([slug, model]) => {
    const always = model.capabilities?.includes("always_thinking");
    const choices = [
      ...new Set([...(always ? [] : ["off"]), ...(model.support_efforts ?? ["on"])]),
    ];
    const thinking =
      always || model.capabilities?.includes("thinking")
        ? [
            {
              ...buildSelectOptionDescriptor({
                id: "thinking",
                label: "Thinking",
                options: choices.map((value) => ({
                  value,
                  label: value,
                  isDefault: value === model.default_effort,
                })),
              }),
              role: "reasoning" as const,
            },
          ]
        : [];
    return {
      slug,
      name: model.display_name?.trim() || slug,
      isDefault: slug === config.default_model,
      isCustom: false,
      capabilities: { optionDescriptors: thinking },
    };
  });
}

export const API_KEY_MODEL = "__kimi_env_model__";
export function kimiRuntimeConfig(env: KimiEnvironment, config: KimiConfig, slot: KimiSlot) {
  if (!env.KIMI_API_KEY?.trim())
    return { env, defaultModel: config.default_model, allowedModels: undefined };
  const allowedModels = new Set(
    Object.entries(config.models ?? {})
      .filter(([, model]) => {
        const provider = config.providers?.[model.provider_id ?? model.provider ?? ""];
        return (
          !model.api_key &&
          !model.oauth &&
          provider?.api_key_env === "KIMI_API_KEY" &&
          !provider.api_key &&
          !provider.oauth
        );
      })
      .map(([alias]) => alias),
  );
  const model = config.models?.[config.default_model ?? ""];
  if (config.default_model && allowedModels.has(config.default_model) && !env.KIMI_MODEL_NAME)
    return { env, defaultModel: config.default_model, allowedModels };
  // ACP on a fresh home needs a model bound to the key. Kimi's environment model is ephemeral.
  const managed = model?.provider === "managed:kimi-code" ? model : undefined;
  allowedModels.add(API_KEY_MODEL);
  return {
    defaultModel: API_KEY_MODEL,
    allowedModels,
    env: {
      ...env,
      KIMI_MODEL_NAME: env.KIMI_MODEL_NAME || managed?.model || "kimi-for-coding",
      KIMI_MODEL_API_KEY: env.KIMI_API_KEY,
      KIMI_MODEL_PROVIDER_TYPE: env.KIMI_MODEL_PROVIDER_TYPE || "kimi",
      KIMI_MODEL_BASE_URL:
        env.KIMI_MODEL_BASE_URL || env.KIMI_CODE_BASE_URL || regionProfiles[slot.region].baseUrl,
      ...(managed?.max_context_size
        ? { KIMI_MODEL_MAX_CONTEXT_SIZE: String(managed.max_context_size) }
        : {}),
    },
  };
}
