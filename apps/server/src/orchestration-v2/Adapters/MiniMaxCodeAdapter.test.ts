import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import { MiniMaxCodeDriver } from "@t3tools/provider-minimax-code/server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import { makeTurnInput } from "./AcpAdapter.testkit.ts";

const layer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(
    Layer.mergeAll(
      IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
      McpProviderSessions.layer,
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected quota request")),
      ),
    ),
  ),
);

// The initialize capabilities are from an unauthenticated mcode 0.8.4 handshake.
// The session and permission exchanges use synthetic model and approval IDs.
const mockAgent = `
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import assert from "node:assert/strict";
if (process.argv[2] === "--version") {
  console.log("0.8.4");
  process.exit(0);
}
const log = (entry) => appendFileSync(process.env.TEST_LOG, entry + "\\n");
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const modes = process.env.TEST_PLAN === "1" ? ["default", "plan"] : ["default"];
const select = (id, category, values, currentValue) => ({
  type: "select",
  id,
  category,
  name: id,
  currentValue,
  options: values.map((value) => ({ value, name: value })),
});
const sessionId = "minimax-session";
const configOptions = [
  select(
    "model",
    "model",
    ["minimax/Test#none-thinking", "minimax/Test#thinking"],
    "minimax/Test#none-thinking",
  ),
  select("permissionMode", "_permission", ["default", "auto", "bypassPermissions"], "default"),
];
let activeMode = "default",
  promptId,
  turn = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (value) => send({ id, result: value });
  if (!method && id === "approval-1") {
    log("approval " + result.outcome.optionId);
    send({ id: promptId, result: { stopReason: "end_turn" } });
    continue;
  }
  switch (method) {
    case "initialize":
      reply({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: true },
          promptCapabilities: { image: true, audio: false, embeddedContext: false },
          sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {} },
        },
      });
      break;
    case "authenticate":
      log("key auth " + params.methodId);
      send({ id, error: { code: -32000, message: "Authentication required" } });
      break;
    case "session/new":
      reply({
        sessionId,
        configOptions,
        modes: { currentModeId: activeMode, availableModes: modes.map((id) => ({ id, name: id })) },
      });
      break;
    case "session/set_config_option": {
      const option = configOptions.find((option) => option.id === params.configId);
      const value = ["Test#thinking", "m:minimax:Test:v:thinking"].includes(params.value)
        ? "minimax/Test#thinking"
        : params.value;
      assert.ok(option?.options.some((choice) => choice.value === value));
      option.currentValue = value;
      reply({ configOptions });
      break;
    }
    case "session/set_mode":
      assert.ok(modes.includes(params.modeId));
      activeMode = params.modeId;
      reply({});
      break;
    case "session/prompt":
      promptId = id;
      turn++;
      log([activeMode, configOptions[1].currentValue, configOptions[0].currentValue].join(" "));
      if (process.env.TEST_APPROVAL !== "1") {
        reply({ stopReason: "end_turn" });
        break;
      }
      send({
        id: "approval-" + turn,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "edit-" + turn, title: "Edit file", kind: "edit" },
          options: [
            { optionId: "mcode-allow", name: "Allow once", kind: "allow_once" },
            { optionId: "mcode-decline", name: "Decline", kind: "reject_once" },
          ],
        },
      });
      break;
    case "session/cancel":
      log("cancel " + params.sessionId);
      send({ id: promptId, result: { stopReason: "cancelled" } });
      break;
    case "session/close":
      reply({});
      break;
    default:
      if (method && id !== undefined) throw new Error(method);
  }
}
`;

const setup = Effect.fn("MiniMaxTest.setup")(function* (
  plan: boolean,
  approvals: boolean,
  key: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const log = path.join(cwd, "requests.log");
  const instanceId = ProviderInstanceId.make("test-minimax");
  const executable = writeFakeCli({ directory: cwd, name: "mcode", source: mockAgent });
  const instance = yield* MiniMaxCodeDriver.create({
    instanceId,
    enabled: true,
    displayName: undefined,
    config: {
      ...MiniMaxCodeDriver.defaultConfig(),
      binaryPath: executable,
      customModels: [{ slug: "Test#thinking", name: "Custom thinking" }],
    },
    environment: [
      { name: "MINIMAX_DATA_DIR", value: cwd, sensitive: false },
      { name: "MCODE_PROVIDER_API_KEY", value: key, sensitive: true },
      { name: "TEST_LOG", value: log, sensitive: false },
      { name: "TEST_PLAN", value: plan ? "1" : "0", sensitive: false },
      { name: "TEST_APPROVAL", value: approvals ? "1" : "0", sensitive: false },
    ],
  });
  return { instance, instanceId, cwd, readLog: fs.readFileString(log) };
});

