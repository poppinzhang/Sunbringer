import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import * as ManagedRuntime from "effect/ManagedRuntime";

import { DpopProof } from "@t3tools/client-runtime/dpop";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";

import { tailnetTransferSignal, withTailnetTransfer } from "../connection/tailnet-listeners";
import * as Dpop from "../connection/dpop";
import * as NativeWebSocket from "../native/nativeWebSocket";
import * as Persistence from "../persistence/layer";
import { disposeOnFoundationReplace, type FoundationHotModule } from "./foundation-fast-refresh";
import { liveFetch } from "./liveFetch";
import { isProtectedDataAvailableSync, whenProtectedDataAvailable } from "./protectedData";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

const layerHttpClient = layerRemoteHttpClient((input, init) => {
  const request = typeof input === "object" && "url" in input ? input : undefined;
  return withTailnetTransfer(
    request?.url ?? String(input),
    init?.signal ?? request?.signal,
    (signal, embedded) => liveFetch(input, embedded ? { ...init, signal } : init),
  );
});

const layerWebSocket = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.map(Socket.WebSocketConstructor, (create) => (url, options) => {
    const lifetime = tailnetTransferSignal(url);
    const socket = create(url, options);
    if (lifetime && socket.readyState === 0) {
      // A queued upgrade still carries its ticket. An established connection stays on its peer.
      const cancel = () => socket.close();
      const detach = () => {
        lifetime.removeEventListener("abort", cancel);
        socket.removeEventListener("open", detach);
        socket.removeEventListener("close", detach);
      };
      lifetime.addEventListener("abort", cancel, { once: true });
      socket.addEventListener("open", detach);
      socket.addEventListener("close", detach);
    }
    return socket;
  }),
).pipe(Layer.provide(NativeWebSocket.layer));

const layerDpopSigner = DpopProof.layerSigner({
  keyStore: "expo-secure-store",
  loadOrCreateKey: Dpop.loadOrCreateProofKey(),
});

type RuntimeLayerSource =
  | typeof layerDpopSigner
  | typeof NativeWebSocket.layer
  | typeof Dpop.layer
  | typeof layerHttpClient
  | typeof Persistence.layer;

const layerRuntime = Layer.merge(layerDpopSigner, layerWebSocket).pipe(
  Layer.provideMerge(Dpop.layer),
  Layer.provideMerge(layerHttpClient),
  Layer.provideMerge(Persistence.layer),
  // These layers read the keychain and the database while they build, and a
  // failed build is kept for the life of the process.
  Layer.provide(
    Layer.effectDiscard(
      Effect.suspend(() =>
        isProtectedDataAvailableSync() ? Effect.void : Effect.promise(whenProtectedDataAvailable),
      ),
    ),
  ),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () =>
  runtime.dispose(),
);
