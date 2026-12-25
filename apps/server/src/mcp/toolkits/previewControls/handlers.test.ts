import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../../../config.ts";
import * as Preview from "../../../preview/Manager.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as PreviewControlsHandlers from "./handlers.ts";
import { PreviewControlsToolkit } from "./tools.ts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

it.effect.each([
  { name: "project opt-in", globalAccess: false, projectAccess: true },
  { name: "project opt-out", globalAccess: true, projectAccess: false },
])("list and close respect the credential for a $name", ({ globalAccess, projectAccess }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("preview-controls-project");
    const threadId = ThreadId.make("preview-controls-thread");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      enableAgentBrowserAccess: globalAccess,
      projectSettingsOverrides: {
        [projectId]: { enableAgentBrowserAccess: projectAccess },
      },
    };
    const effective = resolveProjectSettings(settings, projectId).settings;
    const makeScope = (
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
    ): McpInvocationContext.McpInvocationScope => ({
      environmentId: EnvironmentId.make("preview-controls-environment"),
      requestNamespace: "preview-controls-provider-session",
      thread: {
        threadId,
        providerSessionId: "preview-controls-provider-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(capabilities),
      issuedAt: 0,
    });
    const manager = yield* Preview.make.pipe(
      Effect.provide(
        Layer.merge(
          ServerConfig.layerTest(process.cwd(), { prefix: "sunbringer-preview-controls-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          NodeCrypto.layer,
        ),
      ),
    );
    const tab = yield* manager.open({ threadId, url: "http://localhost:3000" });
    const layerBase = Layer.mergeAll(
      PreviewAutomationBroker.layer.pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
      Layer.succeed(Preview.PreviewManager, manager),
      McpToolAccessTestkit.liveThreadsLayer,
    );
    const toolkit = yield* PreviewControlsToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(PreviewControlsHandlers.layer).pipe(
          Layer.provide(layerBase),
        ),
      ),
    );
    const call = <Name extends keyof typeof PreviewControlsToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope(capabilities)),
        Effect.provide(layerBase),
      );

    const capabilities = effective.enableAgentBrowserAccess ? (["preview"] as const) : [];
    const listed = yield* call("sunbringer_preview_list", {}, capabilities);
    const closed = yield* call("sunbringer_preview_close", { tabId: tab.tabId }, capabilities);
    if (projectAccess) {
      expect(listed).toMatchObject({ sessions: [tab], nextCursor: null });
      expect(closed).toEqual({});
      expect((yield* manager.list({ threadId })).sessions).toEqual([]);
    } else {
      for (const result of [listed, closed]) {
        expect(result).toMatchObject({
          _tag: "PreviewAutomationUnavailableError",
          capability: "preview",
          threadId,
        });
      }
      expect((yield* manager.list({ threadId })).sessions).toEqual([tab]);
    }
  }),
);
