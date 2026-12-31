import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { makeFakeDpopSigner } from "../../testkit/FakeDpopSigner.ts";
import { makeFakePlatform } from "../../testkit/FakePlatform.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import {
  BearerConnectionCredential,
  type ConnectionCatalogEntry,
  SshConnectionProfile,
  type ConnectionProfile,
} from "./catalog.ts";
import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as RpcHttp from "../rpc/http.ts";
import { PullRequestRoutingPermissions } from "./pullRequestRoutingPermissions.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "development",
  hostname: "development.example.test",
  username: "developer",
  port: 22,
};

function catalogEntry(
  target: ConnectionTarget,
  profile: Option.Option<ConnectionProfile> = Option.none(),
): ConnectionCatalogEntry {
  return { target, profile, enabled: true };
}

const makeHarness = Effect.fn("TestConnectionResolver.makeHarness")(function* (
  protocolVersion: number | null = ORCHESTRATION_PROTOCOL_VERSION,
) {
  const platform = yield* makeFakePlatform();
  const calls: string[] = [];
  const http = RpcHttp.layerRemoteHttpClient(async (request) => {
    const path = new URL(String(request)).pathname;
    if (path === "/.well-known/t3/environment") {
      return Response.json({
        environmentId: ENVIRONMENT_ID,
        label: "Compatible environment",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        ...(protocolVersion === null ? {} : { orchestrationProtocolVersion: protocolVersion }),
        capabilities: { repositoryIdentity: true },
      });
    }
    if (path === "/api/auth/websocket-ticket/rpc") {
      return Response.json({ ticket: "ssh", expiresAt: "2026-06-06T01:00:00.000Z" });
    }
    throw new Error(`Unexpected request: ${String(request)}`);
  });
  const dependencies = RemoteEnvironmentAuthorization.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(platform.makeLayer(), makeFakeDpopSigner().layer, http)),
  );
  const [broker, permissions] = yield* Effect.all([
    ConnectionResolver.make.pipe(
      Effect.updateService(ConnectionProfileStore.ConnectionProfileStore, (store) => ({
        ...store,
        put: (profile) =>
          store.put(profile).pipe(Effect.tap(Effect.sync(() => calls.push("profile")))),
      })),
      Effect.updateService(
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
        (auth) => ({
          ...auth,
          authorizeBearer: (input) =>
            Effect.suspend(() => {
              calls.push("authorize");
              return auth.authorizeBearer(input);
            }),
        }),
      ),
    ),
    PullRequestRoutingPermissions,
  ]).pipe(Effect.provide(dependencies));
  return { broker, permissions, platform, calls };
});

function prepareSsh(target: DesktopSshEnvironmentTarget, bearerToken: string) {
  return Effect.succeed({
    bootstrap: {
      target,
      httpBaseUrl: "http://127.0.0.1:4010",
      wsBaseUrl: "ws://127.0.0.1:4010",
      pairingToken: null,
    },
    bearerToken,
  });
}

describe("ConnectionResolver", () => {
  it.effect("blocks an old host during discovery before opening orchestration RPC", () =>
    Effect.gen(function* () {
      const { broker } = yield* makeHarness(null);
      const target = new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        wsBaseUrl: "ws://127.0.0.1:3777",
      });

      const error = yield* Effect.flip(broker.prepare(catalogEntry(target)));

      expect(error).toMatchObject({ reason: "unsupported" });
      expect(error.message).toContain("Update Sunbringer on Compatible environment");
    }),
  );

  it.effect("prepares a primary environment without remote capabilities", () =>
    Effect.gen(function* () {
      const { broker } = yield* makeHarness();
      const target = new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        wsBaseUrl: "ws://127.0.0.1:3777",
      });

      expect(yield* broker.prepare(catalogEntry(target))).toEqual({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        socketUrl:
          "ws://127.0.0.1:3777/ws?orchestrationProtocol=2&clientCapabilities=settingsSecretReferences%2ChttpUsageLimitSources",
        httpAuthorization: null,
        target,
        // The shell reads the server's build and shell flags here before the socket opens.
        descriptor: {
          environmentId: ENVIRONMENT_ID,
          label: "Compatible environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: { repositoryIdentity: true },
        },
      });
    }),
  );

  it.effect("offers the saved SSH token on each connect and saves the one it gets back", () =>
    Effect.gen(function* () {
      const { broker, platform } = yield* makeHarness();
      const target = new SshConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "SSH",
        connectionId: "ssh-1",
      });
      const profile = new SshConnectionProfile({
        connectionId: "ssh-1",
        environmentId: ENVIRONMENT_ID,
        label: "SSH",
        target: SSH_TARGET,
      });
      platform.storage.credentials.set(
        target.connectionId,
        new BearerConnectionCredential({ token: "revoked-token" }),
      );
      platform.ssh.setPrepareHandler(({ target }) => prepareSsh(target, "paired-token"));
      const entry = catalogEntry(target, Option.some(profile));

      const prepare = broker.prepare(entry).pipe(Effect.flatMap(ConnectionResolver.withTicket));
      const first = yield* prepare;
      const second = yield* prepare;

      expect(platform.ssh.prepareCalls.map((call) => call.bearerToken)).toEqual([
        "revoked-token",
        "paired-token",
      ]);
      expect(first.httpAuthorization).toMatchObject({ token: "paired-token" });
      expect(second.httpAuthorization).toMatchObject({ token: "paired-token" });
    }),
  );

  it.effect.each(["unchanged", "changed", "revocation-failed"] as const)(
    "handles %s SSH routing consent before saving or authorizing",
    (scenario) =>
      Effect.gen(function* () {
        const { broker, platform, permissions, calls } = yield* makeHarness();
        const target = new SshConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "SSH",
          connectionId: "ssh-1",
        });
        const profile = new SshConnectionProfile({
          connectionId: target.connectionId,
          environmentId: ENVIRONMENT_ID,
          label: "SSH",
          target: SSH_TARGET,
        });
        const entry = catalogEntry(target, Option.some(profile));
        const preparedTarget =
          scenario === "unchanged"
            ? SSH_TARGET
            : { ...SSH_TARGET, hostname: "replacement.example.test" };
        const failure = new ConnectionTransientError({
          reason: "remote-unavailable",
          detail: "Could not persist routing consent.",
        });
        platform.storage.profiles.set(target.connectionId, profile);
        platform.ssh.setPrepareHandler(() => prepareSsh(preparedTarget, "ssh-bearer"));
        yield* permissions.set(entry, "read-write");
        platform.storage.beforePrPermissionWrite = () =>
          Effect.suspend(() => {
            calls.push("revoke");
            return scenario === "revocation-failed" ? Effect.fail(failure) : Effect.void;
          });
        const prepare = broker
          .prepare(entry)
          .pipe(
            Effect.flatMap(ConnectionResolver.withTicket),
            Effect.provideService(PullRequestRoutingPermissions, permissions),
          );
        if (scenario === "revocation-failed") {
          expect(yield* Effect.flip(prepare)).toBe(failure);
          expect(platform.storage.profiles.get(target.connectionId)).toBe(profile);
          expect(calls).toEqual(["revoke"]);
        } else {
          expect((yield* prepare).socketUrl).toContain("wsTicket=ssh");
          expect(platform.storage.profiles.get(target.connectionId)).toMatchObject({
            target: preparedTarget,
          });
          expect(calls).toEqual(
            scenario === "unchanged"
              ? ["profile", "authorize"]
              : ["revoke", "profile", "authorize"],
          );
        }
        expect(yield* permissions.get(entry)).toBe(scenario === "changed" ? "off" : "read-write");
      }),
  );
});
