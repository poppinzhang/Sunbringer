import { expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  buildPlanApprovalReply,
  buildUserInputAcceptReply,
  isPlanApprovalRequest,
  isZCodeModelOptionListComplete,
  makeZCodeAppServerConnection,
  type ZCodeReverseRequestHandlers,
  type ZCodeUserInputRequestParams,
} from "./protocol.ts";

const decodeFrame = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeFrame = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const bytes = new TextEncoder();
const defaults: ZCodeReverseRequestHandlers = {
  onRequestProviderRuntimeHeaders: () => Effect.succeed({ headersApplied: false }),
  onRequestPermission: () => Effect.succeed(null),
  onRequestUserInput: () => Effect.succeed(null),
};
const harness = Effect.fn("test.ZCode.harness")(function* (
  overrides: Partial<ZCodeReverseRequestHandlers> = {},
  exitsOnEof = true,
) {
  const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const stderr = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const writes = yield* Queue.unbounded<string>();
  const exited = yield* Deferred.make<number>();
  const eof = yield* Deferred.make<void>();
  const killed = yield* Deferred.make<void>();
  const crash = (code: number) =>
    Effect.all([Queue.end(stdout), Queue.end(stderr), Deferred.succeed(exited, code)]);
  const connection = yield* makeZCodeAppServerConnection(
    {
      stdout: Stream.fromQueue(stdout),
      stderr: Stream.fromQueue(stderr),
      exitCode: Deferred.await(exited),
      stdin: Sink.forEach((chunk: Uint8Array) =>
        Queue.offer(writes, new TextDecoder().decode(chunk)),
      ).pipe(
        Sink.mapEffect(() =>
          Deferred.succeed(eof, undefined).pipe(
            Effect.andThen(exitsOnEof ? crash(0) : Effect.void),
            Effect.asVoid,
          ),
        ),
      ),
      terminate: Deferred.succeed(killed, undefined).pipe(
        Effect.andThen(crash(137)),
        Effect.asVoid,
      ),
    },
    { ...defaults, ...overrides },
  );
  const push = (frame: unknown) => Queue.offer(stdout, bytes.encode(encodeFrame(frame) + "\n"));
  const take = Queue.take(writes).pipe(
    Effect.map((line) => {
      expect(line.endsWith("\n")).toBe(true);
      expect(line.trimEnd().includes("\n")).toBe(false);
      const frame = decodeFrame(line);
      expect(frame).not.toHaveProperty("jsonrpc");
      return frame;
    }),
  );
  return {
    connection,
    stdout,
    stderr,
    crash,
    eof,
    killed,
    push,
    take,
    replay: (line: string) => Queue.offer(stdout, bytes.encode(line + "\n")),
  };
});

