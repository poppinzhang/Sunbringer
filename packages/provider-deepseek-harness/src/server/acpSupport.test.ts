import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { DeepSeekHarnessSettings } from "../settings.ts";
import {
  DEEPSEEK_HARNESS_SIGN_IN_MESSAGE,
  DEEPSEEK_HARNESS_USAGE_LIMIT_MESSAGE,
  analyzeDeepSeekHarnessModelOptions,
  applyDeepSeekHarnessModelSelection,
  buildDeepSeekHarnessAcpSpawnInput,
  buildDeepSeekHarnessEnvironment,
  deepSeekHarnessApprovalOptions,
  deepSeekHarnessPermissionDisposition,
  deepSeekHarnessPermissionMode,
  deepSeekHarnessPermissionPatchYaml,
  deepSeekHarnessPromptFailure,
  isDeepSeekHarnessSignInRequiredError,
  isDeepSeekHarnessSunbringerMcpError,
  isDeepSeekHarnessUsageLimitError,
  makeDeepSeekHarnessSessionUpdateNormalizer,
  mapDeepSeekHarnessUserMcpError,
  parseDeepSeekHarnessCliVersion,
  parseDeepSeekHarnessModelValue,
  type DeepSeekHarnessSessionConfigOption,
} from "./acpSupport.ts";

const decodeSettings = Schema.decodeUnknownSync(DeepSeekHarnessSettings);
const isProviderSetupError = Schema.is(ProviderSetupError);

// Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials (ACP v1 wire uses `group`).
const RECORDED_UNAUTHENTICATED_CONFIG_OPTIONS: ReadonlyArray<DeepSeekHarnessSessionConfigOption> = [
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
          {
            value: '["deepseek-official","deepseek-v4-flash"]',
            name: "deepseek-v4-flash",
          },
        ],
      },
    ],
  },
  {
    id: "reasoning_effort",
    name: "Reasoning effort",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      {
        value: "off",
        name: "Off",
        description: "Use for simple tasks that do not need reasoning.",
      },
      {
        value: "low",
        name: "Low",
        description: "Prefer for routine or latency-sensitive tasks.",
      },
      {
        value: "high",
        name: "High",
        description: "The default balance for most tasks.",
      },
      {
        value: "max",
        name: "Max",
        description: "Reserve for the hardest quality-first tasks.",
      },
    ],
  },
];

// Derived from `dsh@0.2.2-rc.5` source (`dsh-acp/src/model-control.ts` +
// `dsh-llm-deepseek-account/src/index.ts`) when only a saved `dsh web` account login exists.
const SOURCE_DERIVED_ACCOUNT_ONLY_CONFIG_OPTIONS: ReadonlyArray<DeepSeekHarnessSessionConfigOption> =
  [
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
            {
              value: '["deepseek-official","deepseek-v4-flash"]',
              name: "deepseek-v4-flash",
            },
          ],
        },
        {
          group: "deepseek-account",
          name: "DeepSeek Account",
          options: [
            {
              value: '["deepseek-account","deepseek-flash"]',
              name: "DeepSeek-V4.1-Flash",
            },
            {
              value: '["deepseek-account","deepseek-v4-pro"]',
              name: "DeepSeek-V4-Pro",
            },
          ],
        },
      ],
    },
    RECORDED_UNAUTHENTICATED_CONFIG_OPTIONS[1]!,
  ];

