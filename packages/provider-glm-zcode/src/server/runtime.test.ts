import { assert, it } from "@effect/vitest";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { sha256Hex } from "./credentials.ts";
import {
  buildGlmZcodeProcessEnv,
  fallbackGlmZcodeModels,
  probeExternalZcodeLoginHint,
  resolveGlmZcodeRuntime,
  writePersonalProviderConfig,
} from "./runtime.ts";
const platform = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const virtual = Effect.fnUntraced(function* (files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const empty = FileSystem.makeNoop({});
  const fixture = yield* fs.makeTempFileScoped();
  const info = yield* fs.stat(fixture);
  return FileSystem.makeNoop({
    stat: (p) => (Object.hasOwn(files, p) ? Effect.succeed(info) : empty.stat(p)),
    realPath: (p) => Effect.succeed(p),
    readFileString: (p) =>
      Object.hasOwn(files, p) ? Effect.succeed(files[p]!) : empty.readFileString(p),
  });
});
const catalog = JSON.stringify({
  revision: 44,
  config: {
    providerConfigRules: {
      providerRules: [
        { providerId: "other", config: { builtinModelIds: ["unavailable"] } },
        {
          providerId: "account:zai-individual-coding-plan",
          config: { builtinModelIds: ["GLM-5.3", "GLM-new"] },
        },
      ],
    },
    modelConfigRules: {
      modelRules: [
        {
          modelMatch: "GLM-new",
          config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } },
        },
      ],
    },
  },
});
it.effect.each([
  "/Applications/ZCode.app",
  "/Applications/ZCode.app/Contents/MacOS/ZCode",
  "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
  "",
] as const)("resolves macOS bundle layout from %s", (binaryPath) =>
  Effect.gen(function* () {
    const root = "/Applications/ZCode.app/Contents";
    const entry = root + "/Resources/glm/zcode.cjs";
    const config = root + "/Resources/config/provider/zcode-builtin.json";
    const fs = yield* virtual({
      [entry]: "",
      [config]: catalog,
      [root + "/MacOS/ZCode"]: "",
      [root + "/Info.plist"]:
        "<plist><key>CFBundleShortVersionString</key>\n<string>4.0.0</string></plist>",
    });
    const r = yield* resolveGlmZcodeRuntime({ binaryPath }, {}).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    );
    assert.isDefined(r);
    assert.deepEqual(r!.argsPrefix, [entry]);
    assert.equal(r!.command, root + "/MacOS/ZCode");
    assert.equal(r!.extraEnv.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(r!.version, "4.0.0");
    assert.equal(r!.builtinRevision, "zcode-builtin:44:" + (yield* sha256Hex(config)));
    assert.deepEqual(
      r!.models.map((m) => m.slug),
      ["GLM-5.3", "GLM-new"],
    );
    assert.deepEqual(r!.models[1]?.capabilities?.optionDescriptors?.[0], {
      id: "reasoningLevel",
      label: "Reasoning level",
      type: "select",
      currentValue: "high",
      options: [
        { id: "low", label: "low" },
        { id: "high", label: "high", isDefault: true },
      ],
    });
  }).pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.scoped,
    Effect.provide(platform),
  ),
);
it.effect.each(["opt", "aur", "server", "distribution", "windows"] as const)(
  "finds the %s installation without executing a command",
  (layout) =>
    Effect.gen(function* () {
      const windows = layout === "windows";
      const entry = {
        opt: "/opt/ZCode/resources/glm/zcode.cjs",
        aur: "/usr/lib/zcode/glm/zcode.cjs",
        server: "/home/test/.zcode/server/releases/r1/runtime/zcode.cjs",
        distribution: "/home/test/.zcode/runtime/current/agent/zcode.cjs",
        windows: "C:\\Apps\\Programs\\ZCode\\resources\\glm\\zcode.cjs",
      }[layout];
      const runner = {
        opt: "/opt/ZCode/zcode",
        aur: "node",
        server: "/home/test/.zcode/server/releases/r1/runtime/node",
        distribution: "node",
        windows: "C:\\Apps\\Programs\\ZCode\\ZCode.exe",
      }[layout];
      const fs = yield* virtual({
        [entry]: "",
        [runner]: "",
        "/home/test/.zcode/server/current.json": '{"releaseDir":"releases/r1","version":"4.0.0"}',
      });
      const r = yield* resolveGlmZcodeRuntime(
        { binaryPath: "" },
        { LOCALAPPDATA: "C:\\Apps" },
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provide(windows ? NodePath.layerWin32 : NodePath.layerPosix),
        Effect.provideService(HostProcess.Platform, windows ? "win32" : "linux"),
      );
      assert.equal(r?.runtimePath, entry);
      assert.equal(r?.command, runner);
      assert.deepEqual(
        r?.extraEnv,
        layout === "opt" || windows ? { ELECTRON_RUN_AS_NODE: "1" } : {},
      );
      assert.deepEqual(
        r?.models.map((m) => m.slug),
        fallbackGlmZcodeModels.map((m) => m.slug),
      );
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/test"),
      Effect.scoped,
      Effect.provide(platform),
    ),
);
it.effect(
  "accepts a CLI script but rejects GUI binaries and shell wrappers that launch the GUI",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const entry = path.join(dir, "zcode");
      const env = { PATH: dir };
      for (const [content, expected] of [
        ["ELF\0gui", false],
        ['#!/bin/sh\nexec /opt/ZCode/zcode "$@"', false],
        ['#!/bin/sh\nexec node /private/zcode.cjs "$@"', true],
        ["#!/usr/bin/env node\n", true],
      ] as const) {
        yield* fs.writeFileString(entry, content);
        yield* fs.chmod(entry, 0o700);
        const r = yield* resolveGlmZcodeRuntime({ binaryPath: "zcode" }, env);
        assert.equal(!!r, expected);
        if (r) assert.deepEqual(r.argsPrefix, []);
      }
    }).pipe(Effect.scoped, Effect.provide(platform)),
);
it.effect(
  "strips ambient keys, preserves instance settings and uses short macOS socket paths",
  () =>
    Effect.gen(function* () {
      const runtime = {
        command: "electron",
        argsPrefix: ["zcode.cjs"],
        extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
        runtimePath: "zcode.cjs",
        executablePath: "electron",
        builtinConfigPath: "/b.json",
        builtinRevision: undefined,
        basedOnZCodeBuiltinRevision: undefined,
        version: null,
        sourceKind: "desktop",
        models: [],
      } as const;
      const env = yield* buildGlmZcodeProcessEnv({
        runtime,
        dataDir: "/owned",
        personalConfigPath: "/private/p.json",
        environment: [{ name: "ZAI_API_KEY", value: "instance", sensitive: true }],
      });
      assert.equal(env.ZAI_API_KEY, "instance");
      assert.isUndefined(env.BIGMODEL_API_KEY);
      assert.isTrue(
        typeof env.TMPDIR === "string" &&
          env.TMPDIR.startsWith("/tmp/sb-zc-") &&
          env.TMPDIR.length <= 56,
      );
      const fs = yield* FileSystem.FileSystem;
      assert.equal((yield* fs.stat(env.TMPDIR!)).mode & 0o777, 0o700);
      assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
      assert.equal(env.ZCODE_STORAGE_DIR, "/owned/storage");
      assert.equal(env.ZCODE_SESSION_DB_PATH, "/owned/storage/sessions.sqlite");
      assert.equal(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, "/b.json");
      assert.equal(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, "/private/p.json");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Environment, {
        TMPDIR: "/long".repeat(15),
        ZAI_API_KEY: "ambient",
        BIGMODEL_API_KEY: "ambient",
      }),
      Effect.provide(platform),
    ),
);
it.effect(
  "atomically replaces private personal rules and only reads external credential key names",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const p = path.join(dir, "private", "config.json");
      yield* writePersonalProviderConfig(p, {
        mode: "api-key",
        family: "bigmodel",
        apiKey: "sample",
        generation: 1,
      });
      assert.equal((yield* fs.stat(p)).mode & 0o777, 0o600);
      const conf = JSON.parse(yield* fs.readFileString(p));
      assert.deepEqual(conf.config.defaultModelSelection, {
        providerId: "sunbringer-bigmodel-api",
        modelId: "GLM-5.3",
        options: { reasoningLevel: "high" },
      });
      assert.deepEqual(conf.config.providerConfigRules.providerRules[0].config.access, {
        type: "zhipu-coding-plan-api-key",
        apiKey: "sample",
      });
      yield* writePersonalProviderConfig(p, undefined);
      assert.deepEqual(JSON.parse(yield* fs.readFileString(p)), {
        schemaVersion: 1,
        config: {
          providerConfigRules: { providerRules: [] },
          modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        },
      });
      let read: string[] = [];
      for (const present of [false, true]) {
        read = [];
        const fs = FileSystem.makeNoop({
          readFileString: (file) =>
            Effect.sync(() => {
              read.push(file);
              return present
                ? '{"zcodejwttoken":"sealed","oauth:zai:access_token":"sealed"}'
                : '{"oauth:zai:access_token":"sealed"}';
            }),
        });
        assert.equal(
          yield* probeExternalZcodeLoginHint().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(HostProcess.HomeDirectory, dir),
          ),
          present,
        );
        assert.deepEqual(read, [path.join(dir, ".zcode", "v2", "credentials.json")]);
      }
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect("reads the Source Server release manifest and its materialized catalog", () =>
  Effect.gen(function* () {
    const home = "/home/user";
    const dir = home + "/.zcode/server/releases/current-release";
    const builtin = home + "/.zcode/v2/runtime/provider/bundled/zcode-builtin.json";
    const fs = yield* virtual({
      [home + "/.zcode/server/current.json"]: '{"releaseDir":"releases/current-release"}',
      [dir + "/manifest.json"]: '{"appVersion":"4.0.0"}',
      [dir + "/runtime/zcode.cjs"]: "",
      [dir + "/runtime/node"]: "",
      [builtin]: catalog,
    });
    const r = yield* resolveGlmZcodeRuntime({ binaryPath: "" }, {}).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(NodePath.layerPosix),
    );
    assert.equal(r?.version, "4.0.0");
    assert.equal(r?.sourceKind, "server");
    assert.equal(r?.builtinConfigPath, builtin);
    assert.equal(r?.basedOnZCodeBuiltinRevision, "zcode-builtin:44:" + (yield* sha256Hex(builtin)));
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect("ignores ambient ZCODE_BUILTIN_PROVIDER_CONFIG_FILE and skips .cjs without node", () =>
  Effect.gen(function* () {
    const entry = "/usr/lib/zcode/glm/zcode.cjs";
    const ambientCatalog = "/ambient/zcode-builtin.json";
    const fs = yield* virtual({
      [entry]: "",
      [ambientCatalog]: catalog,
    });
    const missingNode = yield* resolveGlmZcodeRuntime(
      { binaryPath: "" },
      { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: ambientCatalog },
      {},
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provide(NodePath.layerPosix),
      Effect.provideService(HostProcess.Platform, "linux"),
    );
    assert.isUndefined(missingNode);

    const fsWithNode = yield* virtual({
      [entry]: "",
      [ambientCatalog]: catalog,
      "/usr/bin/node": "",
    });
    const resolved = yield* resolveGlmZcodeRuntime(
      { binaryPath: "" },
      { PATH: "/usr/bin", ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: ambientCatalog },
      {},
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fsWithNode),
      Effect.provide(NodePath.layerPosix),
      Effect.provideService(HostProcess.Platform, "linux"),
    );
    assert.equal(resolved?.command, "/usr/bin/node");
    assert.isUndefined(resolved?.builtinConfigPath);
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, "/home/test"),
    Effect.scoped,
    Effect.provide(platform),
  ),
);