// Excerpts of fixture-wire.ndjson captured from ZCode 4.0.0; only machine-local path prefixes were replaced.
const captured = {
  capabilities: String.raw`{"id":1,"result":{"sessionLifecycleWorkspace":true,"sessionWorkspaceRouting":true,"independentPlanState":true,"highspeedCardOwner":true,"historyFirst":true,"pluginDiscoveryUi":true,"sessionDirectorySource":true,"residentRowsRange":true,"genUiContext":true,"worktreeCwd":true,"extensionInputSource":true,"conversationQuoteComment":true,"pluginExtensionSummary":true}}`,
  accountRequest: {
    id: 2,
    method: "provider/updateAccountConfig",
    params: {
      revision: "smoke-zai",
      basedOnZCodeBuiltinRevision:
        "zcode-builtin:44:c347540f98255c89e98cfc74a9e8bc58291f0289561c7fac6c756d06e56f9005",
      providers: {
        "account:bigmodel-individual-coding-plan": {
          access: { type: "zhipu-account", entitled: false },
        },
        "account:zai-individual-coding-plan": { access: { type: "zhipu-account", entitled: true } },
      },
      states: {
        "account:bigmodel-individual-coding-plan": {
          availability: "unavailable",
          entitled: false,
          current: false,
          unavailableReason: "not-authenticated",
        },
        "account:zai-individual-coding-plan": {
          availability: "available",
          entitled: true,
          current: true,
        },
      },
    },
  } as const,
  accountReply: String.raw`{"id":2,"result":{"receivedRevision":"smoke-zai","providerCount":2,"status":"received"}}`,
  createRequest: {
    id: 4,
    method: "session/create",
    params: {
      workspace: { workspaceKey: "/fixture/workspace", workspacePath: "/fixture/workspace" },
      sessionId: "smoke-zai-1796623696689224000",
      model: {
        providerId: "account:zai-individual-coding-plan",
        modelId: "GLM-5.3",
        options: { reasoningLevel: "high" },
      },
      thoughtLevel: "high",
      titleGenerationEnabled: false,
    },
  } as const,
  preferences: String.raw`{"id":"server-1","method":"session/requestRuntimePreferences","params":{"sessionId":"smoke-zai-1796623696689224000","scope":"runtime-materialization"}}`,
  created: String.raw`{"id":4,"result":{"messages":[],"projection":{"activeToolCalls":[],"backgroundJobs":[],"contextUsed":0,"contextWindow":200000,"mode":"build","pendingPermissions":[],"sessionId":"unknown","status":"idle","target":null,"totalTokenCount":0,"turnCount":0},"protocol":{"name":"ZCode Protocol","version":1},"runtime":{"eventSeq":0,"pendingRequestIds":[],"goalVerifications":[],"goalVerificationTimeline":[],"stateRevision":2},"session":{"createdAt":1796623696725,"mode":"build","model":{"providerId":"account:zai-individual-coding-plan","modelId":"GLM-5.3"},"traceId":"9d381f40-5aab-48cd-ba88-a575e033524a","sessionId":"smoke-zai-1796623696689224000","sessionKind":"interactive","status":"idle","target":null,"title":"","updatedAt":1796623696725,"workspace":{"workspacePath":"/fixture/workspace","workspaceKey":"/fixture/workspace"}},"settings":{"mode":{"current":"build"},"model":{"available":[{"ref":{"providerId":"account:zai-individual-coding-plan","modelId":"GLM-5.3"},"label":"GLM-5.3","providerLabel":"Z.AI Individual Coding Plan","contextWindow":1000000,"maxOutputTokens":128000,"reasoning":{"levels":[{"value":"low","label":"low"},{"value":"high","label":"high"},{"value":"max","label":"max"}],"defaultLevel":"max"},"properties":{"inputFormat":{"supportsText":true,"supportsImage":true,"supportsVideo":false,"supportsAudio":false,"supportsPdf":false},"outputFormat":{"supportsText":true}}},{"ref":{"providerId":"account:zai-individual-coding-plan","modelId":"GLM-5.3-Flash"},"label":"GLM-5.3-Flash","providerLabel":"Z.AI Individual Coding Plan","contextWindow":1000000,"maxOutputTokens":128000,"reasoning":{"levels":[{"value":"low","label":"low"},{"value":"high","label":"high"},{"value":"max","label":"max"}],"defaultLevel":"max"},"properties":{"inputFormat":{"supportsText":true,"supportsImage":true,"supportsVideo":true,"supportsAudio":false,"supportsPdf":true},"outputFormat":{"supportsText":true}}},{"ref":{"providerId":"smoke-zai","modelId":"GLM-5.3"},"label":"GLM-5.3","providerLabel":"zai fixture","contextWindow":1000000,"maxOutputTokens":128000,"reasoning":{"levels":[{"value":"low","label":"low"},{"value":"high","label":"high"},{"value":"max","label":"max"}],"defaultLevel":"max"},"properties":{"inputFormat":{"supportsText":true,"supportsImage":true,"supportsVideo":false,"supportsAudio":false,"supportsPdf":false},"outputFormat":{"supportsText":true}}},{"ref":{"providerId":"smoke-zai","modelId":"GLM-5.3-Flash"},"label":"GLM-5.3-Flash","providerLabel":"zai fixture","contextWindow":1000000,"maxOutputTokens":128000,"reasoning":{"levels":[{"value":"low","label":"low"},{"value":"high","label":"high"},{"value":"max","label":"max"}],"defaultLevel":"max"},"properties":{"inputFormat":{"supportsText":true,"supportsImage":true,"supportsVideo":true,"supportsAudio":false,"supportsPdf":true},"outputFormat":{"supportsText":true}}},{"ref":{"providerId":"smoke-bigmodel","modelId":"GLM-5.3"},"label":"GLM-5.3","providerLabel":"bigmodel fixture","contextWindow":1000000,"maxOutputTokens":128000,"reasoning":{"levels":[{"value":"low","label":"low"},{"value":"high","label":"high"},{"value":"max","label":"max"}],"defaultLevel":"max"},"properties":{"inputFormat":{"supportsText":true,"supportsImage":true,"supportsVideo":false,"supportsAudio":false,"supportsPdf":false},"outputFormat":{"supportsText":true}}},{"ref":{"providerId":"smoke-bigmodel","modelId":"GLM-5.3-Flash"},"label":"GLM-5.3-Flash","providerLabel":"bigmodel fixture","contextWindow":1000000,"maxOutputTokens":128000,"reasoning":{"levels":[{"value":"low","label":"low"},{"value":"high","label":"high"},{"value":"max","label":"max"}],"defaultLevel":"max"},"properties":{"inputFormat":{"supportsText":true,"supportsImage":true,"supportsVideo":true,"supportsAudio":false,"supportsPdf":true},"outputFormat":{"supportsText":true}}}],"current":{"providerId":"account:zai-individual-coding-plan","modelId":"GLM-5.3","options":{"reasoningLevel":"high"}},"lastUsed":{"providerId":"account:zai-individual-coding-plan","modelId":"GLM-5.3"}},"permission":{"mode":"build"},"thoughtLevel":{"available":[{"label":"low","value":"low"},{"label":"high","value":"high"},{"label":"max","value":"max"}],"current":"high","enabled":true}},"slashCommands":[{"description":"Show or set the current session goal.","inputHint":"/goal [pause|resume|clear|replace <objective>|<objective>]","name":"goal","source":"builtin"},{"description":"Compact the current conversation with optional instructions.","inputHint":"/compact [instructions]","name":"compact","source":"builtin"},{"description":"Create or update workspace AGENTS.md instructions.","inputHint":"/init [notes]","name":"init","source":"builtin"}],"todos":[],"todoGroups":[]}}`,
  subscribeRequest: {
    id: 5,
    method: "session/subscribe",
    params: {
      sessionId: "smoke-zai-1796623696689224000",
      deliveryKind: "desktop-continuous",
      includeSnapshot: true,
      afterSeq: 0,
    },
  } as const,
  subscribed: String.raw`{"id":5,"result":{"eventSeq":0,"events":[],"sessionId":"smoke-zai-1796623696689224000","snapshot":{"messages":[],"projection":{"activeToolCalls":[],"backgroundJobs":[],"contextUsed":0,"contextWindow":200000,"mode":"build","pendingPermissions":[],"sessionId":"unknown","status":"idle","target":null,"totalTokenCount":0,"turnCount":0},"protocol":{"name":"ZCode Protocol","version":1},"runtime":{"deliveryKind":"desktop-continuous","eventSeq":0,"pendingRequestIds":[],"goalVerifications":[],"goalVerificationTimeline":[],"stateRevision":2},"session":{"createdAt":1796623696725,"mode":"build","model":{"providerId":"account:zai-individual-coding-plan","modelId":"GLM-5.3"},"traceId":"9d381f40-5aab-48cd-ba88-a575e033524a","sessionId":"smoke-zai-1796623696689224000","sessionKind":"interactive","status":"idle","target":null,"title":"","updatedAt":1796623696725,"workspace":{"workspacePath":"/fixture/workspace","workspaceKey":"/fixture/workspace"}},"settings":{"mode":{"current":"build"},"model":{"available":[{"ref":{"providerId":"account:zai-individual-coding-plan","modelId":"GLM-5.3"},"label":"GLM-5.3","providerLabel":"Z.AI Individual Coding Plan","contextWindow":200000,"maxOutputTokens":128000,"reasoning":{"levels":[{"value":"low","label":"low"},{"value":"high","label":"high"},{"value":"max","label":"max"}],"defaultLevel":"max"},"properties":{"inputFormat":{"supportsText":true,"supportsImage":true,"supportsVideo":false,"supportsAudio":false,"supportsPdf":false},"outputFormat":{"supportsText":true}}}],"current":{"providerId":"account:zai-individual-coding-plan","modelId":"GLM-5.3","options":{"reasoningLevel":"high"}},"lastUsed":{"providerId":"account:zai-individual-coding-plan","modelId":"GLM-5.3"}},"permission":{"mode":"build"},"thoughtLevel":{"available":[{"label":"low","value":"low"},{"label":"high","value":"high"},{"label":"max","value":"max"}],"current":"high","enabled":true}},"slashCommands":[{"description":"Show or set the current session goal.","inputHint":"/goal [pause|resume|clear|replace <objective>|<objective>]","name":"goal","source":"builtin"},{"description":"Compact the current conversation with optional instructions.","inputHint":"/compact [instructions]","name":"compact","source":"builtin"},{"description":"Create or update workspace AGENTS.md instructions.","inputHint":"/init [notes]","name":"init","source":"builtin"}],"todos":[],"todoGroups":[]}}}`,
  sendRequest: {
    id: 6,
    method: "session/send",
    params: {
      sessionId: "smoke-zai-1796623696689224000",
      modelSelection: {
        providerId: "account:zai-individual-coding-plan",
        modelId: "GLM-5.3",
        options: { reasoningLevel: "high" },
      },
      content: "offline authentication fixture",
      inputId: "input-zai",
    },
  } as const,
  sendPreferences: String.raw`{"id":"server-2","method":"session/requestRuntimePreferences","params":{"sessionId":"smoke-zai-1796623696689224000","scope":"user-execution"}}`,
  state: String.raw`{"method":"state.updated","params":{"patch":{"status":"running"},"reason":"prompt_started","revision":3,"scope":"session","sessionId":"smoke-zai-1796623696689224000","type":"state.updated","workspace":{"workspacePath":"/fixture/workspace","workspaceKey":"/fixture/workspace"}}}`,
  accepted: String.raw`{"id":6,"result":{"accepted":true,"sessionId":"smoke-zai-1796623696689224000","stateRevision":3}}`,
  readLanguage: String.raw`{"id":"server-3","method":"session/readReplyLanguage","params":{"sessionId":"smoke-zai-1796623696689224000"},"trace":{"traceId":"9d381f40-5aab-48cd-ba88-a575e033524a","spanId":"ebbc0320-16a4-46","parentId":"6ee3eb5e-90cb-44"}}`,
  headers: String.raw`{"id":"server-4","method":"interaction/requestProviderRuntimeHeaders","params":{"requestId":"smoke-zai-1796623696689224000:provider-runtime-headers:97aa62ce-e1fa-4a48-bf36-e752adc9dbb3","sessionId":"smoke-zai-1796623696689224000","turnId":"turn_545fdbc1-0172-41b5-8bda-bcec54d074b6","workspace":{"workspacePath":"/fixture/workspace","workspaceKey":"/fixture/workspace"},"modelSelection":{"providerId":"account:zai-individual-coding-plan","modelId":"GLM-5.3"},"providerId":"account:zai-individual-coding-plan","accountAccess":{"type":"zhipu-account","accountType":"zai","mode":"individual-coding-plan","entitled":true},"reason":"model-request"},"trace":{"traceId":"9d381f40-5aab-48cd-ba88-a575e033524a","spanId":"fd369228-c35f-49","parentId":"ebbc0320-16a4-46"}}`,
  text: String.raw`{"method":"session/event","params":{"deliveryKind":"desktop-continuous","eventId":"5f5e92bd-7c7b-45a3-bca7-fbedcf3feb1f","payload":{"assistantMessageId":"msg_mxcvd0mw_00768746-f0e3-4dbe-af5c-f82f10809566","delta":"Offline fixture response.","done":false,"kind":"text_delta"},"seq":9,"sessionId":"smoke-zai-1796623696689224000","timestamp":1796623696804,"traceId":"9d381f40-5aab-48cd-ba88-a575e033524a","turnId":"turn_545fdbc1-0172-41b5-8bda-bcec54d074b6","type":"model.streaming"}}`,
  completed: String.raw`{"method":"session/event","params":{"deliveryKind":"desktop-continuous","eventId":"ca32df78-3b39-4772-bc09-d0aef8498d8d","payload":{"response":"Offline fixture response.","tokenCount":9,"usage":{"source":"provider","modelRequestCount":1,"inputTokens":4,"outputTokens":5,"totalTokens":9,"cacheReadTokens":0,"cacheWriteTokens":0,"reasoningTokens":0,"webFetchRequests":0,"webSearchRequests":0},"toolCallCount":0,"historyRoundCount":1,"duration":73,"resultType":"success","cacheStats":{"totalMessages":9,"cachedMessages":3,"lastCacheHit":false},"inputId":"input-zai"},"seq":12,"sessionId":"smoke-zai-1796623696689224000","timestamp":1796623696811,"traceId":"9d381f40-5aab-48cd-ba88-a575e033524a","turnId":"turn_545fdbc1-0172-41b5-8bda-bcec54d074b6","type":"turn.completed"}}`,
  failed: String.raw`{"method":"session/event","params":{"deliveryKind":"desktop-continuous","eventId":"3be57c20-98d3-4fad-accf-9a574c1c806b","payload":{"error":{"type":"unknown_error","attribution":{"source":"provider","reason":"rate_limited","errorPhase":"stream","exceptionKind":"provider_business","providerId":"account:bigmodel-individual-coding-plan","modelId":"GLM-5.3","providerKind":"anthropic","transport":"sse","statusCode":429,"providerErrorCode":"1308","retryable":false,"highspeedCardId":null},"code":"1308","message":"Fixture 5-hour usage limit","detail":"Turn execution failed\nprovider=account:bigmodel-individual-coding-plan provider_code=1308 model=GLM-5.3 request=c07afb77-85be-413b-ae64-1e1493e999cc reason=rate_limited status=429 retryable=false","underlyingErrorMessage":"Fixture 5-hour usage limit","stack":"Error: Turn execution failed\n    at createCoreError (/fixture/zcode.cjs:130:2875)\n    at createTurnFailureError (/fixture/zcode.cjs:2507:11963)\n    at /fixture/zcode.cjs:14863:5727\n    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)\n    at async AgentRuntime.runRuntimeCommand (/fixture/zcode.cjs:14812:30747)\n    at async AgentRuntime.drainRuntimeCommandQueue (/fixture/zcode.cjs:14812:28029)"},"turnPhase":"processing_input","inputId":"input-bigmodel"},"seq":7,"sessionId":"smoke-bigmodel-1796623696830492000","timestamp":1796623696866,"traceId":"61ee6c21-b8c4-4d59-9e16-578ff8fe49fe","turnId":"turn_f7c09b7b-22e9-4b78-9fdc-5f56b98a41b9","type":"turn.failed"}}`,
  scheduled: String.raw`{"method":"session/event","params":{"deliveryKind":"desktop-continuous","eventId":"03165bdc-96c2-4b13-97a9-8587d1fb23d9","payload":{"toolCallId":"fixture_questions","assistantMessageId":"msg_mxcvd0rx_e690b414-8d72-4415-9fb1-ece1e5b26a13","toolName":"AskUserQuestion","dependencies":[],"parallelGroupIndex":0,"canRunParallel":true,"schedule":{"parallelGroups":[["fixture_questions"]],"executionOrder":["fixture_questions"]},"kind":"scheduled","inputByteLength":348,"inputOmitted":true,"inputRef":"model_stream"},"seq":12,"sessionId":"smoke-None-1796623696919132000","timestamp":1796623696948,"traceId":"37fba782-04a2-4522-bd56-0f72c5d1b291","turnId":"turn_8eb96cf6-ece3-46cf-b002-177b04aad5ba","type":"tool.updated"}}`,
  question: String.raw`{"id":"server-16","method":"interaction/requestUserInput","params":{"input":{"questions":[{"question":"Which fixture?","header":"Fixture","options":[{"label":"A","description":"First option"},{"label":"B","description":"Second option"}],"multiSelect":false},{"question":"Which labels?","header":"Labels","options":[{"label":"A","description":"First option"},{"label":"B","description":"Second option"}],"multiSelect":true}]},"prompt":"Tool AskUserQuestion requires user interaction","questions":[{"header":"Fixture","multiSelect":false,"options":[{"description":"First option","label":"A","value":"A"},{"description":"Second option","label":"B","value":"B"}],"question":"Which fixture?"},{"header":"Labels","multiSelect":true,"options":[{"description":"First option","label":"A","value":"A"},{"description":"Second option","label":"B","value":"B"}],"question":"Which labels?"}],"requestId":"perm_6691a613-b081-4ed6-8b86-90a17b651e56","schema":{"toolName":"AskUserQuestion"},"sessionId":"smoke-None-1796623696919132000","toolCallId":"fixture_questions","toolName":"AskUserQuestion","turnId":"turn_8eb96cf6-ece3-46cf-b002-177b04aad5ba"}}`,
  answer: String.raw`{"id":"server-16","result":{"action":"accept","content":{"answers":{"Which fixture?":"A","Which labels?":["A","B"]}}}}`,
  toolResult: String.raw`{"method":"session/event","params":{"deliveryKind":"desktop-continuous","eventId":"e576a73d-16e2-4c1f-b0e1-9e7a45b25ce4","payload":{"toolCallId":"fixture_questions","result":{"success":true,"content":"User has answered your questions: \"Which fixture?\"=\"A\", \"Which labels?\"=\"A, B\". You can now continue with the user's answers in mind.","perf":{"totalMs":4,"permissionWaitMs":2},"truncated":false,"originalBytes":133,"returnedBytes":133,"budgetStrategy":"truncate"},"duration":1,"kind":"result"},"seq":16,"sessionId":"smoke-None-1796623696919132000","timestamp":1796623696954,"traceId":"37fba782-04a2-4522-bd56-0f72c5d1b291","turnId":"turn_8eb96cf6-ece3-46cf-b002-177b04aad5ba","type":"tool.updated"}}`,
};

