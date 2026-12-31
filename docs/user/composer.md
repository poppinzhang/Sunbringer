# Messages and context

## Attach files

Drag, paste or pick up to 100 files. Mobile also accepts shares from other apps. Uploads start immediately on the thread's machine. Wait for them to finish before sending or reloading.

- Images allow 10 MiB each and 80 MiB total. Other files allow 50 MiB each, up to 2 GiB on web and desktop for local or direct LAN/Tailscale connections. Provider limits still apply. Most agents get a video path. [Antigravity](./providers-antigravity.md#skills-and-attachments) can send video to Gemini.
- On local desktop, **Folder…** gives the agent a path without uploading.
- When answering an agent's **question**, choose **Attach files**, paste an image or tap the mobile attachment button. Only custom answers support files. The 100-file limit covers the entire set of answers. The agent gets saved paths.
- Messages allow 120,000 characters. Pastes of 32 KiB or more become files. `Cmd/Ctrl+Shift+V` pastes inline and **skips [secret detection](./secrets.md)**.

Open a file chip to preview. **Unlock** uses the password on your device. Save a copy before the host file moves or disappears. Right-click media or long-press on mobile for save options. Pause a video for **Copy video frame**.

3D models (GLB, Blender, and FBX 2011 or later) open in an interactive viewer. A text-based FBX file can also show its source, and FBX previews include only the textures embedded in the file.

On web and desktop, choose **Annotate image** in the image preview to draw rectangles, sketch, or add text. To mark up a screenshot from your computer, open the command palette and choose **Annotate an image…**. **Export PNG** saves a copy at the original image dimensions.

## Reference work

- Select reply or plan text and choose **Cite**. Select the quote to add a comment. Change live formatting in **Settings → Chat → Rich text composer**.
- Type `@` for a thread, project path or model. A mention leaves the workspace and model unchanged. Agents read referenced threads on demand. Dragging a thread from an unlinked environment attaches a transcript instead.
- On web and desktop, type `#` and a PR number or search term.

## Send while the agent is working

Choose **Settings → Chat → Follow-up behavior → Queue** for the next turn or **Steer** to change the current one where supported. For the opposite action, press `Cmd/Ctrl+Enter` (add Shift if that's your send shortcut) or long-press Send on mobile.

Find queued messages below the conversation or above the mobile composer. **Edit** preserves your draft. **Remove** cancels. **Send now** steers immediately, except for slash commands that must wait. On web and desktop, `Option/Alt+Up` at the start of the draft edits the newest queued message.

After a stop or restart, choose **Resume** in an empty composer to release paused messages. Mobile queues offline and resumes uploads on reconnect.

## Prompt stash

On web and desktop, `Cmd/Ctrl+S` stashes a draft after uploads finish. Press it in an empty composer to restore. Uploaded files require the original environment and expire after 24 hours. Choose **Attach again** if needed. Use Up and Down in an empty composer to recall sent prompts.

## Edit an earlier prompt

Choose **Edit from here** on web or desktop. **Revert and keep changes** rewinds the conversation and preserves files. **Revert files too** restores the checkpoint, **discarding your own later edits**. It requires an unshared worktree. Rewind needs provider support and can't undo external actions.

## Commands and skills

Type `/` for commands or `$` for [skills](./tools.md). Use `:skill-name` to insert editable local instructions. Start provider commands at the beginning of a message.

- `/compact` reduces context where supported. `/clear` starts a new session with earlier messages still visible.
- `/fork` starts another thread through the last completed reply. Use [side chats](./thread-sidebar.md#side-chats) for a quick question.
- If a tool change hasn't applied, run **Restart agent session** from the command palette.

## Goals

With Codex, Claude, and OpenCode 2.2.5+, send `/goal <criteria>` (for example, `/goal all tests in packages/api pass`) so the agent keeps working across turns until the goal is met.

- `/goal` shows the current goal; `/goal clear` removes it.
- Codex and OpenCode support `/goal pause` and `/goal resume` (stopping pauses the goal).
- On Claude, stopping ends the current turn but keeps the goal active for your next message.
- Sending a new goal or `/goal resume` while working interrupts the current turn unless queued; `/goal clear` and `/goal pause` interrupt only when the agent is actively working on the goal.

## Custom models and defaults

Choose a default in **Settings → Threads** on web or desktop. A project's available default takes priority over the environment's. Without either, new threads start on the [auto dispatch](#auto-dispatch) orchestrator when auto dispatch is on. Otherwise Sunbringer tries your last selection. Add unlisted models in the provider’s **Models** section under **Settings → Providers** except for Antigravity.

Turn on **Settings → Threads → Suggest next prompt** to see a predicted next message in the empty composer. Use Tab or Right Arrow to accept it (space on mobile) or Escape to dismiss. Suggestions use your plan.

## Auto dispatch

Auto dispatch has one model split your request into subtasks and hand each one to the model
you chose for that kind of work.

1. In **Settings → Auto dispatch**, turn it on. Add an **Orchestrator model** and add models
   to the groups you want, such as **Coding** or **Writing**.
2. Start a new thread. It opens on the first orchestrator in the list. To use another one,
   open the **Sunbringer** tab in the composer's model picker and pick it.
3. Send your request. The orchestrator starts a subagent for each subtask, runs independent
   subtasks at the same time, and reports the combined result.

Later messages in the same thread go to the orchestrator too. It sends a follow-up on earlier
work to the subagent that did it, which still has its context, and starts a new subagent for
new work or another kind of work. The thread keeps its orchestrator when you restart Sunbringer or
change the **Orchestrator model**. Turning auto dispatch off stops it in every thread.

A subtask whose group has no model runs on the **Other tasks** model, or on the orchestrator's
model when that group is empty too. Picking a model from another tab sends your next messages
without auto dispatch. Auto dispatch is available on web, desktop, and mobile.

List each group's models in the order you want them tried. By default, a new subtask skips a
model when its reported remaining allowance is below 5%. Change this percentage in
**Settings → Auto dispatch**. Set it to 0% to use the full allowance. Models with unknown
usage keep their place in the list.

**Allow spending credits** is off by default. Turn it on in **Settings → Auto dispatch** (per
environment or project override) to keep using a model whose account has paid
[credits](./usage.md#subscription-limits) it can spend. Auto dispatch then ignores the
**Minimum usage left** percentage and used-up plan windows for that model, so work continues on
credits.

If a provider reports that its allowance ran out during a subtask, the next eligible model
continues in the same child thread and workspace. The parent receives one final result.
If the group runs out of candidates, the subtask fails.

If you set a default model in **Settings → Threads**, new threads start on that model. Pick the
orchestrator from the **Sunbringer** tab to use auto dispatch in a thread.

## Switch providers

When switching providers or resuming a fork without native history, repeat essential constraints and reattach files. The new session gets selected history, prioritizing the original request and recent turns. It can retrieve older messages. Attachments and reasoning traces don't transfer. Set `SUNBRINGER_CONTEXT_HANDOFF_TOKEN_CAP` on the server to change the initial allowance (default 16,000 tokens, range 1,024–64,000).

## Activity log

Expand a step to inspect commands and output or **Open diff**. Under **Settings → Chat → Tool calls in chat** (**Appearance** on mobile), hide successful calls or select **Zen** to hide intermediate messages too. Approvals, questions and errors remain visible.

On web and desktop, **Settings → Chat → Screen reader announcements** reads progress. **Screen reader window title** exposes thread and project names on shared screens.

## Read replies aloud

In **Settings → Voice → Read aloud**, choose a device voice, download a model on the environment or select a paid provider. Cloud voices send reply text through your environment to that provider. Check local model licenses before commercial use. Choose **Read aloud** beside a reply to start or stop, or select text → **Read from here**. For dictation see [Voice input](./voice-input.md).