it.live.each([
  ["approval-required", "default", true, "minimax/Test#thinking"],
  ["auto", "auto", false, "Test#thinking"],
  ["full-access", "bypassPermissions", true, "m:minimax:Test:v:thinking"],
] as const)(
  "applies %s to prompts, negotiated planning and exact ACP model selections",
  ([runtimeMode, permission, offersPlan, model]) =>
    Effect.gen(function* () {
      const approvals = runtimeMode === "approval-required";
      const { instance, instanceId, cwd, readLog } = yield* setup(offersPlan, approvals, "  ");
      const threadId = ThreadId.make("test-thread");
      const modelSelection = { instanceId, model };
      const runtimePolicy = ProviderAdapterRuntimePolicy.make({
        runtimeMode,
        interactionMode: "plan",
        cwd,
      });
      const session = yield* instance.orchestrationAdapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("test-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const run = Effect.fn("MiniMaxTest.run")(function* (ordinal: number) {
        const terminal = yield* session.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (
                event.type !== "runtime_request.updated" ||
                event.runtimeRequest.status !== "pending"
              )
                return;
              if (ordinal === 1) {
                yield* session.respondToRuntimeRequest({
                  requestId: event.runtimeRequest.id,
                  decision: "accept",
                });
              } else {
                const providerTurnId = event.runtimeRequest.providerTurnId;
                if (!providerTurnId) throw new Error("Missing turn for approval");
                yield* session.interruptTurn({ providerThread, providerTurnId });
              }
            }),
          ),
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            now,
            ordinal,
            modelSelection:
              ordinal === 1 ? modelSelection : { instanceId, model: "minimax/Test#none-thinking" },
            runtimePolicy:
              ordinal === 1 ? runtimePolicy : { ...runtimePolicy, interactionMode: "default" },
          }),
        );
        return yield* Fiber.join(terminal);
      });
      const first = yield* run(1);
      expect(first).toMatchObject({ _tag: "Some", value: { status: "completed" } });
      if (approvals) {
        expect(yield* run(2)).toMatchObject({
          _tag: "Some",
          value: { status: expect.stringMatching(/cancelled|interrupted/) },
        });
      }
      expect((yield* readLog).trim().split("\n")).toEqual([
        `${offersPlan ? "plan" : "default"} ${permission} minimax/Test#thinking`,
        ...(approvals
          ? [
              "approval mcode-allow",
              "default default minimax/Test#none-thinking",
              "cancel minimax-session",
            ]
          : []),
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped),
);

it.live("a rejected key can be checked again without offering subscription sign-in", () =>
  Effect.gen(function* () {
    const { instance, instanceId, cwd, readLog } = yield* setup(false, false, "fixture");
    yield* instance.snapshot.refresh;
    const opened = yield* instance.orchestrationAdapter
      .openSession({
        threadId: ThreadId.make("key"),
        providerSessionId: ProviderSessionId.make("key"),
        modelSelection: { instanceId, model: "default" },
        runtimePolicy: ProviderAdapterRuntimePolicy.make({
          cwd,
          runtimeMode: "approval-required",
          interactionMode: "default",
        }),
      })
      .pipe(Effect.flip);
    if (opened._tag !== "ProviderAdapterOpenSessionError") throw opened;
    expect(opened.requiresSignIn).not.toBe(true);
    expect((yield* readLog).trim()).toBe("key auth minimax-code-api-key-global");
    expect(yield* instance.snapshot.getSnapshot).toMatchObject({
      auth: { status: "unauthenticated", type: "api_key" },
      message: expect.stringContaining("M Plan API key"),
    });
    expect(yield* instance.snapshot.refresh).toMatchObject({
      auth: { status: "unknown", type: "api_key" },
    });
  }).pipe(Effect.provide(layer), Effect.scoped),
);
