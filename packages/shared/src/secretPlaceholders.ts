import { SECRET_KINDS, type SecretKind } from "./secretDetection.ts";

/** The Sunbringer MCP tool that runs a command with stored secrets in its environment. */
export const RUN_WITH_SECRETS_TOOL = "run_with_secrets";

const NAME = String.raw`(?:${SECRET_KINDS.join("|")})_[a-z2-7]{8}`;
const NAME_ONLY = new RegExp(`^${NAME}$`);
const PLACEHOLDER = new RegExp(String.raw`\{\{(${NAME})\}\}`, "g");
const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;

/** A stored secret's name: its kind and eight base32 characters. It is a valid variable name. */
export const secretName = (kind: SecretKind, tag: string) => `${kind}_${tag}`;

export const isSecretName = (name: string) => NAME_ONLY.test(name);

export const secretPlaceholder = (name: string) => `{{${name}}}`;

/** The names of the stored secrets `text` mentions as `{{NAME}}`, each once, in order. */
export const secretPlaceholderNames = (text: string): ReadonlyArray<string> => [
  ...new Set(Array.from(text.matchAll(PLACEHOLDER), (match) => match[1]!)),
];

/**
 * A line the model reads before a message that holds placeholders, telling it how to use them.
 * A leading command stays first so the provider still reads it as one.
 */
export function withStoredSecretsNote(text: string): string {
  const names = secretPlaceholderNames(text);
  const first = names[0];
  if (first === undefined || LEADING_COMMAND.test(text)) return text;
  const listed = names.map(secretPlaceholder).join(", ");
  return `[Sunbringer: the user's message held secrets. Sunbringer stored them and left these placeholders: ${listed}. You cannot read their values and must not ask for them again. To use one, call Sunbringer's \`${RUN_WITH_SECRETS_TOOL}\` MCP tool with a shell command that reads it as an environment variable, such as \`$${first}\`.]\n\n${text}`;
}
