import { secondTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

import { useOwnerWindow } from "../lib/ownerWindow";
import { visibleClock } from "../lib/visibleClock";

const noopSubscribe = () => () => {};

export function useNowSecond(active = true): number {
  const clock = visibleClock(secondTick, useOwnerWindow());
  return useSyncExternalStore(
    active ? clock.subscribe : noopSubscribe,
    clock.getSnapshot,
    clock.getSnapshot,
  );
}