it.effect(
  "replays create and send while answering worker requests before their acknowledgements",
  () =>
    Effect.gen(function* () {
      const startedHeaders = yield* Deferred.make<void>();
      const releaseHeaders = yield* Deferred.make<void>();
      const worker = yield* harness({
        onRequestProviderRuntimeHeaders: (params) =>
          Effect.gen(function* () {
            expect(params.accountAccess?.accountType).toBe("zai");
            expect(params.modelSelection.modelId).toBe("GLM-5.3");
            yield* Deferred.succeed(startedHeaders, undefined);
            yield* Deferred.await(releaseHeaders);
            return { headersApplied: true as const, requestAuth: { apiKey: "fixture-pat" } };
          }),
      });
      const { connection } = worker;
      const caps = yield* connection.runtimeCapabilities().pipe(Effect.forkChild);
      expect(yield* worker.take).toEqual({ id: 1, method: "runtime/capabilities", params: {} });
      yield* worker.replay(captured.capabilities);
      expect(yield* Fiber.join(caps)).toMatchObject({
        sessionWorkspaceRouting: true,
        historyFirst: true,
      });
      const account = yield* connection
        .updateAccountConfig(captured.accountRequest.params)
        .pipe(Effect.forkChild);
      expect(yield* worker.take).toEqual(captured.accountRequest);
      yield* worker.replay(captured.accountReply);
      expect(yield* Fiber.join(account)).toEqual({
        receivedRevision: "smoke-zai",
        providerCount: 2,
        status: "received",
      });
      const again = yield* connection
        .updateAccountConfig(captured.accountRequest.params)
        .pipe(Effect.forkChild);
      expect(yield* worker.take).toMatchObject({ id: 3, method: "provider/updateAccountConfig" });
      yield* worker.push({
        id: 3,
        result: { receivedRevision: "smoke-zai", providerCount: 2, status: "unchanged" },
      });
      expect((yield* Fiber.join(again)).status).toBe("unchanged");

      const create = yield* connection
        .createSession(captured.createRequest.params)
        .pipe(Effect.forkChild);
      expect(yield* worker.take).toEqual(captured.createRequest);
      yield* worker.replay(captured.preferences);
      const preferences = {
        nativeSearchEnhancementsEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
      };
      expect(yield* worker.take).toEqual({ id: "server-1", result: preferences });
      yield* worker.replay(captured.created);
      const full = yield* Fiber.join(create);
      expect(full.settings.model.available.map((row) => row.ref)).toEqual(
        ["account:zai-individual-coding-plan", "smoke-zai", "smoke-bigmodel"].flatMap(
          (providerId) => ["GLM-5.3", "GLM-5.3-Flash"].map((modelId) => ({ providerId, modelId })),
        ),
      );
      expect(
        full.settings.model.available[0]?.reasoning?.levels.map((level) => level.value),
      ).toEqual(["low", "high", "max"]);
      const subscribe = yield* connection
        .subscribeSession(captured.subscribeRequest.params)
        .pipe(Effect.forkChild);
      expect(yield* worker.take).toEqual(captured.subscribeRequest);
      yield* worker.replay(captured.subscribed);
      const sub = yield* Fiber.join(subscribe);
      expect(sub.events).toEqual([]);
      expect(sub.snapshot?.settings.model.available).toMatchObject([
        { ref: full.settings.model.available[0]?.ref, contextWindow: 200_000 },
      ]);
      expect(full.settings.model.available[0]?.contextWindow).toBe(1_000_000);
      expect(
        (["create", "resume", "subscribe", "setter"] as const).map(isZCodeModelOptionListComplete),
      ).toEqual([true, true, false, false]);

      const send = yield* connection
        .sendMessage(captured.sendRequest.params)
        .pipe(Effect.forkChild);
      expect(yield* worker.take).toEqual(captured.sendRequest);
      yield* worker.replay(captured.sendPreferences);
      expect(yield* worker.take).toEqual({ id: "server-2", result: preferences });
      // Delay the captured send ACK until the host has answered the credential callback.
      yield* worker.replay(captured.headers);
      yield* Deferred.await(startedHeaders);
      yield* worker.replay(captured.readLanguage);
      expect(yield* worker.take).toEqual({ id: "server-3", result: { language: null } });
      // Call IDs belong to their direction, even when they collide with an outgoing send.
      yield* worker.push({ id: 6, method: "new/hostFeature" });
      expect(yield* worker.take).toEqual({
        id: 6,
        error: { code: -32601, message: "Method not supported by host" },
      });
      yield* Deferred.succeed(releaseHeaders, undefined);
      expect(yield* worker.take).toEqual({
        id: "server-4",
        result: { headersApplied: true, requestAuth: { apiKey: "fixture-pat" } },
      });
      yield* worker.replay(captured.accepted);
      expect(yield* Fiber.join(send)).toEqual({
        sessionId: captured.sendRequest.params.sessionId,
        stateRevision: 3,
        accepted: true,
      });
    }),
);

