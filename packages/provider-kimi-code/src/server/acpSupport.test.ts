import { assert, it } from "@effect/vitest";
import { AcpRequestError } from "effect-acp/errors";
import type * as Acp from "effect-acp/compat";
import {
  KIMI_MODES,
  KIMI_SUPPORTED_RUNTIME_MODES,
  isRateOrApiFailure,
  kimiModelId,
  kimiPromptFailure,
  kimiSessionModeForRuntimeMode,
  modelsFromSession,
  requiresSignIn,
} from "./acpSupport.ts";

const modelOptions = (current: string, effort: string): ReadonlyArray<Acp.SessionConfigOption> => [
  {
    id: "model",
    name: "Model",
    type: "select",
    category: "model",
    currentValue: current,
    options: [
      { value: "one", name: "First" },
      { value: "two", name: "Second" },
    ],
  },
  {
    id: "thinking",
    name: "Thinking",
    type: "select",
    category: "thought_level",
    currentValue: effort,
    options: [
      { value: "off", name: "Off" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    type: "select",
    category: "mode",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "auto", name: "Auto" },
    ],
  },
];

it("keeps native mode choices out of the model picker and remembers thinking per model", () => {
  const first = modelsFromSession(modelOptions("one", "off"), []);
  const second = modelsFromSession(modelOptions("two", "high"), first);
  assert.deepEqual(
    second.map((m) =>
      m.capabilities?.optionDescriptors?.map((d) => [d.id, d.role, d.currentValue]),
    ),
    [[["thinking", "reasoning", "off"]], [["thinking", "reasoning", "high"]]],
  );
  assert.deepEqual(KIMI_SUPPORTED_RUNTIME_MODES, ["approval-required", "auto", "full-access"]);
  assert.deepEqual(KIMI_MODES, {
    "approval-required": "default",
    auto: "yolo",
    "full-access": "auto",
  });
  assert.equal(kimiSessionModeForRuntimeMode("approval-required"), "default");
  assert.equal(kimiSessionModeForRuntimeMode("auto-accept-edits"), "default");
  assert.equal(kimiSessionModeForRuntimeMode("auto"), "yolo");
  assert.equal(kimiSessionModeForRuntimeMode("full-access"), "auto");
  assert.equal(kimiModelId("default", "two"), "two");
  assert.equal(kimiModelId("one", "two"), "one");
  assert.equal(kimiModelId("default", undefined), "");
  assert.equal(kimiModelId("default", "default"), "");
});
it("classifies Kimi auth and quota errors using structured ACP error codes only", () => {
  for (const code of [
    "provider.auth_error",
    "auth.login_required",
    "auth.token_missing",
    "auth.token_unauthorized",
    "auth.provisioning_required",
  ]) {
    assert.isTrue(
      requiresSignIn(new AcpRequestError({ code: -32603, errorMessage: "Failed", data: { code } })),
    );
  }
  assert.isTrue(
    requiresSignIn(
      new AcpRequestError({ code: -32000, errorMessage: "Authentication required: Invalid" }),
    ),
  );
  // Model config errors and bare status codes in arbitrary text must not flip auth or quota state.
  assert.isFalse(
    requiresSignIn(
      new AcpRequestError({
        code: -32603,
        errorMessage: "Model missing",
        data: { code: "auth.model_not_resolved" },
      }),
    ),
  );
  assert.isFalse(requiresSignIn(new Error("Command exited 401")));
  assert.equal(kimiPromptFailure(new Error("See line 429")).class, "provider_error");

  const rateLimit = new AcpRequestError({
    code: -32603,
    errorMessage: "Rate limited",
    data: { code: "provider.rate_limit" },
  });
  assert.isFalse(requiresSignIn(rateLimit));
  assert.isTrue(isRateOrApiFailure(rateLimit));
  assert.deepInclude(kimiPromptFailure(rateLimit, { resetAt: "2030-03-31T12:00:00.000Z" }), {
    class: "usage_limit",
    resetAt: "2030-03-31T12:00:00.000Z",
  });

  const apiExhausted = new AcpRequestError({
    code: -32603,
    errorMessage: "Request rejected by provider",
    data: { code: "provider.api_error" },
  });
  assert.isTrue(isRateOrApiFailure(apiExhausted));
  assert.equal(kimiPromptFailure(apiExhausted).class, "provider_error");
  assert.deepInclude(
    kimiPromptFailure(apiExhausted, {
      resetAt: "2030-03-31T12:00:00.000Z",
      hasExhaustedWindow: true,
    }),
    {
      class: "usage_limit",
      resetAt: "2030-03-31T12:00:00.000Z",
    },
  );
  assert.equal(
    kimiPromptFailure(
      new AcpRequestError({
        code: -32603,
        errorMessage: "Subscription quota exceeded",
        data: { code: "provider.api_error" },
      }),
    ).class,
    "usage_limit",
  );
  assert.equal(kimiPromptFailure(new Error("CLI exited")).class, "provider_error");
});
