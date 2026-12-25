import type { ResolvedProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { buildSelectOptionDescriptor } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { GlmZcodeSettings } from "../settings.ts";
import {
  object,
  sha256Hex,
  staticProviderIdForFamily,
  stringValue,
  type GlmZcodeCredential,
} from "./credentials.ts";

function model(slug: string, levels: readonly string[], isDefault: boolean): ServerProviderModel {
  const defaultLevel = levels.includes("high") ? "high" : levels.at(-1);
  return {
    slug,
    name: slug,
    isDefault,
    isCustom: false,
    capabilities: {
      optionDescriptors: levels.length
        ? [
            buildSelectOptionDescriptor({
              id: "reasoningLevel",
              label: "Reasoning level",
              options: levels.map((value) => ({
                value,
                label: value,
                isDefault: value === defaultLevel,
              })),
            }),
          ]
        : [],
    },
  };
}
const fallbackLevels: Record<string, readonly string[]> = {
  "GLM-5.3": ["low", "high", "max"],
  "GLM-5.3-Flash": ["low", "high", "max"],
  "GLM-5.2": ["disabled", "high", "max"],
  "GLM-5-Turbo": ["disabled", "enabled"],
};
export const fallbackGlmZcodeModels = Object.entries(fallbackLevels).map(([slug, levels], i) =>
  model(slug, levels, i === 0),
);

function catalogModels(catalog: Record<string, unknown>) {
  const config = object(catalog.config);
  const providers = object(config.providerConfigRules).providerRules;
  const rules = object(config.modelConfigRules).modelRules;
  const ids = new Set<string>();
  for (const rule of Array.isArray(providers) ? providers : []) {
    const provider = object(rule);
    if (
      !["account:zai-individual-coding-plan", "account:bigmodel-individual-coding-plan"].includes(
        String(provider.providerId),
      )
    )
      continue;
    const models = object(provider.config).builtinModelIds;
    for (const id of Array.isArray(models) ? models : []) if (stringValue(id)) ids.add(id.trim());
  }
  if (!ids.size) return fallbackGlmZcodeModels;
  return Array.from(ids, (id, i) => {
    let levels = fallbackLevels[id] ?? [];
    for (const row of Array.isArray(rules) ? rules : []) {
      const rule = object(row);
      const spec = object(object(object(rule.config).optionSpecs).reasoningLevel);
      if (typeof rule.modelMatch !== "string" || !Array.isArray(spec.values)) continue;
      try {
        if (new RegExp("^(?:" + rule.modelMatch + ")$", "i").test(id))
          levels = spec.values.filter((v): v is string => typeof v === "string");
      } catch {
        continue;
      }
    }
    return model(id, levels, i === 0);
  });
}

export interface ResolvedGlmZcodeRuntime {
  command: string;
  argsPrefix: readonly string[];
  extraEnv: Readonly<Record<string, string>>;
  runtimePath: string;
  executablePath: string;
  builtinConfigPath: string | undefined;
  builtinRevision: string | undefined;
  basedOnZCodeBuiltinRevision: string | undefined;
  version: string | null;
  sourceKind: "desktop" | "server" | "distribution" | "cli";
  models: readonly ServerProviderModel[];
}
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const parseJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
const readJson = (fs: FileSystem.FileSystem, file: string) =>
  fs.readFileString(file).pipe(
    Effect.map((s) => object(Option.getOrUndefined(parseJson(s)))),
    Effect.orElseSucceed((): Record<string, unknown> => ({})),
  );
export const resolveGlmZcodeRuntime = Effect.fn("GlmZcode.resolveRuntime")(function* (
  config: Pick<GlmZcodeSettings, "binaryPath">,
  env: NodeJS.ProcessEnv,
  instanceEnv?: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const file = (p: string) =>
    fs.stat(p).pipe(
      Effect.map((s) => s.type === "File"),
      Effect.orElseSucceed(() => false),
    );
  const candidates: {
    entry: string;
    runner?: string;
    source: ResolvedGlmZcodeRuntime["sourceKind"];
    plist?: string;
    version?: string;
    manifest?: string;
    builtin?: string;
  }[] = [];
  const desktop = (root: string, mac = false) => {
    const resources = mac ? path.join(root, "Contents", "Resources") : path.join(root, "resources");
    candidates.push({
      entry: path.join(resources, "glm", "zcode.cjs"),
      source: "desktop",
      runner: mac
        ? path.join(root, "Contents", "MacOS", "ZCode")
        : path.join(root, platform === "win32" ? "ZCode.exe" : "zcode"),
      ...(mac ? { plist: path.join(root, "Contents", "Info.plist") } : {}),
      builtin: path.join(resources, "config", "provider", "zcode-builtin.json"),
    });
  };
  const pathEntries = (env.PATH ?? env.Path ?? "")
    .split(platform === "win32" ? ";" : ":")
    .filter(Boolean);
  const cli = (name: string) => candidates.push({ entry: name, source: "cli" });
  const explicit = config.binaryPath.trim();
  if (explicit) {
    const expanded = explicit.replace(/^~(?=[/\\]|$)/, home);
    if (!/[/\\]/.test(expanded) && !expanded.endsWith(".app")) {
      for (const dir of pathEntries) cli(path.join(dir, expanded));
    } else {
      const absolute = path.resolve(expanded);
      const p = yield* fs.realPath(absolute).pipe(Effect.orElseSucceed(() => absolute));
      const bundle = p.match(/^(.*\.app)(?:[/\\]|$)/i)?.[1];
      if (bundle && (/\.app$/i.test(p) || /[/\\](?:MacOS[/\\]ZCode|glm[/\\]zcode\.cjs)$/i.test(p)))
        desktop(bundle, true);
      else {
        if (/^zcode(?:\.exe)?$/i.test(path.basename(p))) desktop(path.dirname(p));
        if (
          path.basename(p) === "zcode.cjs" &&
          path.basename(path.dirname(p)) === "glm" &&
          path.basename(path.dirname(path.dirname(p))).toLowerCase() === "resources"
        )
          desktop(path.dirname(path.dirname(path.dirname(p))));
        cli(p);
      }
    }
  } else {
    if (platform === "darwin") {
      desktop("/Applications/ZCode.app", true);
      desktop(path.join(home, "Applications", "ZCode.app"), true);
    }
    if (platform === "win32") {
      if (env.LOCALAPPDATA) desktop(path.join(env.LOCALAPPDATA, "Programs", "ZCode"));
      if (env.ProgramFiles) desktop(path.join(env.ProgramFiles, "ZCode"));
    } else if (platform === "linux") {
      desktop("/opt/ZCode");
      candidates.push({
        entry: "/usr/lib/zcode/glm/zcode.cjs",
        source: "desktop",
        builtin: "/usr/lib/zcode/config/provider/zcode-builtin.json",
      });
    }
    if (platform !== "win32") {
      const server = path.join(home, ".zcode", "server");
      const current = yield* readJson(fs, path.join(server, "current.json"));
      const release =
        stringValue(current.releaseDir) ??
        (stringValue(current.releaseId)
          ? path.join("releases", String(current.releaseId))
          : undefined);
      if (release) {
        const dir = path.resolve(server, release);
        candidates.push({
          entry: path.join(dir, "runtime", "zcode.cjs"),
          runner: path.join(dir, "runtime", "node"),
          source: "server",
          manifest: path.join(dir, "manifest.json"),
          ...(stringValue(current.appVersion) ? { version: String(current.appVersion) } : {}),
          ...(stringValue(current.version) ? { version: String(current.version) } : {}),
        });
      }
      const dir = path.join(home, ".zcode", "runtime", "current");
      candidates.push(
        { entry: path.join(dir, "agent", "zcode.cjs"), source: "distribution" },
        { entry: path.join(dir, "bin", "zcode.mjs"), source: "cli" },
      );
    }
    for (const dir of pathEntries) cli(path.join(dir, "zcode"));
  }
  const resolveNodeExecutable = Effect.fnUntraced(function* () {
    const names = platform === "win32" ? ["node.exe", "node.cmd", "node"] : ["node"];
    for (const dir of pathEntries) {
      for (const name of names) {
        const candidatePath = path.join(dir, name);
        if (yield* file(candidatePath)) return candidatePath;
      }
    }
    if (
      /^node(?:\.exe)?$/i.test(path.basename(process.execPath)) &&
      (yield* file(process.execPath))
    ) {
      return process.execPath;
    }
    if (yield* file("node")) return "node";
    return undefined;
  });
  for (const candidate of candidates) {
    if (!(yield* file(candidate.entry))) continue;
    const entry = yield* fs
      .realPath(candidate.entry)
      .pipe(Effect.orElseSucceed(() => candidate.entry));
    const script = /\.[cm]?js$/i.test(entry);
    let command: string | undefined;
    let electron = false;
    if (candidate.runner && (yield* file(candidate.runner))) {
      command = candidate.runner;
      electron = candidate.source === "desktop";
    } else if (script) {
      command = yield* resolveNodeExecutable();
      if (!command) continue;
    }
    if (!script) {
      const head = yield* Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fs.open(entry);
          const data = yield* f.readAlloc(2048);
          return Option.isSome(data) ? new TextDecoder().decode(data.value) : "";
        }),
      ).pipe(Effect.orElseSucceed(() => ""));
      if (!/^#![^\r\n]*(?:\bnode\b|\b(?:ba|z)?sh\b)/.test(head)) continue;
      if (!/^#![^\r\n]*\bnode\b/.test(head) && !/\bzcode\.[cm]?js\b/i.test(head)) continue;
      command = entry;
    }
    if (!command) continue;
    const dir = path.dirname(entry);
    let version = candidate.version ?? null;
    if (!version && candidate.manifest) {
      const manifest = yield* readJson(fs, candidate.manifest);
      version = stringValue(manifest.appVersion) ?? null;
    }
    const configs = [
      (instanceEnv ?? env).ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim(),
      candidate.builtin,
      path.join(dir, "provider", "zcode-builtin.json"),
      path.resolve(dir, "..", "config", "provider", "zcode-builtin.json"),
      path.resolve(dir, "..", "provider", "zcode-builtin.json"),
      path.resolve(dir, "../../../../..", "config", "provider", "zcode-builtin.json"),
    ];
    if (
      candidate.source === "server" &&
      version &&
      /^[a-zA-Z0-9._-]+$/.test(version) &&
      version !== ".."
    ) {
      const arch = yield* HostProcess.Architecture;
      const target =
        platform + "-" + (arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch);
      const endpoint = "endpoint-" + (yield* sha256Hex("https://zcode.z.ai")).slice(0, 32);
      configs.push(
        path.join(
          home,
          ".zcode",
          "v2",
          "runtime",
          "provider",
          target,
          version,
          endpoint,
          "zcode-builtin.json",
        ),
      );
    }
    if (candidate.source === "server" || candidate.source === "cli") {
      configs.push(
        path.join(home, ".zcode", "v2", "runtime", "provider", "bundled", "zcode-builtin.json"),
      );
    }
    let builtinConfigPath: string | undefined;
    for (const p of configs)
      if (p && (yield* file(p))) {
        builtinConfigPath = path.resolve(p);
        break;
      }
    const catalog = builtinConfigPath ? yield* readJson(fs, builtinConfigPath) : {};
    const rev = catalog.revision;
    const revision =
      builtinConfigPath && ((typeof rev === "number" && Number.isFinite(rev)) || stringValue(rev))
        ? "zcode-builtin:" + rev + ":" + (yield* sha256Hex(builtinConfigPath))
        : undefined;
    if (candidate.plist) {
      const plist = yield* fs.readFileString(candidate.plist).pipe(Effect.orElseSucceed(() => ""));
      version =
        plist
          .match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1]
          ?.trim() ?? null;
    }
    return {
      command,
      argsPrefix: script ? [entry] : [],
      extraEnv: electron ? { ELECTRON_RUN_AS_NODE: "1" } : {},
      runtimePath: entry,
      executablePath: command,
      builtinConfigPath,
      builtinRevision: revision,
      basedOnZCodeBuiltinRevision: revision,
      version,
      sourceKind: candidate.source,
      models: catalogModels(catalog),
    } satisfies ResolvedGlmZcodeRuntime;
  }
  return undefined;
});