it.effect(
  "decodes captured notifications across chunk boundaries and preserves two-question answers",
  () =>
    Effect.gen(function* () {
      const request = yield* Deferred.make<ZCodeUserInputRequestParams>();
      const worker = yield* harness({
        onRequestUserInput: (params) =>
          Deferred.succeed(request, params).pipe(
            Effect.as(
              buildUserInputAcceptReply(params, {
                "Which fixture?": "A",
                "Which labels?": ["A", "B"],
              }),
            ),
          ),
      });
      yield* worker.replay(captured.question);
      expect(yield* worker.take).toEqual(decodeFrame(captured.answer));
      const params = yield* Deferred.await(request);
      expect(params.questions?.map((q) => [q.question, q.multiSelect])).toEqual([
        ["Which fixture?", false],
        ["Which labels?", true],
      ]);
      expect(isPlanApprovalRequest(params)).toBe(false);
      expect(buildUserInputAcceptReply(params, {})).toEqual({
        action: "accept",
        content: { answers: {} },
      });
      expect(
        buildUserInputAcceptReply(params, { Fixture: "wrong key", "Which labels?": ["A", "B"] }),
      ).toEqual({
        action: "accept",
        content: { answers: { "Which labels?": ["A", "B"] } },
      });

      // The release fixture contains text and tool deltas; section 6 defines the reasoning_delta variant.
      const reasoning = captured.text
        .replace('"kind":"text_delta"', '"kind":"reasoning_delta"')
        .replace("Offline fixture response.", "思考");
      const transcript =
        [
          captured.state,
          captured.text,
          reasoning,
          captured.scheduled,
          captured.toolResult,
          captured.completed,
          captured.failed,
        ].join("\r\n") + "\n";
      const encoded = bytes.encode(transcript);
      const split = encoded.indexOf(bytes.encode("思")[0]!) + 1;
      yield* Queue.offer(worker.stdout, encoded.subarray(0, split));
      yield* Queue.offer(worker.stdout, encoded.subarray(split));
      const notifications = yield* worker.connection.notifications.pipe(
        Stream.take(7),
        Stream.runCollect,
      );
      expect(notifications.map((n) => n.method)).toEqual([
        "state.updated",
        ...Array<string>(6).fill("session/event"),
      ]);
      const events = notifications.flatMap((n) =>
        !("unrecognized" in n) && n.method === "session/event" ? [n.params] : [],
      );
      expect(events.map((e) => e.type)).toEqual([
        "model.streaming",
        "model.streaming",
        "tool.updated",
        "tool.updated",
        "turn.completed",
        "turn.failed",
      ]);
      expect(events.map((e) => e.payload)).toMatchObject([
        { kind: "text_delta", delta: "Offline fixture response." },
        { kind: "reasoning_delta", delta: "思考" },
        { kind: "scheduled", inputOmitted: true, inputRef: "model_stream" },
        { kind: "result", result: { success: true } },
        { resultType: "success", tokenCount: 9 },
        {
          turnPhase: "processing_input",
          error: { attribution: { providerErrorCode: "1308", statusCode: 429, retryable: false } },
        },
      ]);
    }),
);

