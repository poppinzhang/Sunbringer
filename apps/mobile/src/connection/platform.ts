import { ClientCapabilities, PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  OpenTailnetRoute,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import * as Clock from "effect/Clock";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import Constants from "expo-constants";
import * as Network from "expo-network";
import { AppState } from "react-native";

import { authClientMetadata } from "../lib/authClientMetadata";
import * as Runtime from "../lib/runtime";
import { mobileApplicationActiveWakeup } from "./app-state-wakeups";
import { appState } from "./background-activity";
import * as EnvironmentOwnedDataCleanup from "./environment-owned-data-cleanup";
import { createMobileNetworkState } from "./network-state";
import * as ConnectionStorage from "./storage";
import {
  backgroundTailnet,
  openTailnetRoute,
  resumeTailnet,
  startSavedTailnet,
  subscribeTailnetChanges,
} from "./tailnet";
import { whenProtectedDataAvailable } from "../lib/protectedData";

const mobileNetworkState = createMobileNetworkState({
  getNetworkState: () => Network.getNetworkStateAsync(),
  addNetworkStateListener: (listener) => Network.addNetworkStateListener(listener),
  addAppStateListener: (listener) => AppState.addEventListener("change", listener),
});

const layerConnectivity = mobileNetworkState.layerConnectivity;
const networkPathChanges = mobileNetworkState.networkPathChanges;

const layerWakeups = Layer.effect(
  Wakeups.ConnectionWakeups,
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<Wakeups.ConnectionWakeup>();
    const nowMs = yield* Clock.currentTimeMillis;
    let backgroundedAt = AppState.currentState === "background" ? nowMs : null;
    if (backgroundedAt !== null) backgroundTailnet();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") {
        backgroundedAt = Date.now();
        backgroundTailnet();
      } else if (state === "active") {
        const wakeup = mobileApplicationActiveWakeup(backgroundedAt, Date.now());
        backgroundedAt = null;
        void resumeTailnet(wakeup === "application-active-long").then(() => {
          if (wakeup !== null && backgroundedAt === null) PubSub.publishUnsafe(events, wakeup);
        });
      }
    });
    const unsubscribe = subscribeTailnetChanges(() =>
      PubSub.publishUnsafe(events, "network-changed"),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        subscription.remove();
        unsubscribe();
      }),
    );
    if (AppState.currentState === "active") yield* Effect.promise(() => resumeTailnet(false));
    return Wakeups.ConnectionWakeups.of({
      appState,
      changes: Stream.merge(Stream.fromPubSub(events), networkPathChanges),
    });
  }),
);

const layerCapabilities = Layer.effectContext(
  Effect.sync(() =>
    Context.make(
      ClientCapabilities.PrimaryEnvironmentAuth,
      ClientCapabilities.PrimaryEnvironmentAuth.of({
        bearerToken: Effect.succeedNone,
      }),
    ).pipe(
      Context.add(
        ClientCapabilities.ClientPresentation,
        ClientCapabilities.ClientPresentation.of({
          metadata: authClientMetadata(Constants.expoConfig?.version),
        }),
      ),
      Context.add(
        ClientCapabilities.SshEnvironmentGateway,
        ClientCapabilities.SshEnvironmentGateway.of({
          provision: Effect.fn("ClientCapabilities.SshEnvironmentGateway.provision")(() =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "unsupported",
                ...translatableDetail(
                  msg`${{ feature: "SSH" }} environments are only available in the desktop app.`,
                ),
              }),
            ),
          ),
          prepare: Effect.fn("ClientCapabilities.SshEnvironmentGateway.prepare")(() =>
            Effect.fail(
              new ConnectionBlockedError({
                reason: "unsupported",
                ...translatableDetail(
                  msg`${{ feature: "SSH" }} environments are only available in the desktop app.`,
                ),
              }),
            ),
          ),
          disconnect: Effect.fn("ClientCapabilities.SshEnvironmentGateway.disconnect")(
            () => Effect.void,
          ),
        }),
      ),
    ),
  ),
);

const layerPlatformConnectionSource = Layer.succeed(
  PlatformConnectionSource.PlatformConnectionSource,
  PlatformConnectionSource.PlatformConnectionSource.of({
    registrations: Stream.empty,
  }),
);

const isConnectionBlocked = Schema.is(ConnectionBlockedError);
const tailnetUnavailable = (cause: unknown) =>
  isConnectionBlocked(cause)
    ? cause
    : new ConnectionTransientError({
        reason: "endpoint-unavailable",
        detail:
          cause instanceof Error ? cause.message : "The embedded tailnet node is unavailable.",
        i18nMessage: [msg("The environment endpoint could not be found.")],
      });

const layerTailnet = Layer.succeed(OpenTailnetRoute, (routeId) =>
  Effect.tryPromise({
    try: () => openTailnetRoute(routeId),
    catch: tailnetUnavailable,
  }),
);

const layerTailnetStartup = Layer.effectDiscard(
  Effect.tryPromise({
    try: () => whenProtectedDataAvailable().then(startSavedTailnet),
    catch: tailnetUnavailable,
  }).pipe(
    Effect.catch((error) => Effect.logWarning("Could not start the embedded tailnet node.", error)),
    Effect.forkScoped,
  ),
);

const layerProvidedConnectionStorage = ConnectionStorage.layer.pipe(Layer.provide(Runtime.layer));
const layerProvidedCapabilities = layerCapabilities.pipe(Layer.provide(Runtime.layer));

type ConnectionPlatformLayerSource =
  | typeof layerProvidedConnectionStorage
  | typeof Runtime.layer
  | typeof layerConnectivity
  | typeof layerWakeups
  | typeof layerTailnet
  | typeof layerProvidedCapabilities
  | typeof layerPlatformConnectionSource
  | typeof EnvironmentOwnedDataCleanup.layer;

export const layer: Layer.Layer<
  Layer.Success<ConnectionPlatformLayerSource>,
  Layer.Error<ConnectionPlatformLayerSource>,
  Layer.Services<ConnectionPlatformLayerSource>
> = Layer.mergeAll(
  layerProvidedConnectionStorage,
  Runtime.layer,
  layerConnectivity,
  layerTailnet,
  layerTailnetStartup,
  layerWakeups,
  layerProvidedCapabilities,
  layerPlatformConnectionSource,
  EnvironmentOwnedDataCleanup.layer,
);