export const buildGlmZcodeProcessEnv = Effect.fn("GlmZcode.buildProcessEnv")(function* (input: {
  runtime: ResolvedGlmZcodeRuntime;
  dataDir: string;
  personalConfigPath: string;
  environment: ResolvedProviderInstanceEnvironment;
}) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const ambient = yield* HostProcess.Environment;
  const protectedNames = new Set([
    "ZAI_API_KEY",
    "BIGMODEL_API_KEY",
    "ELECTRON_RUN_AS_NODE",
    "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
    "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE",
  ]);
  const base = Object.fromEntries(
    Object.entries(ambient).filter(
      ([k]) => !protectedNames.has(platform === "win32" ? k.toUpperCase() : k),
    ),
  );
  const env = yield* mergeProviderInstanceEnvironment(input.environment, base);
  // ZCode binds `<tmpdir>/znrc-<uuid>.sock` (~46 chars); macOS sun_path max is 103 bytes, so trim >56 chars.
  const trimmedTmpDir = env.TMPDIR?.replace(/\/+$/, "");
  let shortTmpDir: string | undefined;
  if (platform === "darwin" && (trimmedTmpDir?.length ?? 0) > 56) {
    shortTmpDir = "/tmp/sb-zc-" + (yield* sha256Hex(input.dataDir)).slice(0, 12);
    yield* fs.makeDirectory(shortTmpDir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
    yield* fs.chmod(shortTmpDir, 0o700).pipe(Effect.ignore);
  }
  const child: NodeJS.ProcessEnv = {
    ...env,
    ...input.runtime.extraEnv,
    ZCODE_DATA_BASE_DIR: input.dataDir,
    ZCODE_STORAGE_DIR: path.join(input.dataDir, "storage"),
    ZCODE_SESSION_DB_PATH: path.join(input.dataDir, "storage", "sessions.sqlite"),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: input.personalConfigPath,
    ...(input.runtime.builtinConfigPath
      ? { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: input.runtime.builtinConfigPath }
      : {}),
    ...(shortTmpDir ? { TMPDIR: shortTmpDir } : {}),
  };
  return child;
});

