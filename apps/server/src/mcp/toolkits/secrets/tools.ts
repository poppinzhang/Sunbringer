import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { RUN_WITH_SECRETS_TOOL } from "@t3tools/shared/secretPlaceholders";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as MessageSecrets from "../../../secrets/MessageSecrets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 600;

const RunWithSecretsTool = Tool.make(RUN_WITH_SECRETS_TOOL, {
  description:
    "Run a shell command in this thread's checkout with stored secrets in its environment. A `{{NAME}}` placeholder in a message is a secret Sunbringer stored for the user. The command reads it as `$NAME` (`%NAME%` in Windows cmd), never as `{{NAME}}`. Output comes back with each value replaced by its placeholder. It waits for the command to end, so not for servers or prompts. Live full-access/default caller thread only.",
  parameters: Schema.Struct({
    command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000)).annotate({
      description:
        'Run by `sh -c`. Example: `curl -H "Authorization: Bearer $API_KEY_ab2cd3ef" …`.',
    }),
    timeoutSeconds: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_TIMEOUT_SECONDS })).annotate({
        description: `Default ${DEFAULT_TIMEOUT_SECONDS}.`,
      }),
    ),
  }),
  success: Schema.Struct({
    exitCode: Schema.NullOr(Schema.Int),
    stdout: Schema.String,
    stderr: Schema.String,
    timedOut: Schema.Boolean,
    truncated: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    MessageSecrets.MessageSecrets,
    ProcessRunner.ProcessRunner,
    Project.ProjectService,
  ],
})
  .annotate(Tool.Title, "Run a command with stored secrets")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SecretsToolkit = Toolkit.make(RunWithSecretsTool);
