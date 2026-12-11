import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";
import * as SecureStore from "expo-secure-store";
import { tailnet, type TailnetStatus } from "../../modules/sunbringer-tailnet";
import { normalizeTailnetControlOrigin } from "./tailnet-control-url";
import {
  recordTailnetListener,
  resumeTailnetListeners,
  retireTailnetListeners,
  suspendTailnetListeners,
} from "./tailnet-listeners";
export { tailnetRouteOrigin } from "@t3tools/client-runtime/connection";

type TailnetPreferences = { readonly enabled: boolean; readonly controlURL: string };

const preferenceKey = "sunbringer.embedded-tailnet.preferences";
const defaults: TailnetPreferences = { enabled: false, controlURL: "" };
const deviceOnly = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

function normalizeControlURL(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  const origin = normalizeTailnetControlOrigin(trimmed);
  if (origin === null) throw new Error("Enter an HTTPS Headscale control server address.");
  return origin;
}

let preferences: TailnetPreferences | undefined;
export function getTailnetPreferences(): TailnetPreferences {
  if (preferences) return preferences;
  try {
    const raw = SecureStore.getItem(preferenceKey, deviceOnly);
    if (!raw) return defaults;
    const value = JSON.parse(raw) as Partial<TailnetPreferences> | null;
    if (typeof value?.enabled === "boolean" && typeof value.controlURL === "string") {
      preferences = { enabled: value.enabled, controlURL: normalizeControlURL(value.controlURL) };
      return preferences;
    }
  } catch {
    // A locked keychain can become readable later; keep this fallback out of the cache.
  }
  return defaults;
}

let change = 0;
let startedControlURL: string | undefined;
let needsRestart = false;
let waitingForSignIn = false;
let transition: Promise<void> = Promise.resolve();
let suspension: symbol | undefined;
const changeListeners = new Set<() => void>();

export function subscribeTailnetChanges(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

function enqueue(operation: () => Promise<void>): Promise<void> {
  const next = transition.then(operation);
  transition = next.catch(() => {});
  return next;
}

export function backgroundTailnet(): void {
  if (!tailnet?.resume) return;
  suspension = Symbol();
  change++;
  suspendTailnetListeners();
}

export function resumeTailnet(longBackground: boolean): Promise<void> {
  const native = tailnet;
  if (!native?.resume || !suspension) return Promise.resolve();
  const generation = suspension;
  return enqueue(async () => {
    try {
      if (getTailnetPreferences().enabled) await native.resume?.(longBackground);
    } catch (cause) {
      retireTailnetListeners();
      console.warn("[tailnet] Could not resume the embedded node.", cause);
    } finally {
      if (suspension === generation) {
        suspension = undefined;
        resumeTailnetListeners();
      }
    }
  });
}

function reconcile(): Promise<void> {
  const { enabled, controlURL } = getTailnetPreferences();
  const apply = async () => {
    if (!tailnet) {
      if (enabled) throw new Error("The embedded tailnet module is unavailable.");
      return;
    }
    if (!enabled) {
      await tailnet.stop();
      needsRestart = false;
      startedControlURL = undefined;
      return;
    }
    if (startedControlURL === controlURL && !needsRestart) return;
    if (startedControlURL !== undefined) {
      await tailnet.stop();
      startedControlURL = undefined;
    }
    await tailnet.start(controlURL);
    startedControlURL = controlURL;
    needsRestart = false;
  };
  return enqueue(apply);
}

export async function configureTailnet(enabled: boolean, controlURL: string): Promise<void> {
  const normalized = normalizeControlURL(controlURL);
  if (enabled && !tailnet) throw new Error("The embedded tailnet module is unavailable.");
  const next = { enabled, controlURL: normalized };
  const previous = getTailnetPreferences();
  SecureStore.setItem(preferenceKey, JSON.stringify(next), deviceOnly);
  if (!enabled || previous.enabled !== enabled || previous.controlURL !== normalized) {
    change++;
    waitingForSignIn = false;
    retireTailnetListeners();
  }
  preferences = next;
  try {
    await reconcile();
  } finally {
    for (const listener of changeListeners) listener();
  }
}

export async function startSavedTailnet(): Promise<void> {
  if (getTailnetPreferences().enabled) await reconcile();
}

async function withNode<T>(use: (native: NonNullable<typeof tailnet>) => Promise<T>): Promise<T> {
  const version = change;
  const assertCurrent = () => {
    if (change !== version || !getTailnetPreferences().enabled) {
      throw new Error("The embedded tailnet connection is disabled or has changed.");
    }
  };
  assertCurrent();
  if (!tailnet) throw new Error("The embedded tailnet module is unavailable.");
  await reconcile();
  assertCurrent();
  const result = await use(tailnet);
  assertCurrent();
  return result;
}

export async function readTailnetStatus(): Promise<TailnetStatus> {
  if (!getTailnetPreferences().enabled) return { state: "stopped" };
  const status = await withNode((native) => native.status());
  if (status.state === "stopped") {
    needsRestart = true;
    change++;
    retireTailnetListeners();
  }
  if (status.state === "running" && waitingForSignIn) {
    waitingForSignIn = false;
    for (const listener of changeListeners) listener();
  }
  return status;
}

export function discoverTailnetServices() {
  return withNode((native) => native.discover());
}

export async function openTailnetRoute(routeId: string): Promise<string> {
  const version = change;
  if (!getTailnetPreferences().enabled || !tailnet) {
    throw new ConnectionBlockedError({
      reason: "configuration",
      hop: "device",
      ...translatableDetail(msg("Tailscale is not running.")),
    });
  }
  const origin = await withNode((native) => native.openRoute(routeId)).catch(async (cause) => {
    if (version !== change) throw cause;
    const status = await readTailnetStatus().catch(() => null);
    if (
      version !== change ||
      (status?.state !== "needsLogin" && status?.state !== "needsApproval")
    ) {
      throw cause;
    }
    waitingForSignIn = true;
    throw new ConnectionBlockedError({
      reason: "configuration",
      hop: "device",
      ...translatableDetail(
        status.state === "needsLogin"
          ? msg("Open Add environment to sign in to your tailnet.")
          : msg("Waiting for your tailnet administrator to approve this device."),
      ),
    });
  });
  const url = new URL(origin);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.href !== `${url.origin}/` ||
    Number(url.port) === 0
  ) {
    throw new Error("The embedded tailnet node returned an invalid listener.");
  }
  if (version !== change) throw new Error("The embedded tailnet connection has changed.");
  recordTailnetListener(
    url.origin,
    tailnet.listenerActive?.bind(tailnet),
    tailnet.presentationTicket?.bind(tailnet) ??
      (process.env.EXPO_OS === "ios" ? () => "" : undefined),
  );
  return url.href;
}
