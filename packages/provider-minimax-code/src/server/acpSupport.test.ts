import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Acp from "effect-acp/compat";
import { miniMaxFlavor } from "./adapter.ts";
import { permissionMode, sessionModels } from "./acpSupport.ts";

const policy = { runtimeMode: "approval-required", interactionMode: "default", cwd: null } as const;
const config: Acp.SessionConfigOption[] = [
  {
    id: "model",
    category: "model",
    type: "select",
    name: "Model",
    currentValue: "m:minimax:test:u",
    options: [{ value: "m:minimax:test:u", name: "Test" }],
  },
  {
    id: "thinkingEffort",
    category: "thought_level",
    type: "select",
    name: "Effort",
    currentValue: "low",
    options: [{ value: "low", name: "Low" }],
  },
  {
    id: "permissionMode",
    category: "_permission",
    type: "select",
    name: "Permissions",
    currentValue: "default",
    options: [{ value: "bypassPermissions", name: "Full" }],
  },
];

it("uses the CLI permission policy and offers only the active model's advertised efforts", () => {
  expect(permissionMode(policy)).toBe("default");
  expect(permissionMode({ ...policy, runtimeMode: "auto" })).toBe("auto");
  expect(permissionMode({ ...policy, runtimeMode: "full-access" })).toBe("bypassPermissions");
  expect(
    permissionMode({ ...policy, runtimeMode: "full-access", sandboxPolicy: { type: "readOnly" } }),
  ).toBe("default");
  expect(sessionModels(config, [])?.[0]).toMatchObject({
    slug: "m:minimax:test:u",
    capabilities: { optionDescriptors: [{ id: "thinkingEffort", role: "reasoning" }] },
  });
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("MiniMax ACP", (it) => {
  it.effect(
    "starts mcode acp, selects key auth for its region, sends MCP and images, and enforces the original cwd on resume",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped();
        const movedCwd = yield* fs.makeTempDirectoryScoped();
        const executable = writeFakeCli({
          directory: cwd,
          name: "mcode",
          source: `
      import {createInterface} from "node:readline";
      import assert from "node:assert/strict";
      import {realpathSync} from "node:fs";
      assert.deepEqual(process.argv.slice(2),["acp"]);
      let authenticated = false;
      for await (const line of createInterface({input:process.stdin})) {
        const {id,method,params} = JSON.parse(line);
        if (id === undefined) continue;
        let result = {};
        switch (method) {
          case "initialize":
            assert.ok(params.clientCapabilities.plan);
            result={protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true},mcpCapabilities:{http:true},sessionCapabilities:{resume:{}}}};
            break;
          case "authenticate":
            assert.equal(params.methodId,"minimax-code-api-key-global");
            authenticated = true; break;
          case "session/new":
          case "session/resume":
            assert.ok(authenticated);
            if (method === "session/new") process.chdir(process.env.MOVED_CWD);
            else assert.equal(realpathSync(process.cwd()), realpathSync(process.env.MOVED_CWD));
            if (method === "session/resume" && params.cwd !== process.env.TEST_CWD) {
              console.log(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32602,message:"Session working directory does not match"}})); continue;
            }
            assert.equal(params.cwd, process.env.TEST_CWD);
            assert.equal(params.mcpServers[0].name,"sunbringer");
            assert.equal(params.additionalDirectories, undefined);
            result={sessionId:"s",configOptions:${JSON.stringify(config)}}; break;
          case "session/prompt":
            if(params.prompt[0].type === "text") {
              console.log(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32000,message:"Sign-in required"}})); continue;
            }
            assert.equal(params.prompt[0].type,"image");
            result={stopReason:"end_turn"};break;
          default: throw Error(method);
        }
        console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
      }
    `,
        });
        const auth: boolean[] = [];
        const models: string[] = [];
        const flavor = miniMaxFlavor({
          instanceId: ProviderInstanceId.make("minimaxCode"),
          executable,
          keyAuthentication: true,
          environment: {
            ...(yield* HostProcess.Environment),
            TEST_CWD: cwd,
            MOVED_CWD: movedCwd,
            MCODE_PROVIDER_API_KEY: "fixture",
            MAVIS_REGION: "en",
          },
          observeOptions: (options) =>
            Effect.sync(() => {
              models.push(...(sessionModels(options, [])?.map((x) => x.slug) ?? []));
            }),
          observeAuth: (ok) =>
            Effect.sync(() => {
              auth.push(ok);
            }),
        });
        const runtimeInput = {
          cwd,
          runtimePolicy: policy,
          mcpServers: [
            { type: "http", name: "sunbringer", url: "http://127.0.0.1:1/mcp", headers: [] },
          ],
          extraRoots: ["/extra"],
          clientCapabilities: {},
          clientInfo: { name: "test", version: "1.0" },
          protocolLogging: {},
          onTermination: () => Effect.void,
        } as const;
        const runtime = yield* flavor.makeRuntime(runtimeInput);
        const started = yield* runtime.start();
        yield* runtime.resumeSession(started.sessionId);
        expect(models).toEqual(["m:minimax:test:u", "m:minimax:test:u"]);
        yield* runtime.prompt({ prompt: [{ type: "image", data: "AA==", mimeType: "image/png" }] });
        const error = yield* Effect.flip(
          runtime.prompt({ prompt: [{ type: "text", text: "expire" }] }),
        );
        expect(flavor.requiresSignIn?.(error)).toBe(false);
        expect(auth).toEqual([true, false]);
        const moved = yield* flavor.makeRuntime({
          ...runtimeInput,
          cwd: movedCwd,
          resumeSessionId: started.sessionId,
        });
        expect(yield* Effect.flip(moved.start())).toMatchObject({ code: -32602 });
      }),
  );
});