// Derived from `dsh@0.2.2-rc.5` source (`dsh-acp/src/model-control.ts` +
// `dsh-llm-deepseek-api-key/src/index.ts`) when DEEPSEEK_API_KEY is set and `dsh-acp-app` starts
// on stale `deepseek-v4-flash` (or after switching to `deepseek-v4-pro`).
const makeSourceDerivedApiKeyConfigOptions = (
  currentValue = '["deepseek-official","deepseek-v4-flash"]',
): ReadonlyArray<DeepSeekHarnessSessionConfigOption> => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue,
    options: [
      {
        group: "deepseek-official",
        name: "DeepSeek",
        options: [
          ...(currentValue === '["deepseek-official","deepseek-v4-flash"]'
            ? [
                {
                  value: '["deepseek-official","deepseek-v4-flash"]',
                  name: "deepseek-v4-flash",
                },
              ]
            : []),
          {
            value: '["deepseek-official","deepseek-flash"]',
            name: "DeepSeek-V4.1-Flash",
          },
          {
            value: '["deepseek-official","deepseek-v4-pro"]',
            name: "DeepSeek-V4-Pro",
          },
        ],
      },
    ],
  },
  RECORDED_UNAUTHENTICATED_CONFIG_OPTIONS[1]!,
];

const permissionRequest: EffectAcpSchema.RequestPermissionRequest = {
  sessionId: "dsh-session-01",
  toolCall: { toolCallId: "call-1" },
  options: [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  ],
};

describe("DeepSeek Harness version parsing", () => {
  it("preserves prerelease identifiers from dsh --version", () => {
    assert.equal(parseDeepSeekHarnessCliVersion("0.2.2-rc.5\n"), "0.2.2-rc.5");
    assert.equal(parseDeepSeekHarnessCliVersion("dsh v0.2.3-alpha.3\n"), "0.2.3-alpha.3");
    assert.equal(parseDeepSeekHarnessCliVersion("1.0.0\n"), "1.0.0");
    assert.isNull(parseDeepSeekHarnessCliVersion("not a version"));
  });
});

describe("DeepSeek Harness permission modes and approvals", () => {
  it("maps native start-time permission modes including auto-accept-edits and fails closed", () => {
    const policy = (overrides: Partial<Parameters<typeof ProviderAdapterRuntimePolicy.make>[0]>) =>
      ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/work",
        ...overrides,
      });

    assert.equal(
      deepSeekHarnessPermissionMode(policy({ runtimeMode: "approval-required" })),
      "read-only",
    );
    assert.equal(
      deepSeekHarnessPermissionMode(policy({ runtimeMode: "auto-accept-edits" })),
      "workspace-write",
    );
    assert.equal(
      deepSeekHarnessPermissionMode(policy({ runtimeMode: "full-access" })),
      "danger-full-access",
    );
    assert.equal(deepSeekHarnessPermissionMode(policy({ runtimeMode: "auto" })), "read-only");
    assert.equal(
      deepSeekHarnessPermissionMode(
        policy({ runtimeMode: "auto-accept-edits", sandboxPolicy: { type: "readOnly" } }),
      ),
      "read-only",
    );
    assert.equal(
      deepSeekHarnessPermissionMode(
        policy({ runtimeMode: "auto-accept-edits", approvalPolicy: "untrusted" }),
      ),
      "read-only",
    );
    assert.equal(
      deepSeekHarnessPermissionMode(
        policy({ runtimeMode: "approval-required", sandboxPolicy: { type: "workspaceWrite" } }),
      ),
      "read-only",
    );
    assert.equal(
      deepSeekHarnessPermissionMode(
        policy({ runtimeMode: "full-access", approvalPolicy: "on-request" }),
      ),
      "read-only",
    );
    assert.equal(
      deepSeekHarnessPermissionMode(
        policy({ runtimeMode: "full-access", sandboxPolicy: { type: "readOnly" } }),
      ),
      "read-only",
    );
    assert.equal(
      deepSeekHarnessPermissionMode(
        policy({ runtimeMode: "full-access", sandboxPolicy: { type: "workspaceWrite" } }),
      ),
      "workspace-write",
    );
  });

  it("never auto-approves escalations under confined modes and offers only one-shot options", () => {
    const supervised = ProviderAdapterRuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: "/work",
    });
    const autoAcceptEdits = ProviderAdapterRuntimePolicy.make({
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      cwd: "/work",
    });
    const fullAccess = ProviderAdapterRuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/work",
    });

    assert.equal(deepSeekHarnessPermissionDisposition(supervised, permissionRequest), "ask");
    assert.equal(deepSeekHarnessPermissionDisposition(autoAcceptEdits, permissionRequest), "ask");
    assert.equal(deepSeekHarnessPermissionDisposition(fullAccess, permissionRequest), "allow");
    assert.deepEqual(deepSeekHarnessApprovalOptions(permissionRequest), [
      { decision: "accept", label: "Allow once" },
      { decision: "decline", label: "Reject" },
      { decision: "cancel", label: "Cancel" },
    ]);
  });

  it("generates Cordis --patch YAML pinning sandbox, approval, and defaultPreset per mode", () => {
    const readOnly = deepSeekHarnessPermissionPatchYaml("read-only");
    assert.include(readOnly, "mode: read-only");
    assert.include(readOnly, "policy: ask");
    assert.include(readOnly, "defaultPreset: read-only");

    const workspaceWrite = deepSeekHarnessPermissionPatchYaml("workspace-write");
    assert.include(workspaceWrite, "mode: workspace-write");
    assert.include(workspaceWrite, "policy: ask");
    assert.include(workspaceWrite, "defaultPreset: workspace-write");

    const fullAccess = deepSeekHarnessPermissionPatchYaml("danger-full-access");
    assert.include(fullAccess, "mode: danger-full-access");
    assert.include(fullAccess, "policy: never");
    assert.include(fullAccess, "defaultPreset: danger-full-access");
  });
});

