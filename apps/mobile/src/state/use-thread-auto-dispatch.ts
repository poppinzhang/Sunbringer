import { useAtomValue } from "@effect/atom-react";
import {
  activeAutoDispatchAgent,
  autoDispatchAgentsForThread,
  autoDispatchedPendingAgent,
  autoDispatchedThreadAgent,
} from "@t3tools/client-runtime/auto-dispatch";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useMemo } from "react";

import { scopedThreadKey } from "../lib/scopedEntities";
import { acknowledgedThreadMessagesAtom } from "./acknowledged-thread-messages";
import { useThreadShellSelector } from "./entities";
import type { QueuedRunEdit } from "./queued-run-edit";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import { useThreadHistory, useThreadStructureValue } from "./use-thread-detail";
import { useThreadOutboxMessages } from "./use-thread-outbox";

const NO_MESSAGES: ReadonlyArray<QueuedThreadMessage> = [];

/** The auto dispatch a composer shows and sends: its thread's, or the queued message's it edits. */
export function useThreadAutoDispatch(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings | undefined;
  readonly edit: QueuedRunEdit | null;
  readonly pick: ModelSelection | null | undefined;
  readonly shown: ModelSelection | null;
}) {
  const settings =
    input.settings && resolveProjectSettings(input.settings, input.projectId).settings;
  const threadRef = settings?.autoDispatchEnabled && input.edit === null ? input.threadRef : null;
  const threadKey =
    threadRef === null ? null : scopedThreadKey(threadRef.environmentId, threadRef.threadId);
  const queuedMessages = useThreadOutboxMessages();
  const acknowledged = useAtomValue(acknowledgedThreadMessagesAtom);
  const queued = (threadKey === null ? undefined : queuedMessages[threadKey]) ?? NO_MESSAGES;
  const history = useThreadHistory(threadRef);
  const latestUserAuthoredMessageAt = useThreadShellSelector(
    threadRef,
    (shell) => shell?.latestUserAuthoredMessageAt,
  );
  const selectAgent = useMemo(
    () => (structure: ThreadStructure | null) => {
      const pendingAgent = autoDispatchedPendingAgent(
        [
          ...acknowledged.filter(
            (message) => scopedThreadKey(message.environmentId, message.threadId) === threadKey,
          ),
          ...queued,
        ].filter(({ messageId }) => !structure?.messages.some(({ id }) => id === messageId)),
      );
      if (pendingAgent !== undefined) return pendingAgent;
      if (structure === null) return null;
      const { messages, runs, visibleTurnItems } = structure;
      return autoDispatchedThreadAgent(
        { messages, runs, turnItems: visibleTurnItems.map((row) => row.item) },
        history,
        latestUserAuthoredMessageAt,
      );
    },
    [acknowledged, history, latestUserAuthoredMessageAt, queued, threadKey],
  );
  const sentAgent = useThreadStructureValue(threadRef, selectAgent);
  const threadAgent =
    input.edit === null
      ? sentAgent
      : input.edit.context?.autoDispatch === true
        ? (input.edit.modelSelection ?? null)
        : null;
  const agents = settings ? autoDispatchAgentsForThread(settings, threadAgent) : [];
  /** The agent the next message goes to by auto dispatch when sent with these settings. */
  const agentFor = (pick: ModelSelection | null | undefined, shown: ModelSelection) =>
    activeAutoDispatchAgent(pick, threadAgent, agents, shown);
  return {
    agents,
    active: input.shown !== null && agentFor(input.pick, input.shown) !== null,
    agentFor,
  };
}