it("uses the plan schema marker and the exact plan approval wire responses", () => {
  const params = { requestId: "p", sessionId: "s", toolName: "ExitPlanMode" };
  expect(isPlanApprovalRequest(params)).toBe(false);
  expect(isPlanApprovalRequest({ ...params, schema: { interaction: "plan_approval" } })).toBe(true);
  expect(buildPlanApprovalReply("approve")).toEqual({
    action: "accept",
    content: { answer: "approve" },
  });
  expect(buildPlanApprovalReply("feedback", "Add regression coverage first.")).toEqual({
    action: "accept",
    content: { answer: "Add regression coverage first." },
  });
  expect(buildPlanApprovalReply("decline")).toEqual({ action: "decline" });
});

const permission = {
  sessionId: "s",
  requestId: "p",
  toolCallId: "edit",
  toolName: "Edit",
  reason: "Edit a file",
  input: {},
  riskLevel: "medium",
  options: [
    {
      optionId: "allow_project",
      kind: "allow_always",
      name: "Always allow",
      response: {
        decision: "allow",
        permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "Edit" }] }],
      },
    },
  ],
} as const;

it.effect(
  "deduplicates reannounced approvals and questions and settles their latest protocol IDs",
  () =>
    Effect.gen(function* () {
      const seen: Array<string | number> = [];
      const worker = yield* harness({
        onRequestPermission: (_, id) =>
          Effect.sync(() => {
            seen.push(id);
            return null;
          }),
        onRequestUserInput: (_, id) =>
          Effect.sync(() => {
            seen.push(id);
            return null;
          }),
      });
      const question = decodeFrame(captured.question);
      for (const [id, method, params] of [
        [101, "interaction/requestPermission", permission],
        ["first", "interaction/requestUserInput", question.params],
        ["second", "interaction/requestPermission", permission],
        [102, "interaction/requestUserInput", question.params],
        ["latest", "interaction/requestPermission", permission],
        [103, "interaction/requestUserInput", question.params],
      ] as const)
        yield* worker.push({ id, method, params });
      yield* worker.push({ id: "barrier", method: "unsupported" });
      expect(yield* worker.take).toMatchObject({ id: "barrier", error: { code: -32601 } });
      expect(
        yield* Effect.flip(worker.connection.replyToReverseRequest(101, undefined)),
      ).toMatchObject({ code: -32602 });
      yield* worker.connection.replyToReverseRequest(101, permission.options[0].response);
      expect(yield* worker.take).toEqual({ id: "latest", result: permission.options[0].response });
      yield* worker.connection.errorReverseRequest("first", -32000, "Cancelled", {
        reason: "stop",
      });
      expect(yield* worker.take).toEqual({
        id: 103,
        error: { code: -32000, message: "Cancelled", data: { reason: "stop" } },
      });
      expect(seen).toEqual([101, "first"]);
      expect(yield* Effect.flip(worker.connection.replyReverseRequest(101, {}))).toMatchObject({
        operation: "reply",
      });
    }),
);

