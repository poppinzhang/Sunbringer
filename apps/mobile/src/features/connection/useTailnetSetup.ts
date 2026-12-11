import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import {
  configureTailnet,
  discoverTailnetServices,
  getTailnetPreferences,
  readTailnetStatus,
} from "../../connection/tailnet";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { normalizeTailnetControlUrl } from "./tailnetControlUrl";

type TailnetStatus = Awaited<ReturnType<typeof readTailnetStatus>>;
export type TailnetService = Awaited<ReturnType<typeof discoverTailnetServices>>[number];
export type TailnetSetup = ReturnType<typeof useTailnetSetup>;

type TailnetFailure = "configure" | "status" | "discover" | "signIn";

const POLL_MS = 2_000;

const withoutReadFailure = (failure: TailnetFailure | null) =>
  failure === "status" || failure === "discover" ? null : failure;

/**
 * The app's own Tailscale node as the pairing form shows it. The node is followed only while
 * `watching`, and a change of mind, a blur or an unmount drops whatever was still being read.
 */
export function useTailnetSetup(watching: boolean) {
  const [applied, setApplied] = useState(getTailnetPreferences);
  // The switch position asked for while the node is still changing.
  const [pending, setPending] = useState<boolean | null>(null);
  const [customControl, setCustomControlChoice] = useState(() => applied.controlURL.length > 0);
  const [controlDraft, setControlDraftText] = useState(applied.controlURL);
  const [controlInvalid, setControlInvalid] = useState(false);
  const [status, setStatus] = useState<TailnetStatus | null>(null);
  const [services, setServices] = useState<ReadonlyArray<TailnetService> | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState<TailnetFailure | null>(null);
  const [signInOpened, setSignInOpened] = useState(false);
  // Set while the effect below follows the node, so a tap can have it read again.
  const readAgain = useRef<(() => void) | null>(null);

  const following = watching && pending === null && applied.enabled;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the embedded Tailscale node reports its state only when asked, so the form asks while it shows it
  useEffect(() => {
    if (!following) return;
    let stopped = false;
    let latest: object | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (polled: boolean) => {
      const run = {};
      latest = run;
      const superseded = () => stopped || run !== latest;
      clearTimeout(timer);
      if (!polled) setRefreshing(true);
      const next = await readTailnetStatus().then(
        (value) => value,
        () => null,
      );
      if (superseded()) return;
      if (next === null) {
        setRefreshing(false);
        setFailure("status");
        return;
      }
      setStatus(next);
      if (next.state !== "running") {
        setRefreshing(false);
        setServices(null);
        setFailure(withoutReadFailure);
        // Signing in finishes in the browser and starting finishes on its own; neither tells us.
        if (next.state !== "stopped") timer = setTimeout(() => void read(true), POLL_MS);
        return;
      }
      setSignInOpened(false);
      setRefreshing(true);
      const found = await discoverTailnetServices().then(
        (value) => value,
        () => null,
      );
      if (superseded()) return;
      setRefreshing(false);
      if (found === null) {
        setFailure("discover");
        return;
      }
      setServices(found);
      setFailure(withoutReadFailure);
    };
    readAgain.current = () => void read(false);
    void read(false);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void read(false);
    });
    return () => {
      stopped = true;
      readAgain.current = null;
      clearTimeout(timer);
      subscription.remove();
      setRefreshing(false);
    };
  }, [following]);

  const configure = async (enabled: boolean, controlURL: string) => {
    setPending(enabled);
    setFailure(null);
    const failed = await configureTailnet(enabled, controlURL).then(
      () => false,
      () => true,
    );
    // The node's own record says what it kept, also when the change failed part way.
    setApplied(getTailnetPreferences());
    setStatus(null);
    setServices(null);
    setSignInOpened(false);
    if (failed) setFailure("configure");
    setPending(null);
  };

  const controlLocked = pending !== null || applied.enabled;

  const setEnabled = (enabled: boolean) => {
    if (pending !== null) return;
    if (!enabled) {
      void configure(false, applied.controlURL);
      return;
    }
    const controlURL = customControl ? normalizeTailnetControlUrl(controlDraft) : "";
    if (controlURL === null) {
      setControlInvalid(true);
      return;
    }
    if (customControl) setControlDraftText(controlURL);
    void configure(true, controlURL);
  };

  const setCustomControl = (custom: boolean) => {
    if (controlLocked) return;
    setCustomControlChoice(custom);
    setControlInvalid(false);
    // Forgotten now, so turning Tailscale on later does not return to the old server.
    if (!custom && applied.controlURL.length > 0) void configure(false, "");
  };

  const setControlDraft = (value: string) => {
    if (controlLocked) return;
    setControlDraftText(value);
    setControlInvalid(false);
  };

  const phase =
    pending !== null
      ? pending
        ? "starting"
        : "off"
      : !applied.enabled
        ? "off"
        : status === null
          ? "checking"
          : status.state;
  const loginUrl = phase === "needsLogin" ? status?.loginUrl : undefined;

  const signIn = async () => {
    if (loginUrl === undefined) return;
    setFailure(null);
    // The control server names this page, so only a web page is opened, never another app's link.
    const opened = /^https:\/\//i.test(loginUrl) && (await tryOpenExternalUrl(loginUrl));
    if (opened) setSignInOpened(true);
    else setFailure("signIn");
  };

  return {
    phase,
    enabled: pending ?? applied.enabled,
    changing: pending !== null,
    customControl,
    controlDraft,
    controlInvalid,
    /** The node keeps the server it signed in to, so the server is chosen while it is off. */
    controlLocked,
    signInReady: loginUrl !== undefined,
    signInOpened,
    services,
    refreshing,
    failure,
    setEnabled,
    setCustomControl,
    setControlDraft,
    signIn: () => void signIn(),
    restart: () => void configure(true, applied.controlURL),
    refresh: () => {
      setFailure(null);
      readAgain.current?.();
    },
  };
}
