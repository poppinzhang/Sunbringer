export const REMOTE_QUESTION_MESSAGE_PREFIX = "message:remote-question:";

export function remoteQuestionPrefix(taskId: string) {
  return `remote-question:${encodeURIComponent(taskId)}:`;
}

export function remoteQuestionMessagePrefix(taskId: string) {
  return `message:${remoteQuestionPrefix(taskId)}`;
}

export function remoteQuestionNotice(
  taskId: string,
  environmentId: string,
  threadId: string,
  requestId: string,
) {
  return `Delegated task ${taskId} is blocked on a question. Use sunbringer_pending_request with ${JSON.stringify({ environmentId, threadId, requestId })} for both actions. Read it with action read. If still pending, answer it with action respond when the answer follows from the task or the user's instructions. For product, interaction, or architecture trade-offs the user has not decided, or anything else that does not follow, do not assume; ask the user first, then answer it. If you make a non-obvious assumption when answering on the user's behalf, mention it briefly when reporting back.`;
}