it.effect(
  "preserves worker RPC errors, rejects malformed responses and answers malformed reverse calls",
  () =>
    Effect.gen(function* () {
      const authError = { code: -32033, message: "project_token_timeout" };
      const worker = yield* harness({
        onRequestProviderRuntimeHeaders: () => Effect.fail(authError),
      });
      yield* worker.replay(captured.headers);
      expect(yield* worker.take).toEqual({ id: "server-4", error: authError });
      const fork = yield* worker.connection
        .forkSession({ sessionId: "s" })
        .pipe(Effect.flip, Effect.forkChild);
      const frame = yield* worker.take;
      const error = {
        code: -32603,
        message: "No checkpoint",
        data: { target: "latestCheckpoint" },
      };
      yield* worker.push({ id: frame.id, error });
      expect(yield* Fiber.join(fork)).toMatchObject({
        operation: "session/fork",
        code: -32603,
        cause: error,
      });
      const send = yield* worker.connection
        .sendMessage({ sessionId: "s", content: "hello" })
        .pipe(Effect.flip, Effect.forkChild);
      const sent = yield* worker.take;
      yield* worker.push({ id: sent.id, result: { accepted: false } });
      expect(yield* Fiber.join(send)).toMatchObject({ operation: "session/send" });
      yield* worker.push({ id: 3, method: "interaction/requestPermission", params: {} });
      expect(yield* worker.take).toEqual({
        id: 3,
        error: { code: -32602, message: "Invalid reverse request parameters" },
      });
    }),
);

