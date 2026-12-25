import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderInstallState } from "@t3tools/contracts/providerSetup";
import * as Cache from "effect/Cache";
import * as Stream from "effect/Stream";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const isSetupError = Schema.is(ProviderSetupError);

export const makeHostCliInstallations = Effect.fn("HostCliInstallation.make")(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const mutator = yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  // A native CLI belongs to the host and can be shared by several provider accounts.
  const states = yield* Cache.make({
    capacity: Infinity,
    lookup: (driver: ProviderDriverKind) =>
      SubscriptionRef.make<ProviderInstallState>({
        driver,
        phase: "idle",
        operationId: null,
        downloadedBytes: 0,
        totalBytes: null,
        installedVersion: null,
        version: null,
        canRemove: false,
        message: null,
      }),
  });

  const start = Effect.fn("HostCliInstallation.start")(
    function* (driver: ProviderDriverKind, instanceId: ProviderInstanceId) {
      const state = yield* Cache.get(states, driver);
      const setState = (next: ProviderInstallState) => SubscriptionRef.set(state, next);
      const previous = yield* SubscriptionRef.get(state);
      if (previous.phase === "downloading" || previous.phase === "verifying") return previous;

      const unavailable = (detail: string) =>
        new ProviderSetupError({ instanceId, operation: "install", detail });
      const instance = yield* instances.getInstance(instanceId);
      if (
        !instance?.installCli ||
        instance.driverKind !== driver ||
        !(yield* instance.snapshot.getSnapshot).setup?.canInstall
      ) {
        return yield* unavailable("This provider instance does not need a CLI installation.");
      }

      const started: ProviderInstallState = {
        ...previous,
        phase: "downloading",
        operationId: yield* random.uuidV4(),
        installedVersion: null,
        version: null,
        message: null,
      };
      const install = instance.installCli;
      const run = Effect.gen(function* () {
        yield* install;
        yield* setState({ ...started, phase: "verifying" });
        const affected = yield* Effect.filter(yield* instances.listInstances, (candidate) =>
          candidate.driverKind === driver && candidate.installCli
            ? candidate.snapshot.getSnapshot.pipe(Effect.map((status) => !status.installed))
            : Effect.succeed(false),
        );
        // Some drivers capture their command and PATH during construction.
        yield* mutator.rebuild(affected.map((candidate) => candidate.instanceId));
        yield* Effect.forEach(
          affected.filter((candidate) => candidate.instanceId !== instanceId),
          (candidate) => providers.refreshInstance(candidate.instanceId),
          { concurrency: "unbounded", discard: true },
        );
        const refreshed = yield* providers.refreshInstance(instanceId);
        const installed = refreshed.find(
          (candidate) => candidate.instanceId === instanceId && candidate.driver === driver,
        );
        const current = yield* instances.getInstance(instanceId);
        if (!current?.installCli || current.driverKind !== driver || !installed?.installed) {
          return yield* unavailable(
            "The installer finished, but this provider instance could not detect its CLI. Check its binary path in Settings.",
          );
        }
        yield* setState({
          ...started,
          phase: "succeeded",
          installedVersion: installed.installedVersion ?? installed.version,
          source: "local",
        });
      }).pipe(
        Effect.catchCause((cause) => {
          const failure = Cause.squash(cause);
          return setState({
            ...started,
            phase: "failed",
            message: isSetupError(failure)
              ? failure.detail
              : "Could not finish installing the provider CLI.",
          });
        }),
      );
      yield* SubscriptionRef.set(state, started);
      yield* Effect.forkIn(run, scope);
      return started;
    },
    (effect) => lock.withPermits(1)(effect).pipe(Effect.uninterruptible),
  );

  return {
    start,
    changes: (driver: ProviderDriverKind) =>
      Stream.unwrap(Cache.get(states, driver).pipe(Effect.map(SubscriptionRef.changes))),
  };
});