describe("DeepSeek Harness spawn and environment", () => {
  it("launches dsh --profile acp with --patch, expanded DSH_HOME, and DSH_PERMISSION_MODE", () => {
    const runtimePolicy = ProviderAdapterRuntimePolicy.make({
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      cwd: "/work",
    });
    const spawn = buildDeepSeekHarnessAcpSpawnInput({
      settings: decodeSettings({ binaryPath: "/opt/bin/dsh", homePath: "~/.dsh-work" }),
      cwd: "/work",
      environment: { DEEPSEEK_API_KEY: "sk-test", DSH_HOME: "/ignored" },
      homeDirectory: "/home/dev",
      runtimePolicy,
      permissionPatchPath: "/state/deepseek-harness/permission-workspace-write.yml",
    });
    assert.equal(spawn.command, "/opt/bin/dsh");
    assert.deepEqual(spawn.args, [
      "--profile",
      "acp",
      "--patch",
      "/state/deepseek-harness/permission-workspace-write.yml",
    ]);
    assert.equal(spawn.cwd, "/work");
    assert.deepEqual(spawn.env, {
      DEEPSEEK_API_KEY: "sk-test",
      DSH_HOME: "/home/dev/.dsh-work",
      DSH_PERMISSION_MODE: "workspace-write",
    });

    const inherited = buildDeepSeekHarnessEnvironment({
      settings: decodeSettings({}),
      environment: { DSH_HOME: "~/custom-dsh" },
      homeDirectory: "/home/dev",
    });
    assert.equal(inherited.DSH_HOME, "/home/dev/custom-dsh");
  });
});

