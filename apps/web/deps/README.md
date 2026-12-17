Sunbringer packages `@pierre/words` as a local tarball based on [pierrecomputer/pierre](https://github.com/pierrecomputer/pierre). The provenance file inside the archive records the parser fork’s source commit and upstream base. The following options leave default output unchanged.

- `singleTilde: false`: only `~~` strikes.
- `windowsPaths`: backslashes in Windows drive paths stay.
- `codeMeta`: code fence info after the language becomes `data-meta`.
- `sourcePositions`: `data-sourcepos` byte ranges on list items, links, images, code blocks, math and directives.
- `directives`: the named remark-directive text and leaf directives.
- `escapeHtml`: raw HTML renders as escaped text.
- `leadingWhitespace`: spaces typed at the start of paragraph lines show, in `data-leading-whitespace` spans.
- `texDelimiters`: with `math`, `\(…\)` and `\[…\]` are math.
- `autolinkBoundaries`: end ASCII bare URLs before CJK/Arabic punctuation and keep trailing `_`/`~` when not closing emphasis.

To replace the tarball, bump the version in `packages/words/package.json` and commit it with the parser change in the fork. From a clean checkout, run `moon run words:build` and then `npm pack` in `packages/words`. The prepack script records the current commit SHA in the provenance file. Append the first eight characters of that SHA to the archive name before `.tgz`, update the path in `apps/web/package.json`, and run `vp i`.

Make changes in the parser fork. A pnpm patch would be lost when the tarball is replaced.
