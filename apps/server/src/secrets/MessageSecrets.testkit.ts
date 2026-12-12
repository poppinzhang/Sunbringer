import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type ProjectId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MessageSecrets from "./MessageSecrets.ts";

/** A key shaped like a provider's, built here so no scanner reads this file as holding one. */
export const fakeApiKey = (seed = "a") =>
  ["sk", "proj", `${seed}1B2c3D4e5F6g7H8`.repeat(3)].join("-");

/** The real service over a real secret store in a temp directory; threads belong to `projects`. */
export const layerMessageSecrets = (options: {
  readonly protect: boolean;
  readonly projects?: Readonly<Record<string, ProjectId>>;
}) =>
  MessageSecrets.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ protectMessageSecrets: options.protect }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId: ThreadId) =>
            Effect.succeed(
              options.projects?.[threadId] === undefined
                ? null
                : ({ id: threadId, projectId: options.projects[threadId] } as never),
            ),
        }),
      ),
    ),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "sunbringer-message-secrets-" }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
