import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  type ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import { GLM_ZCODE_DRIVER_KIND, GlmZcodeDriver } from "../server.ts";

const services = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
);
it.effect(
  "stamps instance and home identities, exposes auth and reset, and reports the disabled state",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const instanceId = ProviderInstanceId.make("my-zcode");
      const config = GlmZcodeDriver.defaultConfig();
      expect(config.enabled).toBe(false);
      const create = (
        enabled: boolean,
        homePath = "",
        environment: ResolvedProviderInstanceEnvironment = [],
      ) =>
        GlmZcodeDriver.create({
          instanceId,
          enabled,
          displayName: "My GLM",
          accentColor: "#112233",
          environment,
          config: { ...config, binaryPath: home + "/uninstalled", homePath },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      const instance = yield* create(true);
      expect(instance.continuationIdentity).toEqual({
        driverKind: GLM_ZCODE_DRIVER_KIND,
        continuationKey: "glmZcode:instance:my-zcode",
      });
      expect(instance.auth).toBeDefined();
      expect(instance.consumeResetCredit).toBeTypeOf("function");
      expect((yield* Effect.flip(instance.consumeResetCredit!(undefined)))._tag).toBe(
        "ProviderDriverError",
      );
      const snapshot = yield* instance.snapshot.refresh;
      expect(snapshot).toMatchObject({
        instanceId,
        displayName: "My GLM",
        driver: GLM_ZCODE_DRIVER_KIND,
        accentColor: "#112233",
        enabled: true,
        installed: false,
        supportsTextGeneration: false,
      });
      expect(instance.orchestrationAdapter).toMatchObject({
        instanceId,
        driver: GLM_ZCODE_DRIVER_KIND,
      });
      expect(
        (yield* instance.orchestrationAdapter.getCapabilities()).runtimePolicy.enforcement,
      ).toBe("native");
      expect(
        (yield* Effect.flip(
          instance.textGeneration.generateThreadTitle({
            cwd: home,
            message: "test",
            modelSelection: { instanceId, model: "default" },
          }),
        ))._tag,
      ).toBe("TextGenerationError");
      const disabled = yield* create(false, "~/shared");
      expect(disabled.continuationIdentity.continuationKey).toBe(
        "glmZcode:home:" + home + "/shared",
      );
      expect(disabled.auth).toBeUndefined();
      const managed = yield* create(false, "", [
        { name: "ZCODE_DATA_BASE_DIR", value: "~/shared", sensitive: false },
      ]);
      expect(managed.continuationIdentity).toEqual(disabled.continuationIdentity);
      expect(yield* disabled.snapshot.refresh).toMatchObject({
        status: "disabled",
        enabled: false,
        installed: false,
      });
    }).pipe(
      Effect.scoped,
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected HTTP request")),
      ),
      Effect.provide(services),
    ),
);
