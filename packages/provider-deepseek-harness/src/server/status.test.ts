import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ACP_EMPTY_OPTION_VALUE } from "@t3tools/provider-acp/server/sessionConfig";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { DeepSeekHarnessSettings } from "../settings.ts";
import {
  DEEPSEEK_HARNESS_USAGE_URL,
  type DeepSeekHarnessSessionConfigOption,
} from "./acpSupport.ts";
import {
  buildDeepSeekHarnessModelsFromSession,
  checkDeepSeekHarnessProviderStatus,
} from "./status.ts";

const encoder = new TextEncoder();
const enabledSettings = Schema.decodeSync(DeepSeekHarnessSettings)({ enabled: true });

function processHandle(stdout: string, code: number, delay: Duration.Input = 0) {
  const answered = Effect.sleep(delay);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_201),
    exitCode: Effect.as(answered, ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.as(answered, { _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.unwrap(
      Effect.as(
        answered,
        stdout.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stdout)),
      ),
    ),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("checkDeepSeekHarnessProviderStatus", () => {
  it.effect(
    "runs only passive --version, preserves prerelease version, and exposes DeepSeek usage link",
    () =>
      Effect.gen(function* () {
        const invoked: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            invoked.push(
              command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg))),
            );
          }
          return Effect.succeed(processHandle("0.2.2-rc.5\n", 0));
        });
        const draft = yield* checkDeepSeekHarnessProviderStatus(enabledSettings, {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(NodeServices.layer),
        );
        assert.deepEqual(invoked, [["--version"]]);
        assert.isTrue(draft.installed);
        assert.equal(draft.version, "0.2.2-rc.5");
        assert.equal(draft.status, "warning");
        assert.deepEqual(draft.auth, { status: "unknown" });
        assert.deepEqual(draft.supportedRuntimeModes, [
          "approval-required",
          "auto-accept-edits",
          "full-access",
        ]);
        assert.isFalse(draft.showInteractionModeToggle);
        assert.equal(draft.usageLimits?.unavailable?.reason, "unsupported");
        assert.deepEqual(draft.usageLimits?.externalUsage, {
          label: "DeepSeek usage",
          url: DEEPSEEK_HARNESS_USAGE_URL,
        });
        assert.deepEqual(
          draft.models.map((model) => model.slug),
          ["default"],
        );
      }),
  );

  it.effect("honors the 10 s timeout for dsh --version", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Deferred.succeed(spawned, undefined).pipe(
          Effect.as(processHandle("0.2.2-rc.5\n", 0, "Infinity")),
        ),
      );
      const fiber = yield* checkDeepSeekHarnessProviderStatus(enabledSettings, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(NodeServices.layer),
        Effect.forkChild,
      );
      yield* Deferred.await(spawned);
      yield* TestClock.adjust("10 seconds");
      const draft = yield* Fiber.join(fiber);
      assert.equal(draft.status, "error");
      assert.isFalse(draft.installed);
      assert.equal(draft.message, "Failed to run `dsh --version`.");
    }),
  );

  it.effect("reports missing and failing dsh binaries without running ACP", () =>
    Effect.gen(function* () {
      const missingSpawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            pathOrDescriptor: "dsh",
          }),
        ),
      );
      const missing = yield* checkDeepSeekHarnessProviderStatus(enabledSettings, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, missingSpawner),
        Effect.provide(NodeServices.layer),
      );
      assert.equal(missing.status, "error");
      assert.isFalse(missing.installed);
      assert.include(missing.message ?? "", "@deepseek-ai/dsh");

      const brokenSpawner = ChildProcessSpawner.make(() =>
        Effect.succeed(processHandle("0.2.2-rc.5\n", 1)),
      );
      const broken = yield* checkDeepSeekHarnessProviderStatus(enabledSettings, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, brokenSpawner),
        Effect.provide(NodeServices.layer),
      );
      assert.equal(broken.status, "error");
      assert.isTrue(broken.installed);
      assert.isNull(broken.version);
    }),
  );
});

describe("buildDeepSeekHarnessModelsFromSession", () => {
  it("returns no catalog for the recorded unauthenticated fallback or signed-out account resume", () => {
    // Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials.
    const result = buildDeepSeekHarnessModelsFromSession({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: '["deepseek-official","deepseek-v4-flash"]',
          options: [
            {
              group: "deepseek-official",
              name: "DeepSeek",
              options: [
                { value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" },
              ],
            },
          ],
        },
      ],
      customModels: [],
    });
    assert.isFalse(result.hasRealCatalog);
    assert.deepEqual(result.models, []);

    // Derived from `dsh@0.2.2-rc.5` source (`dsh-acp/src/model-control.ts`) for signed-out account resume.
    const accountResume = buildDeepSeekHarnessModelsFromSession({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: '["deepseek-account","deepseek-flash"]',
          options: [
            {
              group: "deepseek-account",
              name: "DeepSeek Account",
              options: [{ value: '["deepseek-account","deepseek-flash"]', name: "deepseek-flash" }],
            },
          ],
        },
      ],
      customModels: [],
    });
    assert.isFalse(accountResume.hasRealCatalog);
    assert.deepEqual(accountResume.models, []);
  });

  it("builds grouped models with stable isDefault, reasoning_effort descriptors, and empty-string provider default", () => {
    // Derived from `dsh@0.2.2-rc.5` source (`dsh-acp/src/model-control.ts`).
    // Even when `currentValue` is `deepseek-v4-pro`, `isDefault` stays pinned to `deepseek-flash`.
    const configOptions: ReadonlyArray<DeepSeekHarnessSessionConfigOption> = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: '["deepseek-official","deepseek-v4-pro"]',
        options: [
          {
            group: "deepseek-official",
            name: "DeepSeek",
            options: [
              { value: '["deepseek-official","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
              { value: '["deepseek-official","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
            ],
          },
          {
            group: "deepseek-account",
            name: "DeepSeek Account",
            options: [
              { value: '["deepseek-account","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
            ],
          },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: "",
        options: [
          { value: "", name: "Provider default" },
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ];
    const result = buildDeepSeekHarnessModelsFromSession({
      configOptions,
      customModels: ["my-custom-model"],
    });
    assert.isTrue(result.hasRealCatalog);
    assert.deepEqual(result.discoveredProviders, ["deepseek-official", "deepseek-account"]);
    assert.deepEqual(
      result.models.map((model) => [
        model.slug,
        model.name,
        model.subProvider,
        model.isDefault === true,
        model.isCustom,
      ]),
      [
        ['["deepseek-official","deepseek-flash"]', "DeepSeek-V4.1-Flash", "DeepSeek", true, false],
        ['["deepseek-official","deepseek-v4-pro"]', "DeepSeek-V4-Pro", "DeepSeek", false, false],
        [
          '["deepseek-account","deepseek-flash"]',
          "DeepSeek-V4.1-Flash",
          "DeepSeek Account",
          false,
          false,
        ],
        ["my-custom-model", "my-custom-model", undefined, false, true],
      ],
    );
    const descriptor = result.models[0]?.capabilities?.optionDescriptors?.[0];
    assert.equal(descriptor?.type, "select");
    if (descriptor?.type === "select") {
      assert.equal(descriptor.id, "reasoning_effort");
      assert.equal(descriptor.role, "reasoning");
      assert.equal(descriptor.currentValue, ACP_EMPTY_OPTION_VALUE);
      assert.deepEqual(
        descriptor.options.map((choice) => choice.id),
        [ACP_EMPTY_OPTION_VALUE, "off", "low", "high", "max"],
      );
    }
  });
});
