# Mobile forked dependencies

Change a tarball in this directory through its fork, never with a pnpm patch: `.pnpmfile.cjs` fails the install when `patchedDependencies` names one, since the next tarball would drop the patch without a trace. Native clients need rebuilding whenever either dependency changes.

## Replacing an archive

Upstream's fork CI builds and signs these archives. A sync brings its newer ones in as they are, so check that `t3-fork.json` in the archive names the commit you expect. For a change of our own, build the archive from the fork branch named below and record that commit. Keep the first eight characters of the source commit in the file name so each build has its own dependency path. Then update `apps/mobile/package.json` and run `vp i`.

## `react-native-screens`

Built from the [T3 Screens fork](https://github.com/pingdotgg/react-native-screens) (`t3/main`, version `5.0.0-t3.N`). Each tarball includes compiled JS, declarations, native source, and `t3-fork.json` recording its version, source commit, and upstream base.

To follow upstream, sync `main`, merge it into a branch off `t3/main`, bump `5.0.0-t3.N`, and pin `t3Fork.upstreamCommit`. To build an archive, run `yarn pack:t3 <directory>` from a clean checkout with Node 24.

The same iOS binary supports iPhone, iPad, and Duo; Duo support requires a binary built with the iOS 27.1 SDK (an OTA cannot add native APIs).

## `react-native-enriched-markdown`

Built from the compact patch stack identified by the package’s source manifest. It carries one commit per change on top of upstream, including [read-aloud text highlighting](https://github.com/software-mansion/enriched-markdown/pull/1218) and the fix for wrapping invalid inline math. Its `t3-fork.json` records the exact source commit and upstream base. React block renderers, signed image sources, the `onLinksChange` link list (`renderers`, `resolveImageSource`, `onLinksChange`), the iOS streaming memory bounds, `onSelectionCopy`, `copyLinksAs` ([#962](https://github.com/software-mansion/enriched-markdown/pull/962)), iOS Copy as Markdown keeping bold spans whole, line breaks in copied table cells written as `<br>` ([#1144](https://github.com/software-mansion/enriched-markdown/pull/1144)), iOS tiled code blocks ([#1238](https://github.com/software-mansion/enriched-markdown/pull/1238)), opaque iOS long-pressed blockquote previews ([#1232](https://github.com/software-mansion/enriched-markdown/pull/1232)), inline link icons ([#1242](https://github.com/software-mansion/enriched-markdown/pull/1242)), and iOS `ui-monospace` resolution ([#1251](https://github.com/software-mansion/enriched-markdown/pull/1251)) are upstream. Other patches still carried by the fork are development-host autolinks ([#961](https://github.com/software-mansion/enriched-markdown/pull/961)) and hash-route link fragments ([mity/md4c#454](https://github.com/mity/md4c/pull/454), arriving through [md4c#7](https://github.com/software-mansion-labs/md4c/pull/7)), `md4cFlags.preserveWindowsPaths`, which keeps backslashes in Windows drive paths in prose ([#1105](https://github.com/software-mansion/enriched-markdown/pull/1105), after [mity/md4c#477](https://github.com/mity/md4c/pull/477)), GitHub's strikethrough rules for `~` ([md4c#6](https://github.com/software-mansion-labs/md4c/pull/6)), `\(…\)` and `\[…\]` math delimiters ([#1043](https://github.com/software-mansion/enriched-markdown/pull/1043), [md4c#4](https://github.com/software-mansion-labs/md4c/pull/4)), and Android measuring text in the span order its view draws it, so code blocks nested in list items no longer make a reply overlap the next message ([#1145](https://github.com/software-mansion/enriched-markdown/pull/1145)).

Rebase the patch stack when updating upstream and drop fixes that have landed there. Cherry-pick outstanding fixes from `fork/t3-mobile` and squash follow-up commits into the patch they fix. When you replace the archive, also update its path in `pnpm-workspace.yaml`'s `allowBuilds`.
