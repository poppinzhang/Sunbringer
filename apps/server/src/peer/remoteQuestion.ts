export const REMOTE_QUESTION_MESSAGE_PREFIX = "message:remote-question:";

export function remoteQuestionPrefix(taskId: string) {
  return `remote-question:${encodeURIComponent(taskId)}:`;
}

export function remoteQuestionMessagePrefix(taskId: string) {
  return `message:${remoteQuestionPrefix(taskId)}`;
}

const answerIt = (environmentId: string, threadId: string, requestId: string) =>
  `Use sunbringer_pending_request with ${JSON.stringify({ environmentId, threadId, requestId })} for both actions. Read it with action read. If still pending, answer it with action respond when the answer follows from the task or the user's instructions. For product, interaction, or architecture trade-offs the user has not decided, or anything else that does not follow, do not assume; ask the user first, then answer it. If you make a non-obvious assumption when answering on the user's behalf, mention it briefly when reporting back.`;

export function remoteQuestionNotice(
  taskId: string,
  environmentId: string,
  threadId: string,
  requestId: string,
) {
  return `Delegated task ${taskId} has an open question. ${answerIt(environmentId, threadId, requestId)}`;
}

/** Names the questions linked tasks left open, for completion messages and task results. */
export function openQuestionsText(
  tasks: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly remoteChild?:
      | { readonly environmentId: string; readonly threadId: string }
      | undefined;
    readonly openQuestionRequestIds?: ReadonlyArray<string> | undefined;
  }>,
) {
  return tasks
    .flatMap(({ id, status, remoteChild, openQuestionRequestIds = [] }) =>
      // Someone stopped an interrupted task on purpose, and an answer would start it again.
      remoteChild === undefined || (status !== "completed" && status !== "failed")
        ? []
        : openQuestionRequestIds.map(
            (requestId) =>
              `Delegated task (…${id.slice(-4)}) left a question open. ${answerIt(remoteChild.environmentId, remoteChild.threadId, requestId)}\n\n`,
          ),
    )
    .join("");
}

/** That opening, kept when a short form replaces the message. A child's result cannot fake it. */
export function openQuestionsOpening(text: string) {
  return /^(?:Delegated task \(….{4}\) left a question open\. .*\n\n)+/.exec(text)?.[0] ?? "";
}