describe("DeepSeek Harness model catalog and selection", () => {
  it("parses JSON-encoded [provider, model] values", () => {
    assert.deepEqual(parseDeepSeekHarnessModelValue('["deepseek-account","deepseek-flash"]'), [
      "deepseek-account",
      "deepseek-flash",
    ]);
    assert.isUndefined(parseDeepSeekHarnessModelValue("deepseek-flash"));
    assert.isUndefined(parseDeepSeekHarnessModelValue('["","deepseek-flash"]'));
  });

  it("filters synthetic fallback entries on official, signed-out account, and removed custom routes", () => {
    const unauth = analyzeDeepSeekHarnessModelOptions(RECORDED_UNAUTHENTICATED_CONFIG_OPTIONS);
    assert.isFalse(unauth.hasRealCatalog);
    assert.deepEqual(unauth.discoveredModels, []);
    assert.deepEqual(unauth.discoveredProviders, []);
    assert.isUndefined(unauth.preferredDefaultValue);

    // Derived from `dsh@0.2.2-rc.5` source (`dsh-acp/src/model-control.ts`): resuming a session
    // created on `deepseek-account` after sign-out prepends a single synthetic entry for that route.
    const signedOutAccountResume = analyzeDeepSeekHarnessModelOptions([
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
            options: [
              {
                value: '["deepseek-account","deepseek-flash"]',
                name: "deepseek-flash",
              },
            ],
          },
        ],
      },
    ]);
    assert.isFalse(signedOutAccountResume.hasRealCatalog);
    assert.deepEqual(signedOutAccountResume.discoveredModels, []);
    assert.deepEqual(signedOutAccountResume.discoveredProviders, []);

    // Derived from `dsh@0.2.2-rc.5` source: removed custom provider gets group name === provider id,
    // whereas an active single-model custom provider has its configured title.
    const removedCustom = analyzeDeepSeekHarnessModelOptions([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: '["old-proxy","m1"]',
        options: [
          {
            group: "old-proxy",
            name: "old-proxy",
            options: [{ value: '["old-proxy","m1"]', name: "m1" }],
          },
        ],
      },
    ]);
    assert.isFalse(removedCustom.hasRealCatalog);

    const activeCustom = analyzeDeepSeekHarnessModelOptions([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: '["my-proxy","qwen"]',
        options: [
          {
            group: "my-proxy",
            name: "My Proxy",
            options: [{ value: '["my-proxy","qwen"]', name: "qwen" }],
          },
        ],
      },
    ]);
    assert.isTrue(activeCustom.hasRealCatalog);
    assert.deepEqual(activeCustom.discoveredProviders, ["my-proxy"]);
    assert.equal(activeCustom.preferredDefaultValue, '["my-proxy","qwen"]');
  });

  it("keeps preferredDefaultValue stable regardless of which model the session currently selected", () => {
    const accountOnly = analyzeDeepSeekHarnessModelOptions(
      SOURCE_DERIVED_ACCOUNT_ONLY_CONFIG_OPTIONS,
    );
    assert.isTrue(accountOnly.hasRealCatalog);
    assert.deepEqual(accountOnly.discoveredProviders, ["deepseek-account"]);
    assert.equal(accountOnly.preferredDefaultValue, '["deepseek-account","deepseek-flash"]');

    const apiKeyOnStale = analyzeDeepSeekHarnessModelOptions(
      makeSourceDerivedApiKeyConfigOptions('["deepseek-official","deepseek-v4-flash"]'),
    );
    const apiKeyOnPro = analyzeDeepSeekHarnessModelOptions(
      makeSourceDerivedApiKeyConfigOptions('["deepseek-official","deepseek-v4-pro"]'),
    );
    assert.equal(apiKeyOnStale.preferredDefaultValue, '["deepseek-official","deepseek-flash"]');
    assert.equal(apiKeyOnPro.preferredDefaultValue, '["deepseek-official","deepseek-flash"]');
  });

  it.effect(
    "routes Default stably to deepseek-account when official has no models and resets from pro back to default",
    () =>
      Effect.gen(function* () {
        const writes: Array<readonly [string, string | boolean]> = [];
        const accountRuntime = {
          getConfigOptions: Effect.succeed(
            SOURCE_DERIVED_ACCOUNT_ONLY_CONFIG_OPTIONS as ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
          ),
          setConfigOption: (id: string, value: string | boolean) =>
            Effect.sync(() => {
              writes.push([id, value]);
              return {
                configOptions:
                  SOURCE_DERIVED_ACCOUNT_ONLY_CONFIG_OPTIONS as ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
              };
            }),
        };

        const resolved = yield* applyDeepSeekHarnessModelSelection({
          runtime: accountRuntime,
          modelSelection: {
            instanceId: ProviderInstanceId.make("deepseekHarness"),
            model: "default",
          },
        });
        assert.equal(resolved, '["deepseek-account","deepseek-flash"]');
        assert.deepEqual(writes, [["model", '["deepseek-account","deepseek-flash"]']]);

        writes.length = 0;
        const bare = yield* applyDeepSeekHarnessModelSelection({
          runtime: accountRuntime,
          modelSelection: {
            instanceId: ProviderInstanceId.make("deepseekHarness"),
            model: "deepseek-v4-pro",
          },
        });
        assert.equal(bare, '["deepseek-account","deepseek-v4-pro"]');
        assert.deepEqual(writes, [["model", '["deepseek-account","deepseek-v4-pro"]']]);

        // Switching back to "default" from a session currently on deepseek-v4-pro resets to deepseek-flash.
        writes.length = 0;
        const proConfig = makeSourceDerivedApiKeyConfigOptions(
          '["deepseek-official","deepseek-v4-pro"]',
        ) as ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
        const resetToDefault = yield* applyDeepSeekHarnessModelSelection({
          runtime: {
            getConfigOptions: Effect.succeed(proConfig),
            setConfigOption: (id: string, value: string | boolean) =>
              Effect.sync(() => {
                writes.push([id, value]);
                return { configOptions: proConfig };
              }),
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make("deepseekHarness"),
            model: "default",
          },
        });
        assert.equal(resetToDefault, '["deepseek-official","deepseek-flash"]');
        assert.deepEqual(writes, [["model", '["deepseek-official","deepseek-flash"]']]);

        const missing = yield* applyDeepSeekHarnessModelSelection({
          runtime: accountRuntime,
          modelSelection: {
            instanceId: ProviderInstanceId.make("deepseekHarness"),
            model: "unknown-model",
          },
        }).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(missing));
      }),
  );
});

