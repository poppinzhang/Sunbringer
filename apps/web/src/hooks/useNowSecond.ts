import { secondTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

const noopSubscribe = () => () => {};

export function useNowSecond(active = true): number {
  return useSyncExternalStore(
    active ? secondTick.subscribe : noopSubscribe,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
}
