import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isThreadWorking,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DesktopBridge,
  DesktopTrayTasks,
  DesktopTrayTaskSelection,
} from "@t3tools/contracts/ipc";
import * as Equal from "effect/Equal";
import { useEffect, useEffectEvent, useRef } from "react";

import { resolveThreadRouteRef } from "../../threadRoutes";

export function getDesktopTrayBridge() {
  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
  if (!bridge?.setTrayTasks || !bridge.onTrayTaskSelected) return undefined;
  const platform = bridge.getClientPlatform();
  return platform === "darwin" || platform === "win32" ? bridge : undefined;
}

const emptyTasks: DesktopTrayTasks = { pinned: [], active: [], running: [] };

function trayTask(thread: EnvironmentThreadShell) {
  return { environmentId: thread.environmentId, threadId: thread.id, title: thread.title };
}

function splitActiveThreads(threads: readonly EnvironmentThreadShell[]) {
  const active: EnvironmentThreadShell[] = [];
  const running: EnvironmentThreadShell[] = [];
  for (const thread of threads) {
    (isThreadWorking(thread) ? running : active).push(thread);
  }
  return [active, sortWorkingThreadsBySend(running)] as const;
}

export function DesktopTrayTasksCoordinator({
  bridge,
  pinnedThreads,
  activeThreads,
  workingThreads,
  workingShelfEnabled,
  navigateToThread,
}: {
  bridge: DesktopBridge;
  pinnedThreads: readonly EnvironmentThreadShell[];
  activeThreads: readonly EnvironmentThreadShell[];
  workingThreads: readonly EnvironmentThreadShell[];
  workingShelfEnabled: boolean;
  navigateToThread: (ref: ScopedThreadRef) => Promise<void>;
}) {
  // Turning off the Working shelf folds its threads into Active in the sidebar.
  // The tray still offers its own Running list.
  const [active, running] = workingShelfEnabled
    ? [activeThreads, workingThreads]
    : splitActiveThreads(activeThreads);
  const tasks = {
    pinned: pinnedThreads.map(trayTask),
    active: active.map(trayTask),
    running: running.map(trayTask),
  };
  const lastPublished = useRef<DesktopTrayTasks | null>(null);

  const selectTask = useEffectEvent((selection: DesktopTrayTaskSelection) => {
    // On a cold reopen the preload can deliver a selection before the sidebar has any rows.
    // The thread route loads it by scoped ID and resolves deleted or unavailable threads.
    const ref = resolveThreadRouteRef(selection);
    if (ref) void navigateToThread(ref);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to native task clicks and clears the native menu when leaving the app shell
  useEffect(() => {
    const unsubscribe = bridge.onTrayTaskSelected(selectTask);
    return () => {
      unsubscribe();
      lastPublished.current = null;
      void bridge.setTrayTasks(emptyTasks).catch(() => undefined);
    };
  }, [bridge]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes only changes to the labels, membership and order shown by the native menu
  useEffect(() => {
    if (Equal.equals(lastPublished.current, tasks)) return;
    lastPublished.current = tasks;
    void bridge.setTrayTasks(tasks).catch(() => {
      if (lastPublished.current === tasks) lastPublished.current = null;
    });
  }, [bridge, tasks]);
  return null;
}