describe("DeepSeek Harness tool call normalization", () => {
  // Derived from `dsh@0.2.2-rc.5` source (`dsh-acp/src/updates.ts` and `dsh-tool-*`).
  it("maps known dsh tool names from kind other to accurate ACP ToolKinds", () => {
    const normalize = makeDeepSeekHarnessSessionUpdateNormalizer();
    const call = (
      toolCallId: string,
      title: string,
      rawInput: Record<string, unknown>,
    ): EffectAcpSchema.SessionNotification => ({
      sessionId: "s-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title,
        kind: "other",
        status: "in_progress",
        rawInput,
      },
    });

    const cases: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      ["read", { file_path: "src/app.ts" }, "read"],
      ["read_image", { file_path: "logo.png" }, "read"],
      ["write", { file_path: "src/new.ts", content: "hi" }, "edit"],
      ["edit", { file_path: "src/app.ts", old_string: "a", new_string: "b" }, "edit"],
      [
        "apply_patch",
        { input: "*** Begin Patch\n*** Update File: src/app.ts\n*** End Patch" },
        "edit",
      ],
      ["str_replace_editor", { command: "view", path: "src/app.ts" }, "read"],
      ["str_replace_editor", { command: "str_replace", path: "src/app.ts" }, "edit"],
      ["bash", { command: "ls -la" }, "execute"],
      ["pwsh", { command: "Get-ChildItem" }, "execute"],
      ["glob", { pattern: "**/*.ts" }, "search"],
      ["grep", { pattern: "TODO" }, "search"],
      ["web_search", { queries: ["deepseek harness", "acp"] }, "search"],
      ["web_fetch", { url: "https://example.com" }, "fetch"],
      ["todo_write", { todos: [] }, "other"],
    ];

    for (const [index, [toolName, rawInput, expectedKind]] of cases.entries()) {
      const normalized = normalize(call(`call-${index}`, toolName, rawInput));
      assert.equal(normalized.update.sessionUpdate, "tool_call");
      if (normalized.update.sessionUpdate === "tool_call") {
        assert.equal(normalized.update.kind, expectedKind, `tool ${toolName}`);
        if (toolName === "apply_patch") {
          assert.deepEqual(normalized.update.locations, [{ path: "src/app.ts" }]);
        }
        if (toolName === "web_search") {
          assert.deepEqual(normalized.update.rawInput, {
            queries: ["deepseek harness", "acp"],
            query: "deepseek harness · acp",
          });
        }
      }
    }

    // Follow-up `tool_call_update` omitting `title` still receives remembered kind.
    const followUp = normalize({
      sessionId: "s-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-0",
        status: "completed",
      },
    });
    assert.equal(followUp.update.sessionUpdate, "tool_call_update");
    if (followUp.update.sessionUpdate === "tool_call_update") {
      assert.equal(followUp.update.kind, "read");
    }
  });
});

