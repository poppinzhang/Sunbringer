import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSecretName, secretPlaceholder } from "@t3tools/shared/secretPlaceholders";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProcessRunner from "../../../processRunner.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as MessageSecrets from "../../../secrets/MessageSecrets.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, loadCaller, unavailable } from "../../threadAccess.ts";
import { DEFAULT_TIMEOUT_SECONDS, SecretsToolkit } from "./tools.ts";

const MAX_COLLECTED_BYTES = 1024 * 1024;
const MAX_RESULT_CHARS = 48_000;
const NAME_IN_COMMAND = /\b[A-Z][A-Z_]*_[a-z2-7]{8}\b/g;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const namesIn = (command: string) => [
  ...new Set((command.match(NAME_IN_COMMAND) ?? []).filter(isSecretName)),
];

/** A value as a command may print it: as written, or in base64, a URL or a JSON string. */
function printedForms(value: string) {
  const base64 = Buffer.from(value).toString("base64");
  return [
    value,
    base64,
    base64.replace(/=+$/, ""),
    Buffer.from(value).toString("base64url"),
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
  ];
}

/** `output` with every printed form of every secret replaced by its placeholder, then cut. */
export function maskOutput(
  output: string,
  cutShort: boolean,
  secrets: ReadonlyArray<MessageSecrets.MessageSecretValue>,
) {
  const forms = secrets
    .flatMap(({ name, value }) =>
      printedForms(value).map((form) => ({ form, placeholder: secretPlaceholder(name) })),
    )
    .filter(({ form }) => form !== "")
    .sort((a, b) => b.form.length - a.form.length);
  let masked = output;
  for (const { form, placeholder } of forms) masked = masked.replaceAll(form, placeholder);
  // Output cut at the collection limit may end inside a value, which no form matched. Whole
  // values are placeholders by now, so dropping the tail cannot split one.
  const longest = forms[0]?.form.length ?? 0;
  if (cutShort) masked = masked.slice(0, Math.max(0, masked.length - longest));
  return masked.length > MAX_RESULT_CHARS
    ? { text: `${masked.slice(0, MAX_RESULT_CHARS)}\n[output truncated]`, truncated: true }
    : { text: masked, truncated: cutShort };
}

const handlers = {
  run_with_secrets: McpToolAccess.actsAsCaller(({ command, timeoutSeconds }) =>
    Effect.gen(function* () {
      const context = yield* loadCaller();
      // Sunbringer runs this itself, outside the provider's sandbox and approvals.
      yield* assertFullAccess(
        context,
        "Running a command with stored secrets needs a live full-access/default calling thread. Tell the user to switch this thread to full access, or to give you the secret another way.",
      );
      const thread = context.caller;
      if (thread === undefined) return yield* unavailable();
      if (/\{\{[A-Z_]+_[a-z2-7]{8}\}\}/.test(command)) {
        return yield* invalid(
          "Write a stored secret as an environment variable, `$NAME`, not as `{{NAME}}`.",
        );
      }
      const names = namesIn(command);
      if (names.length === 0) {
        return yield* invalid(
          "The command reads no stored secret. Name one as `$NAME`, or run commands without secrets in your own shell.",
        );
      }
      const secrets = yield* (yield* MessageSecrets.MessageSecrets)
        .read({ projectId: thread.projectId, names })
        .pipe(Effect.mapError((error) => invalid(error.message)));
      const project = yield* (yield* Project.ProjectService)
        .getById(thread.projectId)
        .pipe(Effect.mapError(unavailable));
      const cwd = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
      if (cwd === undefined) return yield* invalid("This thread has no checkout to run in.");
      const onWindows = (yield* HostProcess.Platform) === "win32";
      const result = yield* (yield* ProcessRunner.ProcessRunner)
        .run({
          command: onWindows ? "cmd.exe" : "sh",
          args: onWindows ? ["/d", "/s", "/c", command] : ["-c", command],
          cwd,
          env: Object.fromEntries(secrets.map(({ name, value }) => [name, value])),
          timeout: Duration.seconds(timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS),
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: MAX_COLLECTED_BYTES,
          outputMode: "truncate",
        })
        .pipe(
          // The runner's errors can quote the command line, never the environment.
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `The command could not be run: ${error._tag}.`,
              }),
          ),
        );
      const stdout = maskOutput(result.stdout, result.stdoutTruncated, secrets);
      const stderr = maskOutput(result.stderr, result.stderrTruncated, secrets);
      return {
        exitCode: result.code,
        stdout: stdout.text,
        stderr: stderr.text,
        timedOut: result.timedOut,
        truncated: stdout.truncated || stderr.truncated,
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof SecretsToolkit.tools>;

export const layer = McpToolAccess.toLayer(SecretsToolkit, handlers);