export const writePersonalProviderConfig = Effect.fn("GlmZcode.writePersonalConfig")(function* (
  filePath: string,
  credential: GlmZcodeCredential | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.dirname(filePath);
  const key = credential?.mode === "api-key" ? credential : undefined;
  const providerId = key && staticProviderIdForFamily(key.family);
  const content = {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: key
          ? [
              {
                providerId,
                templateId: key.family + "-api",
                enabled: true,
                config: {
                  group: "standard-personal",
                  access: { type: "zhipu-coding-plan-api-key", apiKey: key.apiKey },
                },
              },
            ]
          : [],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      ...(providerId
        ? {
            defaultModelSelection: {
              providerId,
              modelId: "GLM-5.3",
              options: { reasoningLevel: "high" },
            },
          }
        : {}),
    },
  };
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
  const tmp = yield* fs.makeTempFileScoped({ directory: dir, prefix: ".provider-" });
  yield* fs.chmod(tmp, 0o600);
  yield* fs.writeFileString(tmp, yield* encodeJson(content));
  yield* fs.rename(tmp, filePath);
}, Effect.scoped);

export const probeExternalZcodeLoginHint = Effect.fn("GlmZcode.externalLoginHint")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const keys = yield* readJson(
    fs,
    path.join(yield* HostProcess.HomeDirectory, ".zcode", "v2", "credentials.json"),
  );
  return (
    Object.hasOwn(keys, "zcodejwttoken") &&
    (Object.hasOwn(keys, "oauth:zai:access_token") ||
      Object.hasOwn(keys, "oauth:bigmodel:access_token"))
  );
});
