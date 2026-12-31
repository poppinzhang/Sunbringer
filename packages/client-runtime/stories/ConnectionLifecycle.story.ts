import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { setBackgroundUse } from "../src/connection/backgroundUse.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth, Connection, Onboarding, Shell } = Story;

describe("Spec: Connection Lifecycle, Routing, Wakeups, and Registry", () => {
  it.effect(
    "ignores offline for primary, gates remote connections while offline, honors retryNow, and prioritizes disconnect over wakeups",
    () => {
      const primary = Story.Host.define("env-primary", {
        label: "Local Mac",
        httpBaseUrl: "http://127.0.0.1:3773",
      });
      const remote = Story.Host.define("env-remote", {
        label: "Remote Box",
        httpBaseUrl: "https://remote.example.test",
      });

      return Story.make({
        name: "startup-offline-gating-and-disconnect-priority",
        initialNetworkStatus: "offline",
        hosts: [primary, remote],
      })(
        Story.Client.setPlatformPrimary(primary),
        Story.Client.registerBearer(remote),

        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.Client.awaitPhase(remote, "offline"),
        Connection.expectTransport(remote, { socketCount: 0 }),

        Story.Client.retryNow(remote),
        Story.Client.awaitConnected(remote, { minGeneration: 1 }),

        // Explicit disconnect beats concurrent wakeups and closes socket.
        Story.Network.wakeup("application-active"),
        Story.Client.setEnabled(remote, false),
        Story.Client.awaitPhase(remote, "available"),
        Connection.expectStorage(remote, { disabled: true }),
        Connection.expectTransport(remote, { allSocketsClosed: true }),
      );
    },
  );

  it.effect(
    "self-heals crashed connectivity stream on online and presents involuntary close as reconnecting while keeping cached config",
    () => {
      const remote = Story.Host.define("env-remote-heal", {
        label: "Remote Box",
        httpBaseUrl: "https://remote-heal.example.test",
      });

      return Story.make({
        name: "self-healing-connectivity-and-involuntary-close",
        initialNetworkStatus: "offline",
        hosts: [remote],
      })(
        Story.Client.registerBearer(remote),
        Story.Client.awaitPhase(remote, "offline"),

        Story.Network.crashConnectivityStream(),
        Story.advance("2 seconds"),
        Story.Network.setStatus("online"),
        Story.Client.awaitConnected(remote, { minGeneration: 1 }),

        Connection.seedServerConfigCache(remote),
        Connection.setEndpoint(remote, { socketOpenDelay: "50 millis" }),
        Story.Host.dropSockets(remote, { code: 1012 }),
        Story.Client.awaitPhase(remote, "backoff"),
        Connection.expectState(remote, {
          phase: "backoff",
          presented: { phase: "reconnecting" },
        }),
        Story.Network.wakeup("application-active"),
        Story.Client.awaitPhase(remote, "connecting"),
        Connection.expectState(remote, {
          phase: "connecting",
          presented: {
            phase: ["connecting", "reconnecting"],
            error: null,
            traceId: null,
          },
        }),
        Connection.setEndpoint(remote, { socketOpenDelay: null }),
        Story.advance("1 second"),
        Story.Client.awaitConnected(remote, { minGeneration: 2 }),
        Connection.expectStorage(remote, { hasServerConfigCache: true }),
      );
    },
  );

  it.effect(
    "opens a paired DPoP socket without waiting for its ticket, and uses tickets once a header upgrade is refused",
    () => {
      const paired = Story.Host.define("env-dpop-headers", {
        label: "Paired Box",
        httpBaseUrl: "http://192.168.1.70:3773",
        dpopEnabled: true,
      });
      const bearer = Story.Host.define("env-bearer-tickets", {
        label: "Bearer Box",
        httpBaseUrl: "https://bearer.example.test",
      });
      const tickets = (count: number) => ({
        httpRequests: { pathname: "/api/auth/websocket-ticket/rpc", count },
      });

      return Story.make({
        name: "direct-dpop-header-upgrade-and-ticket-fallback",
        connection: { directWebSocketHeaders: "dpop" },
        hosts: [paired, bearer],
      })(
        // DPoP-only headers leave a Bearer pairing on tickets, which a proxy that drops
        // upgrade headers lets through.
        Connection.setEndpoint(bearer, { headerSockets: "refused" }),
        Story.Client.registerBearer(bearer),
        Story.Client.awaitConnected(bearer, { minGeneration: 1 }),
        Connection.expectTransport(bearer, { socketCount: 1, ...tickets(1) }),

        // The ticket is requested beside the socket with headers, which does not wait for it: the
        // clock stands still here, so the ticket never arrives.
        Auth.setHostFault(paired, { wsTicket: { status: "slow", delay: "4 seconds" } }),
        Story.Client.pair(paired),
        Story.Client.awaitConnected(paired, { minGeneration: 1 }),
        Connection.expectTransport(paired, { socketCount: 1, ...tickets(1) }),

        Connection.setEndpoint(paired, { headerSockets: "refused", httpDelay: "20 millis" }),
        Auth.setHostFault(paired, { wsTicket: { status: 503, once: true } }),
        Story.Host.dropSockets(paired, { code: 1012 }),
        Story.Client.awaitPhase(paired, "backoff"),
        Story.Client.retryNow(paired),
        Connection.stepUntil(paired, { step: "10 millis", maxSteps: 10, phase: "connecting" }),
        Connection.stepUntil(paired, { step: "10 millis", maxSteps: 10, phase: "backoff" }),
        Connection.expectTransport(paired, { socketCount: 2, ...tickets(2) }),
        Connection.setEndpoint(paired, { httpDelay: null }),

        // The address is remembered even though the ticket failed too, so the next connects do
        // not repeat the refused upgrade.
        Story.Client.retryNow(paired),
        Story.Client.awaitConnected(paired, { minGeneration: 2 }),
        Connection.expectTransport(paired, { socketCount: 3, ...tickets(3) }),

        // An hour later the reason may have passed, so headers are tried again.
        Connection.setEndpoint(paired, { headerSockets: "ok" }),
        Story.advance("1 hour"),
        Story.Host.dropSockets(paired, { code: 1012 }),
        Story.Client.awaitPhase(paired, "backoff"),
        Story.Client.retryNow(paired),
        Story.Client.awaitConnected(paired, { minGeneration: 3 }),
        Connection.expectTransport(paired, { socketCount: 4, ...tickets(4) }),
      );
    },
  );

  // Whatever a host does with header sockets, they may only cost a connect two seconds. The token
  // for the ticket goes out at once, while the address has just shown that it is the host's.
  for (const headerSockets of ["ignored", "closed", "silent"] as const) {
    it.effect(
      `a host with ${headerSockets} header sockets connects with a ticket soon after`,
      () => {
        const box = Story.Host.define(`env-${headerSockets}-headers`, {
          label: "No Headers",
          httpBaseUrl: "http://192.168.1.61:3773",
          dpopEnabled: true,
        });
        return Story.make({
          name: `header-sockets-${headerSockets}`,
          connection: { directWebSocketHeaders: "dpop" },
          hosts: [box],
        })(
          Story.Client.pair(box),
          Story.Client.awaitConnected(box, { minGeneration: 1 }),
          Connection.setEndpoint(box, { headerSockets }),
          Story.Host.dropSockets(box, { code: 1012 }),
          Story.Client.awaitPhase(box, "backoff"),
          Story.advance("400 millis"),
          Connection.expectTransport(box, {
            httpRequests: { pathname: "/api/auth/websocket-ticket/rpc", count: 2 },
          }),
          Connection.stepUntil(box, { step: "100 millis", maxSteps: 30, connected: true }),
          Connection.expectState(box, { phase: "connected" }),

          // Android stops the timers of a closed app, so nothing waits for one there.
          Story.advance("1 hour"),
          Story.do("the app is left", (state) => state.platform.appState.set("background")),
          Story.Host.dropSockets(box, { code: 1012 }),
          Story.Client.awaitPhase(box, "backoff"),
          Story.advance("400 millis"),
          Story.Client.awaitConnected(box, { minGeneration: 3 }),
        );
      },
    );
  }

  it.effect("a slow host that ignores header sockets connects within the setup time", () => {
    const box = Story.Host.define("env-slow-setup", {
      label: "Slow Setup",
      httpBaseUrl: "http://100.64.1.62:3773",
      dpopEnabled: true,
    });
    return Story.make({
      name: "ignored-header-upgrade-slow-setup",
      connection: { directWebSocketHeaders: "dpop" },
      hosts: [box],
    })(
      Story.Client.pair(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Connection.setEndpoint(box, { httpSilent: true }),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.advance("65 minutes"),
      Connection.setEndpoint(box, {
        httpSilent: false,
        httpDelay: "9 seconds",
        headerSockets: "ignored",
      }),
      Story.Network.setStatus("offline"),
      Story.Network.setStatus("online"),
      Story.Client.awaitPhase(box, "connecting"),

      // The descriptor, a new token and a ticket take 14.9 of the 15 s for setup. The ticket is in
      // time, so its socket may open later than that.
      Story.advance("5 seconds"),
      Connection.setEndpoint(box, { httpDelay: "5400 millis" }),
      Story.advance("4 seconds"),
      Connection.setEndpoint(box, { httpDelay: "500 millis" }),
      Story.advance("5400 millis"),
      Connection.stepUntil(box, { step: "100 millis", maxSteps: 14, connected: true }),
      Connection.expectState(box, { phase: "connected" }),
    );
  });

  it.effect("a socket that is not open yet keeps its token when the network changes", () => {
    const box = Story.Host.define("env-moved-network", {
      label: "Moved Network",
      httpBaseUrl: "http://192.168.1.64:3773",
      dpopEnabled: true,
    });
    return Story.make({
      name: "header-upgrade-network-change",
      connection: { directWebSocketHeaders: "dpop" },
      hosts: [box],
    })(
      Story.Client.pair(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do("signing takes a while", (state) => {
        state.dpopSigner.socketProofDelay = "500 millis";
      }),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.Client.awaitPhase(box, "backoff"),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 20, phase: "connecting" }),
      Connection.expectTransport(box, {
        httpRequests: { pathname: "/api/auth/websocket-ticket/rpc", count: 2 },
      }),

      // The address may be another machine's now, and only the old one has shown who it is.
      Story.Network.wakeup("network-changed"),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 40, connected: true }),
      Connection.expectState(box, { phase: "connected" }),

      // The same while an expired token is renewed, which can take longer than the check.
      Connection.setEndpoint(box, { httpSilent: true }),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.advance("65 minutes"),
      Connection.setEndpoint(box, { httpSilent: false, httpDelay: "400 millis" }),
      Story.Network.setStatus("offline"),
      Story.Network.setStatus("online"),
      Story.Client.awaitPhase(box, "connecting"),
      Story.advance("600 millis"),
      Connection.expectTransport(box, { httpRequests: { pathname: "/oauth/token", count: 2 } }),
      Story.Network.wakeup("network-changed"),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 60, connected: true }),
      Connection.expectState(box, { phase: "connected" }),

      // A retry the user asked for goes on while the device is offline between two networks.
      Connection.setEndpoint(box, { httpDelay: null }),
      Story.advance("1 minute"),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.Client.awaitPhase(box, "backoff"),
      Story.Client.retryNow(box),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 20, phase: "connecting" }),
      Story.Network.setStatus("offline"),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 60, connected: true }),
      Connection.expectState(box, { phase: "connected" }),
      Story.do("every later socket used a ticket", (state) => {
        const [, ...later] = state.host(box).sockets;
        expect(later.map((socket) => socket.headers)).toEqual([undefined, undefined, undefined]);
      }),
    );
  });

  it.effect(
    "a route that answers no upgrade makes way for a learned address after its ticket socket",
    () => {
      const tailnet = "https://two-routes.tail1234.ts.net";
      const direct = "http://192.168.1.60:3773";
      const box = Story.Host.define("env-two-routes", {
        label: "Two Routes",
        httpBaseUrl: direct,
        aliasOrigins: [tailnet],
        dpopEnabled: true,
      });
      return Story.make({
        name: "unanswered-upgrades-learned-route-fallback",
        connection: { directWebSocketHeaders: "dpop" },
        hosts: [box],
      })(
        Story.Client.pair(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.pushDiscovery(box, {
          directEndpoints: [{ httpBaseUrl: tailnet, kind: "tailnet" }],
        }),
        Story.advance("1 second"),
        Connection.setEndpoint(box, { origin: direct, socketOpenSilent: true }),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "backoff"),
        // 15 s for the ticket socket, as without headers.
        Connection.stepUntil(box, {
          step: "100 millis",
          maxSteps: 175,
          connected: true,
          preparedUrl: tailnet,
        }),
        Connection.expectState(box, {
          phase: "connected",
          prepared: { httpBaseUrlContains: tailnet },
        }),
      );
    },
  );

  it.effect(
    "diagnoses direct-header WebSocket handshake failures via ws-ticket probe, stays idle while blocked, and recovers on network-changed",
    () => {
      const direct = Story.Host.define("env-direct", {
        label: "Direct Box",
        httpBaseUrl: "https://direct.example.test",
      });

      return Story.make({
        name: "direct-header-diagnosis-and-backoff",
        connection: { directWebSocketHeaders: true },
        hosts: [direct],
      })(
        Connection.setEndpoint(direct, { failSocketOpen: true }),
        Auth.setHostFault(direct, {
          wsTicket: {
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-revoked-1",
          },
        }),
        Story.Client.registerBearer(direct),
        Story.Client.awaitPhase(direct, "blocked"),
        Connection.expectState(direct, {
          phase: "blocked",
          failure: {
            tag: "ConnectionBlockedError",
            reason: "authentication",
            failureCause: "session_revoked",
            traceId: "trace-revoked-1",
          },
        }),
        Connection.expectTransport(direct, {
          httpRequests: { pathname: "/api/auth/websocket-ticket/rpc", count: 1 },
        }),

        // Blocked stays idle across 1 hour with zero retries.
        Story.advance("1 hour"),
        Connection.expectTransport(direct, { socketCount: 1 }),

        // 200 probe confirms valid auth so handshake failure stays transient in backoff.
        Auth.setHostFault(direct, { wsTicket: null }),
        Story.Client.retryNow(direct),
        Story.Client.awaitPhase(direct, "backoff"),
        Connection.expectState(direct, {
          phase: "backoff",
          failure: { tag: "ConnectionTransientError" },
        }),

        // Recover handshake and trigger network-changed to reconnect within 2s.
        Connection.setEndpoint(direct, { failSocketOpen: false }),
        Story.Network.wakeup("network-changed"),
        Story.advance("2 seconds"),
        Story.Client.awaitConnected(direct, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "probes on foreground wakeups, reconnects on failed probe, and seamlessly swaps on slow mobile resume",
    () => {
      const box = Story.Host.define("env-wakeups", {
        label: "Workstation",
        httpBaseUrl: "http://192.168.1.20:3773",
      });

      return Story.make({ name: "foreground-wakeups-and-mobile-resume-swap", hosts: [box] })(
        Story.Client.registerBearer(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // application-active probes live session without reconnecting; long wake increments confirmedResumes.
        Story.Network.wakeup("application-active"),
        Story.settle(),
        Story.Client.expectConnected(box, { generation: 1 }),

        Story.Network.wakeup("application-active-long"),
        Story.settle(),
        Connection.expectState(box, {
          phase: "connected",
          generation: 1,
          minConfirmedResumes: 1,
        }),

        // Failed probe triggers immediate reconnect to generation 2.
        Story.Host.setProbeBehavior(box, { mode: "fail", message: "probe died" }),
        Story.Network.wakeup("application-active"),
        Story.settle(),
        Story.Host.setProbeBehavior(box, { mode: "ok" }),
        Story.advance("1 second"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),

        // Mobile resume races slow live probe against speculative replacement and swaps seamlessly.
        Connection.remember(box),
        Connection.watchPhases(box),
        Story.Host.setProbeBehavior(box, { mode: "ok", delay: "5 seconds" }),
        Story.Network.wakeup("application-active-probe"),
        Story.advance("200 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 3 }),
        Connection.expectWatchedPhases(box, { all: "connected", previousSocketClosed: true }),
      );
    },
  );

  it.effect(
    "switches from silent LAN HTTP origin to answering tailnet route on checkHttpOrigin",
    () => {
      const box = Story.Host.define("env-http-switch", {
        label: "Workstation",
        httpBaseUrl: "http://192.168.1.20:3773",
        aliasOrigins: ["http://100.101.102.20:3773"],
      });

      return Story.make({ name: "silent-http-origin-route-switch", hosts: [box] })(
        Story.Client.registerBearer(box, {
          httpBaseUrl: "http://192.168.1.20:3773",
          connectionId: "bearer:lan",
        }),
        Story.Client.registerBearer(box, {
          httpBaseUrl: "http://100.101.102.20:3773",
          connectionId: "bearer:tailnet",
        }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Connection.setEndpoint(box, { origin: "http://192.168.1.20:3773", httpSilent: true }),
        Story.Client.expectConnected(box),
        Connection.checkHttpOrigin(box),
        Story.settle(),
        Story.advance("2600 millis"),
        Story.advance("2600 millis"),
        Story.advance("500 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Connection.expectState(box, { prepared: { httpBaseUrl: "http://100.101.102.20:3773" } }),
      );
    },
  );

  it.effect(
    "tracks unsupported protocol recovery, in-place pinning/rename, and credential re-pair rotation",
    () => {
      const box = Story.Host.define("env-reg-1", {
        label: "Alpha",
        httpBaseUrl: "https://alpha.example.test",
        acceptedBearerTokens: ["token-v1", "token-v2"],
      });
      const outdated = Story.Host.define("env-reg-2", {
        label: "Outdated Box",
        httpBaseUrl: "https://outdated.example.test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      });

      return Story.make({
        name: "registry-compatibility-pinning-and-repair",
        hosts: [box, outdated],
        seedStorage: (storage) => {
          storage.pinnedEnvs.add(box.environmentId);
        },
      })(
        // Outdated host is marked unsupported without persisting disabled or stalling Alpha.
        Story.Client.registerBearer(outdated, { bearerToken: "token-outdated" }),
        Story.Client.registerBearer(box, { bearerToken: "token-v1" }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.Client.awaitPhase(outdated, "available"),
        Connection.expectEntry(outdated, { unsupported: true }),
        Connection.expectStorage(outdated, { disabled: false }),
        Connection.expectEntry(box, { pinned: true }),

        // Upgrading protocol version and re-enabling clears unsupportedReason and connects.
        Connection.upgradeProtocol(outdated),
        Story.Client.setEnabled(outdated, true),
        Story.Client.awaitConnected(outdated, { minGeneration: 1 }),

        // In-place pinning and server rename keep active supervisor generation intact.
        Connection.setPinned(box, false),
        Connection.setPinned(box, true),
        Story.Host.configure(box, 'rename host to "Alpha Renamed"', (host) => {
          const renamed = {
            ...host.serverConfig,
            environment: { ...host.descriptor, label: "Alpha Renamed" },
          };
          host.serverConfig = renamed;
          host.pushServerConfig({ version: 1, type: "snapshot", config: renamed });
        }),
        Story.settle(2),
        Story.Client.expectConnected(box, { generation: 1 }),
        Connection.expectEntry(box, { label: "Alpha Renamed" }),

        // Credential re-pair replaces the supervisor so the rotated token takes effect.
        Story.Client.registerBearer(box, { bearerToken: "token-v2", label: "Alpha Renamed" }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.expectTransport(box, { minSocketCount: 2 }),
        Connection.expectStorage(box, {
          bearerCredential: {
            connectionId: `bearer:${box.environmentId}:https://alpha.example.test`,
            token: "token-v2",
          },
        }),
      );
    },
  );

  it.effect(
    "shadows persisted entry on platform primary takeover, rejects platform removal, and clears owned data on removal",
    () => {
      const box = Story.Host.define("env-reg-primary", {
        label: "Alpha",
        httpBaseUrl: "https://alpha.example.test",
      });
      const removable = Story.Host.define("env-reg-remove", {
        label: "Removable Box",
        httpBaseUrl: "https://removable.example.test",
      });

      return Story.make({
        name: "platform-primary-takeover-and-removal-cleanup",
        hosts: [box, removable],
        seedStorage: (storage) => {
          storage.pinnedEnvs.add(box.environmentId);
        },
      })(
        Story.Client.registerBearer(box),
        Story.Client.registerBearer(removable),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.Client.awaitConnected(removable, { minGeneration: 1 }),

        // Platform primary takeover shadows persisted entry, preserves pin, revokes PR consent, and rejects removal.
        Connection.setPrRoutingPermission(box, "read-write"),
        Connection.expectEntry(box, { prRoutingPermission: "read-write" }),
        Connection.injectStorageFault({
          hook: "registrationRemove",
          times: 1,
          message: "transient disk lock",
        }),
        Story.Client.setPlatformPrimary(box),
        Story.settle(2),
        Story.Client.awaitConnected(box),
        Connection.expectEntry(box, {
          targetTag: "PrimaryConnectionTarget",
          pinned: true,
          prRoutingPermission: "off",
        }),
        Connection.expectRemoveRejected(box, "PlatformEnvironmentRemovalError"),

        // Explicit removal of non-platform entry clears targets, cache, and owned data.
        Connection.seedServerConfigCache(removable),
        Story.Client.remove(removable),
        Connection.expectStorage(removable, {
          hasTargets: false,
          hasServerConfigCache: false,
          ownedDataCleared: true,
        }),
      );
    },
  );

  it.effect(
    "surfaces answered direct auth refusal over silent alternate route and removes environment only on last route",
    () => {
      const dualDirect = Story.Host.define("env-dual-direct", {
        label: "Dual Direct",
        httpBaseUrl: "http://192.168.1.51:3773",
        aliasOrigins: ["http://192.168.1.52:3773"],
      });
      const dualRoute1 = `bearer:${dualDirect.environmentId}:1`;
      const dualRoute2 = `bearer:${dualDirect.environmentId}:2`;

      return Story.make({ name: "direct-refusal-priority-and-route-removal", hosts: [dualDirect] })(
        Auth.setHostFault(dualDirect, {
          wsTicket: { status: 401, credentialFailureReason: "session_revoked" },
        }),
        Connection.setEndpoint(dualDirect, {
          origin: "http://192.168.1.52:3773",
          httpSilent: true,
        }),
        Story.Client.registerBearer(dualDirect, {
          connectionId: dualRoute1,
          httpBaseUrl: "http://192.168.1.51:3773",
          bearerToken: "revoked",
        }),
        Story.Client.registerBearer(dualDirect, {
          connectionId: dualRoute2,
          httpBaseUrl: "http://192.168.1.52:3773",
          bearerToken: "revoked",
        }),
        Connection.stepUntil(dualDirect, { step: "1 second", maxSteps: 6, phase: "blocked" }),
        Story.Client.awaitPhase(dualDirect, "blocked"),
        Connection.expectState(dualDirect, {
          failure: { tag: "ConnectionBlockedError", reason: "authentication" },
        }),

        Connection.seedServerConfigCache(dualDirect),
        Connection.removeRoute(dualDirect, dualRoute2),
        Connection.expectEntry(dualDirect, { present: true }),
        Connection.expectStorage(dualDirect, { hasServerConfigCache: true }),
        Connection.removeRoute(dualDirect, dualRoute1),
        Connection.expectEntry(dualDirect, { present: false }),
        Connection.expectStorage(dualDirect, { hasServerConfigCache: false }),
      );
    },
  );

  it.effect(
    "keeps followStream alive across in-place updates and route replacement while preserving PR consent on reorder",
    () => {
      const followBox = Story.Host.define("env-follow", {
        label: "Follow Box",
        httpBaseUrl: "https://follow-1.example.test",
        aliasOrigins: ["https://follow-2.example.test"],
      });
      const followRoute1 = `bearer:${followBox.environmentId}:first`;
      const followRoute2 = `bearer:${followBox.environmentId}:second`;

      return Story.make({ name: "followstream-and-route-reorder-pr-consent", hosts: [followBox] })(
        Story.Client.registerBearer(followBox, {
          connectionId: followRoute1,
          bearerToken: "tok-1",
        }),
        Story.Client.awaitConnected(followBox, { minGeneration: 1 }),
        Connection.startFollowStream(followBox, {
          expectInitialUrl: "https://follow-1.example.test",
        }),
        Connection.setPinned(followBox, true),
        Story.Client.expectConnected(followBox, { generation: 1 }),

        Connection.setPrRoutingPermission(followBox, "read"),
        Connection.expectEntry(followBox, { prRoutingPermission: "read" }),
        Story.Client.registerBearer(followBox, {
          connectionId: followRoute2,
          httpBaseUrl: "https://follow-2.example.test",
          bearerToken: "tok-2",
        }),
        Connection.expectEntry(followBox, { prRoutingPermission: "off" }),

        Connection.setPrRoutingPermission(followBox, "read"),
        Connection.reverseRoutes(followBox),
        Connection.expectEntry(followBox, { prRoutingPermission: "read" }),

        Connection.removeRoute(followBox, followRoute1),
        Story.Client.awaitConnected(followBox),
        Connection.expectFollowStreamObserved(followBox, "https://follow-2.example.test"),
      );
    },
  );

  it.effect(
    "rotates platform-managed bearer tokens live without dropping WS and rolls back failed storage writes",
    () => {
      const platformBearer = Story.Host.define("env-plat-bearer", {
        label: "Platform Bearer",
        httpBaseUrl: "https://plat-bearer.example.test",
        aliasOrigins: ["https://plat-bearer-2.example.test"],
        acceptedBearerTokens: ["plat-tok-1"],
      });

      return Story.make({
        name: "platform-bearer-live-rotation-and-rollback",
        hosts: [platformBearer],
      })(
        Connection.setPlatformBearer(platformBearer, { token: "wrong-tok" }),
        Story.Client.awaitPhase(platformBearer, "blocked"),
        Connection.setPlatformBearer(platformBearer, { token: "plat-tok-1" }),
        Story.Client.awaitConnected(platformBearer, { minGeneration: 1 }),

        Connection.remember(platformBearer),
        Story.Host.configure(platformBearer, "accept rotated bearer tokens", (h) =>
          h.setAcceptedBearerTokens(["plat-tok-1", "plat-tok-2"]),
        ),
        Connection.setPlatformBearer(platformBearer, { token: "plat-tok-2" }),
        Connection.expectState(platformBearer, {
          phase: "connected",
          generation: 1,
          prepared: { bearerToken: "plat-tok-2" },
        }),
        Connection.expectTransport(platformBearer, { socketCountUnchanged: true }),

        Connection.injectStorageFault({ hook: "credentialPut", message: "keychain locked" }),
        Connection.setPlatformBearer(platformBearer, { token: "plat-tok-3" }),
        Connection.expectStorage(platformBearer, {
          bearerCredential: {
            connectionId: `platform:${platformBearer.environmentId}`,
            token: "plat-tok-2",
          },
        }),
        Connection.injectStorageFault({ hook: "credentialPut", clear: true }),

        Connection.setPrRoutingPermission(platformBearer, "read"),
        Connection.injectStorageFault({
          hook: "prPermissionWrite",
          message: "pr store write failed",
        }),
        Connection.setPlatformBearer(platformBearer, {
          token: "plat-tok-2",
          httpBaseUrl: "https://plat-bearer-2.example.test",
        }),
        Connection.expectEntry(platformBearer, {
          profileHttpBaseUrl: "https://plat-bearer.example.test",
          prRoutingPermission: "read",
        }),
        Connection.injectStorageFault({ hook: "prPermissionWrite", clear: true }),
      );
    },
  );

  it.effect(
    "keeps gen 1 when live probe beats mobile replacement, rescues timed-out probe, and detects silent-socket stalls",
    () => {
      const mobileBox = Story.Host.define("env-mobile-deep", {
        label: "Mobile Deep",
        httpBaseUrl: "http://192.168.1.60:3773",
      });

      return Story.make({ name: "supervisor-liveness-probe-and-stall", hosts: [mobileBox] })(
        Story.Client.registerBearer(mobileBox, { bearerToken: "mob-tok" }),
        Story.Client.awaitConnected(mobileBox, { minGeneration: 1 }),

        // Mobile resume where live probe answers before speculative replacement stays gen 1 and increments confirmedResumes.
        Story.Host.setProbeBehavior(mobileBox, { mode: "ok", delay: "300 millis" }),
        Connection.setEndpoint(mobileBox, { httpDelay: "800 millis" }),
        Story.Network.wakeup("application-active-long"),
        Story.settle(2),
        Story.advance("400 millis"),
        Connection.expectState(mobileBox, {
          phase: "connected",
          generation: 1,
          minConfirmedResumes: 1,
        }),
        Story.Host.setProbeBehavior(mobileBox, { mode: "ok" }),
        Connection.setEndpoint(mobileBox, { httpDelay: null }),

        Story.Host.setProbeBehavior(mobileBox, { mode: "silent" }),
        Story.Network.wakeup("application-active"),
        Story.settle(1),
        Story.advance("14 seconds"),
        Story.Host.setProbeBehavior(mobileBox, { mode: "ok" }),
        Story.advance("2 seconds"),
        Story.Client.expectConnected(mobileBox, { generation: 1 }),

        // Foreground silent-socket stall detection replaces socket under 15s on an unanswered RPC without restoring pongs/probes.
        Connection.setEndpoint(mobileBox, { suppressPong: true }),
        Story.Host.setProbeBehavior(mobileBox, { mode: "silent" }),
        Connection.sendPendingRpc(mobileBox),
        Story.advance("4 seconds"),
        Story.Client.awaitConnected(mobileBox, { minGeneration: 2 }),
        Story.Client.expectConnected(mobileBox, { generation: 2 }),
      );
    },
  );

  it.effect(
    "keeps the working route until a better LAN has connected, and reconnects over the last route",
    () => {
      const lan = "http://192.168.1.62:3773";
      const remote = "http://remote-upgrade.example.test";
      const box = Story.Host.define("env-route-upgrade", {
        label: "Route Upgrade",
        httpBaseUrl: remote,
        aliasOrigins: [lan],
      });

      return Story.make({
        name: "keeps-working-route-until-lan-connects",
        hosts: [box],
      })(
        Story.Client.registerBearer(box, { httpBaseUrl: remote }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Story.do("the app is left", (state) => state.platform.appState.set("background")),
        Story.advance("31 seconds"),
        // The LAN answers its check, but its socket never opens.
        Connection.setEndpoint(box, { origin: lan, failSocketOpen: true }),
        Connection.watchPhases(box),
        Connection.pushDiscovery(box, { directEndpoints: [{ httpBaseUrl: lan, kind: "lan" }] }),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 20, preparedUrl: lan }),
        Connection.expectEntry(box, { hasLearnedBearerRoute: true }),
        Connection.expectState(box, { generation: 1, prepared: { httpBaseUrl: remote } }),

        // Once it opens, the session moves without passing through a reconnect, even while the
        // app is closed.
        Connection.setEndpoint(box, { origin: lan, failSocketOpen: false }),
        Connection.stepUntil(box, { step: "30 seconds", maxSteps: 20, preparedUrlIncludes: lan }),
        Connection.expectState(box, { generation: 2, prepared: { httpBaseUrlContains: lan } }),
        Connection.expectWatchedPhases(box, { all: "connected" }),
        Story.do("the app is opened", (state) => state.platform.appState.set("active")),

        // Away from home, only the first reconnect waits for the LAN to answer.
        Connection.setEndpoint(box, { origin: lan, httpSilent: true, socketSilent: true }),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        Connection.stepUntil(box, {
          step: "100 millis",
          maxSteps: 20,
          preparedUrl: remote,
          connected: true,
        }),
        Connection.expectState(box, { generation: 3, prepared: { httpBaseUrl: remote } }),
        Story.advance("31 seconds"),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        // 300ms covers the 250ms first-loss backoff without covering LAN's 100ms grace window.
        Story.advance("300 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 4 }),
        Connection.expectState(box, { generation: 4, prepared: { httpBaseUrl: remote } }),
      );
    },
  );

  it.effect(
    "redials at once on a long wake while the interrupted retry's socket is opening",
    () => {
      const box = Story.Host.define("env-wake-socket-opening", {
        label: "Workstation",
        httpBaseUrl: "https://wake-socket-opening.example.test",
      });
      const holdSocketOpen = (hold: boolean) =>
        Story.Host.configure(box, `hold socket open: ${hold}`, (host) => {
          host.endpointBehavior().socketOpenSilent = hold;
        });
      let socketsSoonAfterWake = 0;

      return Story.make({
        name: "long-wake-while-socket-opening",
        hosts: [box],
      })(
        Story.Client.registerBearer(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Auth.rememberCounts(box),
        holdSocketOpen(true),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        Story.advance("400 millis"),
        Auth.expectCounts(box, { socketsDelta: 1 }),

        holdSocketOpen(false),
        Story.Network.wakeup("application-active-long"),
        Story.advance("100 millis"),
        Story.Host.configure(box, "record sockets 100 ms after the wake", (host) => {
          socketsSoonAfterWake = host.sockets.length;
        }),
        // Asserting while the old attempt still closes would hang teardown on the paused clock.
        Story.advance("1 second"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Story.do("the wake redialed within 100 ms", () => {
          expect(socketsSoonAfterWake).toBe(3);
        }),
      );
    },
  );

  it.effect("connects for 30 s after the app is used, then not until it is opened again", () => {
    const box = Story.Host.define("env-left-app", {
      label: "Workstation",
      httpBaseUrl: "https://left-app.example.test",
    });
    const other = Story.Host.define("env-left-app-other", {
      label: "Laptop",
      httpBaseUrl: "https://left-app-other.example.test",
    });
    const setAppState = (appState: string) =>
      Story.do(`the app becomes ${appState}`, (state) => state.platform.appState.set(appState));
    const readAloudFrom = (...hosts: ReadonlyArray<typeof box>) =>
      Story.do(`${hosts.length} hosts read aloud`, () =>
        setBackgroundUse(
          "read-aloud",
          hosts.map((host) => host.environmentId),
        ),
      );
    const dropAndWait = (duration: Duration.Input) => [
      Story.Host.dropSockets(box),
      Story.Host.dropSockets(other),
      Story.advance(duration),
    ];

    return Story.make({
      name: "left-app-rests",
      hosts: [box, other],
    })(
      Story.Client.registerBearer(box),
      Story.Client.registerBearer(other),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.Client.awaitConnected(other, { minGeneration: 1 }),

      // Control Center leaves the app on screen.
      setAppState("inactive"),
      Story.advance("1 minute"),
      ...dropAndWait("2 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 2 }),

      Story.advance("1 minute"),
      setAppState("background"),
      Story.advance("20 seconds"),
      ...dropAndWait("2 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 3 }),
      Story.Client.awaitConnected(other, { minGeneration: 3 }),

      Story.advance("20 seconds"),
      Connection.remember(box),
      Connection.remember(other),
      ...dropAndWait("5 minutes"),
      Story.Network.setStatus("offline"),
      Story.Network.setStatus("online"),
      Story.advance("5 minutes"),
      // A server update retries on its own while the server restarts.
      Story.Client.retryNow(box),
      Story.advance("1 minute"),
      Connection.expectTransport(box, { socketCountUnchanged: true }),

      // Reading aloud goes on behind the lock screen, and its environment makes each part.
      readAloudFrom(box),
      Story.advance("100 millis"),
      Story.Client.awaitConnected(box, { minGeneration: 4 }),
      Story.advance("1 minute"),
      ...dropAndWait("2 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 5 }),
      Connection.expectTransport(other, { socketCountUnchanged: true }),

      // The 30 s start over when that work ends, with quick retries whatever failed before.
      Connection.setEndpoint(box, { failSocketOpen: true }),
      ...dropAndWait("10 minutes"),
      readAloudFrom(),
      Story.advance("5 seconds"),
      Connection.setEndpoint(box, { failSocketOpen: false }),
      // One longer jump would run out the attempt's own timeout before its requests settle.
      Story.advance("2 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 6 }),
      Story.advance("1 minute"),
      Connection.remember(box),
      ...dropAndWait("5 minutes"),
      Connection.expectTransport(box, { socketCountUnchanged: true }),
      Connection.expectTransport(other, { socketCountUnchanged: true }),

      setAppState("active"),
      Story.Network.wakeup("application-active-long"),
      Story.advance("100 millis"),
      Story.Client.awaitConnected(box, { minGeneration: 7 }),
      Story.Client.awaitConnected(other, { minGeneration: 4 }),
    );
  });

  it.effect(
    "an adopted SSH replacement may prepare for minutes, then times out if it stalls",
    () => {
      const oldOrigin = "http://127.0.0.1:4201";
      const nextOrigin = "http://127.0.0.1:4202";
      const sshHost = Story.Host.define("env-ssh-resume-timeout", {
        label: "SSH Devbox",
        httpBaseUrl: oldOrigin,
        aliasOrigins: [nextOrigin],
        acceptedBearerTokens: ["ssh-token-1"],
      });
      const configGate = Deferred.makeUnsafe<void>();
      const prepareAt = (origin: string, delay: Duration.Input) =>
        Story.do("configure SSH prepare", (state) =>
          Effect.sync(() =>
            state.platform.ssh.setPrepareHandler((input) =>
              Effect.succeed({
                bearerToken: input.bearerToken ?? "ssh-token-1",
                bootstrap: {
                  httpBaseUrl: origin,
                  wsBaseUrl: origin.replace(/^http/, "ws"),
                  pairingToken: null,
                  target: {
                    alias: "devbox",
                    hostname: "devbox.internal",
                    username: "julius",
                    port: 22,
                  },
                },
              }).pipe(Effect.delay(delay)),
            ),
          ),
        );
      const expectStage = (stage: "preparing" | "synchronizing") =>
        Story.do(`replacement is ${stage}`, (state) =>
          Effect.gen(function* () {
            expect(yield* state.currentState(sshHost.environmentId)).toMatchObject({
              phase: "connecting",
              stage,
              lastFailure: null,
            });
          }),
        );

      return Story.make({ name: "ssh-resume-adopted-replacement-timeout", hosts: [sshHost] })(
        Onboarding.configureSsh(sshHost, {
          provision: { label: "SSH Devbox", bearerToken: "ssh-token-1" },
        }),
        prepareAt(oldOrigin, 0),
        Onboarding.registerSsh(),
        Story.Client.awaitConnected(sshHost, { minGeneration: 1 }),

        Story.Host.setProbeBehavior(sshHost, { mode: "silent" }),
        Connection.setEndpoint(sshHost, {
          origin: oldOrigin,
          httpSilent: true,
          socketSilent: true,
        }),
        Story.do("hold the initial config", (state) =>
          Effect.sync(() => state.host(sshHost).setDeferInitialConfig(configGate)),
        ),
        prepareAt(nextOrigin, "4 minutes"),
        Story.Network.wakeup("application-active-long"),
        Story.advance("3 minutes"),
        expectStage("preparing"),
        Story.advance("62 seconds"),
        expectStage("synchronizing"),
        prepareAt(nextOrigin, 0),
        Story.advance("91 seconds"),
        Connection.expectState(sshHost, { failure: { reason: "timeout" } }),

        Story.do("release the initial config", (state) =>
          Effect.sync(() => state.host(sshHost).setDeferInitialConfig(null)).pipe(
            Effect.andThen(Deferred.succeed(configGate, undefined)),
          ),
        ),
        Story.Host.setProbeBehavior(sshHost, { mode: "ok" }),
        // Exactly the retry delay: more would also run out the new handshake's timeouts.
        Story.advance("1 second"),
        Story.Client.awaitConnected(sshHost, { minGeneration: 2 }),
        Connection.expectState(sshHost, { phase: "connected", generation: 2 }),
      );
    },
  );

  it.effect("an adopted replacement syncs the shell before its initial config arrives", () => {
    const box = Shell.familyBox("env-resume-adopted-shell");

    return Story.make({ name: "adopted-replacement-shell-sync", hosts: [box] })(
      Shell.open(box),
      Shell.acceptSub(box),
      Shell.push(box, Shell.snapshot(1), Shell.synced()),
      Shell.expectLive(box, { sequence: 1 }),

      Shell.holdConfig(box),
      Story.Host.setProbeBehavior(box, { mode: "silent" }),
      Story.Network.wakeup("application-active-long"),
      Story.advance("1600 millis"),
      // The replacement reached synchronizing before adoption, so this needs the replay.
      Shell.acceptSub(box),
      Shell.push(box, Shell.snapshot(2), Shell.synced()),
      Shell.releaseConfig(box),
      Story.Host.setProbeBehavior(box, { mode: "ok" }),
      Story.Client.awaitConnected(box, { minGeneration: 2 }),
      Shell.expectLive(box, { sequence: 2 }),
    );
  });
});
