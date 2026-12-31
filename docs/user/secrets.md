# Secrets

## Connect 1Password

Install the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the host. Sign in there or configure headless access below. In **Settings → Secrets → Add provider** enter a name and account ID or sign-in address without `https://`. This preview setting may be unavailable in some builds.

Choose that provider in a credential field and enter `op://vault/item/field`. Use item IDs for titles with special characters. Click the check button to verify. If locked, unlock on the server and refresh the provider. Removing a provider clears references in Sunbringer.

## Headless 1Password

**Agents can read vaults accessible to the server token.** Grant only necessary vaults. Choose one method in the server environment or a [`service.env`](./background-service.md#configure-the-service-environment) file protected with `chmod 600`.

- **Service account**. In 1Password → **Developer → Service Accounts** create a read-only account and save the one-time token as `OP_SERVICE_ACCOUNT_TOKEN`. Personal, Private and Employee vaults aren't available.
- **1Password Connect**. Deploy the API and sync containers. Set `OP_CONNECT_HOST` to the reachable HTTPS URL and `OP_CONNECT_TOKEN` to the scoped token. Leave `OP_SERVICE_ACCOUNT_TOKEN` unset. Test `curl -fsS "$OP_CONNECT_HOST/health"`.

Restart with `sunbringer service restart`. Add the provider as above using `my.1password.com` (ignored for token access). In a shell with the same variables, verify a real reference without printing it:

```sh
op read "op://Automation/provider-token/credential" >/dev/null && echo "Secret read"
```

## Protect secrets you type

Turn on **Settings → Chat → Protect secrets in messages** to keep API keys, tokens, and passwords you type out of the conversation. It is off by default and set per environment.

- When you send a message, Sunbringer stores each secret it recognizes on the server machine and sends a placeholder like `{{API_KEY_ab2cd3ef}}` in its place. The thread, its history, and the model see only the placeholder.
- An agent uses a stored secret by running a command through Sunbringer, which gives the command the value and puts the placeholder back in the output. The thread must be in **Full access**.
- A secret belongs to the project it was typed in and is forgotten after 30 days without use.
- Sunbringer recognizes common key formats, private keys, and values written next to a name, such as `password: …` or `密码：…`. A bare password inside a sentence is not recognized: write it as `name: value`, or let the agent ask with a secret card.
- Only the text you type in a message is covered. Attachments, files in your project, and output an agent reads on its own are not.
- If a message is changed when it should not be, turn the setting off. Messages are then sent exactly as written, and placeholders already in a thread keep working.

## When an agent asks for a secret

Use the private request card and choose **Save securely** or **Decline**. Sunbringer tools can use a value directly. For shell commands the agent can read the temporary file for about 24 hours.

## Pasting API keys

On web and desktop paste one key per line or `NAME=value`. Review every line before sending. Detection can miss keys and older servers paste plain text. `Cmd/Ctrl+Shift+V` bypasses detection.

Choose **Secure key** or **Secure all** to give the agent file references for about 24 hours. Secure them again when switching machines. **Paste as is** puts the key in your message.