it.effect("cancels a pending runtime header lookup without sending a late credential", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const worker = yield* harness({
      onRequestProviderRuntimeHeaders: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
    });
    yield* worker.replay(captured.headers);
    yield* Deferred.await(started);
    yield* worker.push({
      method: "interaction/providerRuntimeHeadersCancelled",
      params: {
        requestId:
          "smoke-zai-1796623696689224000:provider-runtime-headers:97aa62ce-e1fa-4a48-bf36-e752adc9dbb3",
        sessionId: captured.createRequest.params.sessionId,
        workspace: captured.createRequest.params.workspace,
      },
    });
    yield* Deferred.await(interrupted);
    expect(
      yield* worker.connection.notifications.pipe(Stream.take(1), Stream.runCollect),
    ).toMatchObject([{ method: "interaction/providerRuntimeHeadersCancelled" }]);
    expect(
      yield* Effect.flip(
        worker.connection.replyReverseRequest("server-4", { headersApplied: true }),
      ),
    ).toMatchObject({ operation: "reply" });
  }),
);

it.effect(
  "drains final stdout, settles outstanding calls and reports a bounded stderr tail on exit",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const worker = yield* harness({
        onRequestPermission: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
      });
      const a = yield* worker.connection.runtimeCapabilities().pipe(Effect.forkChild);
      const first = yield* worker.take;
      const b = yield* worker.connection
        .refreshRegistry("refresh")
        .pipe(Effect.flip, Effect.forkChild);
      yield* worker.take;
      yield* worker.push({
        id: "reverse",
        method: "interaction/requestPermission",
        params: permission,
      });
      yield* Deferred.await(started);
      yield* Queue.offer(
        worker.stderr,
        bytes.encode("old prefix" + "X".repeat(5000) + "last diagnostic"),
      );
      yield* worker.push({ id: first.id, result: { historyFirst: true } });
      yield* worker.crash(17);
      expect(yield* Fiber.join(a)).toEqual({ historyFirst: true });
      const error = yield* Fiber.join(b);
      expect(error).toMatchObject({
        operation: "exit",
        exitCode: 17,
        cause: { stderrTail: "X".repeat(4096 - 15) + "last diagnostic" },
      });
      expect(yield* worker.connection.notifications.pipe(Stream.runCollect)).toEqual([
        { method: "process/exit", params: { exitCode: 17 } },
      ]);
      yield* Deferred.await(interrupted);
      expect(yield* Effect.flip(worker.connection.replyReverseRequest("reverse", {}))).toBe(error);
      expect(yield* Effect.flip(worker.connection.runtimeCapabilities())).toBe(error);
    }),
);