describe("DeepSeek Harness error classification and MCP mapping", () => {
  it("classifies sign-in failures from real dsh, local mock endpoint, and dsh source", () => {
    const signInCases: ReadonlyArray<readonly [string, string]> = [
      // Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials.
      [
        "recorded-missing-key",
        'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it), or export DEEPSEEK_API_KEY in the launching environment',
      ],
      // Produced by real `dsh@0.2.2-rc.5` against the local mock endpoint (HTTP 401 message + empty body).
      [
        "mock-401-message",
        "Internal error: turn failed: Authentication Fails, Your api key: ****-key is invalid",
      ],
      [
        "mock-401-empty-body",
        "Internal error: turn failed: DeepSeek Messages request failed (401)",
      ],
      // Derived from `dsh@0.2.2-rc.5` source (`dsh-llm-deepseek-account`, `dsh-llm`, `files-api`).
      [
        "source-account-sign-in",
        "Internal error: turn failed: Sign in to DeepSeek to use the account provider. The request destination must allow account authentication.",
      ],
      [
        "source-blank-api-key",
        "Internal error: turn failed: the API key resolved from DEEPSEEK_API_KEY is blank",
      ],
      [
        "source-403-fallback",
        "Internal error: turn failed: DeepSeek Messages request failed (403)",
      ],
      ["source-files-401", "Internal error: turn failed: DeepSeek Files API error (HTTP 401)"],
    ];

    for (const [label, errorMessage] of signInCases) {
      const error = new EffectAcpErrors.AcpRequestError({ code: -32603, errorMessage });
      assert.isTrue(isDeepSeekHarnessSignInRequiredError(error), label);
      assert.isFalse(isDeepSeekHarnessUsageLimitError(error), label);
      const failure = deepSeekHarnessPromptFailure(error);
      assert.equal(failure.class, "provider_error", label);
      assert.equal(failure.message, DEEPSEEK_HARNESS_SIGN_IN_MESSAGE, label);
    }
  });

  it("classifies balance and rate-limit failures from local mock endpoint and dsh source", () => {
    const limitCases: ReadonlyArray<readonly [string, string]> = [
      // Produced by real `dsh@0.2.2-rc.5` against the local mock endpoint (HTTP 402/429 message + empty body).
      ["mock-402-message", "Internal error: turn failed: Insufficient Balance"],
      [
        "mock-402-empty-body",
        "Internal error: turn failed: DeepSeek Messages request failed (402)",
      ],
      ["mock-429-message", "Internal error: turn failed: Rate Limit Reached"],
      [
        "mock-429-empty-body",
        "Internal error: turn failed: DeepSeek Messages request failed (429)",
      ],
      // Derived from `dsh@0.2.2-rc.5` source (`dsh-llm/src/error.ts` `isQuotaExceededError`).
      ["source-quota-exceeded", "Internal error: turn failed: quota exceeded for account"],
      ["source-out-of-credits", "Internal error: turn failed: out of credits"],
    ];

    for (const [label, errorMessage] of limitCases) {
      const error = new EffectAcpErrors.AcpRequestError({ code: -32603, errorMessage });
      assert.isTrue(isDeepSeekHarnessUsageLimitError(error), label);
      assert.isFalse(isDeepSeekHarnessSignInRequiredError(error), label);
      const failure = deepSeekHarnessPromptFailure(error);
      assert.equal(failure.class, "usage_limit", label);
      assert.equal(failure.message, DEEPSEEK_HARNESS_USAGE_LIMIT_MESSAGE, label);
    }
  });

  it("keeps a process exit with credential or rate-limit text in stderr a process failure", () => {
    const error = new EffectAcpErrors.AcpProcessExitedError({
      code: 1,
      stderr: "MCP server: 401 Unauthorized; too many requests",
    });
    assert.isFalse(isDeepSeekHarnessSignInRequiredError(error));
    assert.isFalse(isDeepSeekHarnessUsageLimitError(error));
    const failure = deepSeekHarnessPromptFailure(error);
    assert.equal(failure.class, "provider_error");
    assert.include(failure.message, "exited");
  });

  it("matches only dsh's -32603 mcp-client(t3-code) error and surfaces failing user MCP servers by name", () => {
    // Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials.
    const recordedT3McpError = new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage: "Internal error",
      data: { details: "mcp-client(t3-code): initial connection or tool synchronization failed" },
    });
    assert.isTrue(isDeepSeekHarnessSunbringerMcpError(recordedT3McpError));

    // A workspace path named `t3-code` with "command" or "invalid params" must never drop Sunbringer MCP.
    const workspacePathError = new EffectAcpErrors.AcpRequestError({
      code: -32602,
      errorMessage: "Invalid params: command failed in /Users/dev/t3-code",
    });
    assert.isFalse(isDeepSeekHarnessSunbringerMcpError(workspacePathError));
    const internalWorkspaceError = new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage: "Internal error: command failed in /Users/dev/t3-code",
    });
    assert.isFalse(isDeepSeekHarnessSunbringerMcpError(internalWorkspaceError));

    const instanceId = ProviderInstanceId.make("deepseekHarness");
    const servers: ReadonlyArray<EffectAcpSchema.McpServer> = [
      {
        type: "http",
        name: "My Cool Server",
        url: "http://127.0.0.1:1/mcp",
        headers: [],
      },
      {
        name: "Local Stdio",
        command: "missing-mcp-bin",
        args: [],
        env: [],
      },
    ];

    // Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials on failing HTTP MCP server.
    const userHttpError = new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage: "Internal error",
      data: {
        details:
          "mcp-client(My_Cool_Server_2a537525): initial connection or tool synchronization failed",
      },
    });
    assert.isFalse(isDeepSeekHarnessSunbringerMcpError(userHttpError));
    const mappedHttp = mapDeepSeekHarnessUserMcpError(userHttpError, servers, instanceId);
    assert.equal(mappedHttp._tag, "AcpTransportError");
    assert.isTrue(isProviderSetupError(mappedHttp.cause));
    if (isProviderSetupError(mappedHttp.cause)) {
      assert.include(mappedHttp.cause.message, 'MCP server "My Cool Server"');
    }

    // Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials on non-absolute stdio command.
    const userStdioError = new EffectAcpErrors.AcpRequestError({
      code: -32602,
      errorMessage: "Invalid params: mcpServers[1].command must be an absolute path",
    });
    const mappedStdio = mapDeepSeekHarnessUserMcpError(userStdioError, servers, instanceId);
    assert.equal(mappedStdio._tag, "AcpTransportError");
    assert.isTrue(isProviderSetupError(mappedStdio.cause));
    if (isProviderSetupError(mappedStdio.cause)) {
      assert.include(mappedStdio.cause.message, 'MCP server "Local Stdio"');
      assert.include(mappedStdio.cause.message, "missing-mcp-bin");
    }

    // `t3-code` error is left unmapped for the Sunbringer MCP fallback handler.
    assert.strictEqual(
      mapDeepSeekHarnessUserMcpError(recordedT3McpError, servers, instanceId),
      recordedT3McpError,
    );
  });
});