it.effect("ends stdin once on concurrent close and escalates only if the worker ignores EOF", () =>
  Effect.gen(function* () {
    for (const exitsOnEof of [true, false]) {
      const worker = yield* harness({}, exitsOnEof);
      const pending = yield* worker.connection.stopSession("s").pipe(Effect.flip, Effect.forkChild);
      yield* worker.take;
      const closing = yield* Effect.all([worker.connection.close, worker.connection.close], {
        concurrency: 2,
      }).pipe(Effect.forkChild);
      yield* Deferred.await(worker.eof);
      expect(yield* Fiber.join(pending)).toMatchObject({ operation: "close" });
      if (!exitsOnEof) yield* TestClock.adjust("500 millis");
      yield* Fiber.join(closing);
      expect(yield* Deferred.isDone(worker.killed)).toBe(!exitsOnEof);
      expect(yield* worker.connection.notifications.pipe(Stream.runCollect)).toEqual([]);
    }
  }),
);

it.effect(
  "routes out-of-order responses by ID and keeps pending calls alive across idle periods",
  () =>
    Effect.gen(function* () {
      const worker = yield* harness();
      const first = yield* worker.connection
        .refreshRegistry("updated settings")
        .pipe(Effect.forkChild);
      const refresh = yield* worker.take;
      const second = yield* worker.connection
        .closeSession({ sessionId: "s", expectedPersistence: "deferred" })
        .pipe(Effect.forkChild);
      const close = yield* worker.take;
      expect(refresh).toMatchObject({
        method: "provider/refreshRegistry",
        params: { reason: "updated settings" },
      });
      expect(close).toMatchObject({
        method: "session/close",
        params: { sessionId: "s", expectedPersistence: "deferred" },
      });
      yield* TestClock.adjust("10 seconds");
      yield* worker.push({ id: close.id, result: { closed: false } });
      expect(yield* Fiber.join(second)).toEqual({ closed: false });
      yield* worker.push({ id: refresh.id, result: { refreshed: true } });
      expect(yield* Fiber.join(first)).toEqual({ refreshed: true });
    }),
);

it.effect("rejects a JSON-RPC envelope and closes the connection when its owning scope ends", () =>
  Effect.gen(function* () {
    const worker = yield* harness();
    const call = yield* worker.connection.runtimeCapabilities().pipe(Effect.flip, Effect.forkChild);
    const sent = yield* worker.take;
    yield* worker.push({ id: sent.id, jsonrpc: "2.0", result: {} });
    expect(yield* Fiber.join(call)).toMatchObject({ operation: "decode" });
    const owned = yield* Effect.scoped(harness());
    expect(yield* Deferred.isDone(owned.eof)).toBe(true);
    expect(yield* Effect.flip(owned.connection.runtimeCapabilities())).toMatchObject({
      operation: "close",
    });
  }),
);

it.effect("skips non-JSON diagnostic lines on stdout and tags result-shape mismatches", () =>
  Effect.gen(function* () {
    const worker = yield* harness();
    yield* worker.replay("[warn] stray stdout log line");
    yield* worker.replay("not valid json {");
    const call = yield* worker.connection.refreshRegistry("check").pipe(Effect.forkChild);
    const sent = yield* worker.take;
    yield* worker.push({ id: sent.id, result: { refreshed: true } });
    expect(yield* Fiber.join(call)).toEqual({ refreshed: true });

    const bad = yield* worker.connection.refreshRegistry("bad").pipe(Effect.flip, Effect.forkChild);
    const sentBad = yield* worker.take;
    yield* worker.push({ id: sentBad.id, result: { wrong: true } });
    expect(yield* Fiber.join(bad)).toMatchObject({
      operation: "provider/refreshRegistry",
      reason: "invalid_result",
    });
  }),
);

it.effect("closing one session cancels only that session's approvals", () =>
  Effect.gen(function* () {
    const worker = yield* harness();
    for (const sessionId of ["one", "two"]) {
      yield* worker.push({
        id: sessionId,
        method: "interaction/requestPermission",
        params: { ...permission, sessionId },
      });
    }
    const closed = yield* worker.connection
      .closeSession({ sessionId: "one" })
      .pipe(Effect.forkChild);
    const frame = yield* worker.take;
    yield* worker.push({ id: frame.id, result: { closed: true } });
    yield* Fiber.join(closed);
    expect(
      yield* Effect.flip(
        worker.connection.replyReverseRequest("one", permission.options[0].response),
      ),
    ).toMatchObject({ operation: "reply" });
    yield* worker.connection.replyReverseRequest("two", permission.options[0].response);
    expect(yield* worker.take).toEqual({ id: "two", result: permission.options[0].response });
  }),
);
