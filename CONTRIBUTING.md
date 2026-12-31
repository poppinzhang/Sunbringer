# Contributing to Sunbringer

Contributions of every kind are welcome—bug fixes, features, documentation, translations, and ideas.

## Issues and ideas

Bugs, feature requests, and questions all go in [GitHub Issues](https://github.com/poppinzhang/Sunbringer/issues):

- Search open [Issues](https://github.com/poppinzhang/Sunbringer/issues) and [Pull Requests](https://github.com/poppinzhang/Sunbringer/pulls) first, and redact tokens, credentials, and personal paths from logs or screenshots.
- Use the bug report form for broken behavior (or run [`sunbringer triage`](docs/user/diagnostics.md) to investigate and draft a report from your machine) and the feature request form for ideas and improvements.
- If you are planning a large change, consider opening an issue first to talk through the direction so your effort is not wasted.

## Project direction and upstream

Sunbringer is an independent, local-first, self-hosted project forked from an upstream codebase (see [AGENTS.md](AGENTS.md#independent-fork-and-upstream-tracking)):

- **Local-first and self-hosted.** Sunbringer runs locally and over LAN, SSH, or Tailscale without cloud accounts, product telemetry, or upstream branding (`sunbringer` CLI, `sunbringer.json`, `SUNBRINGER_*`, `sunbringer_*`). Changes that introduce cloud accounts, telemetry, or upstream branding do not fit the project.
- **Independent from upstream.** Sunbringer may selectively port upstream changes into itself, and never sends contributions, issues, or pull requests to upstream. Contributions you make here stay in Sunbringer—please do not open Sunbringer issues or pull requests on upstream.

## Setup and checks

- **Setup.** Follow the [development runbook](docs/operations/00_development.md#first-checkout) to install Vite+ (`vp`), install dependencies, and start isolated dev servers, or [apps/mobile/README.md](apps/mobile/README.md) for mobile. See [docs/README.md](docs/README.md#working-on-sunbringer) and [AGENTS.md](AGENTS.md) for architecture and area guides, and never point a dev server or test at `~/.sunbringer/userdata`.
- **Before pushing.** Run `vp run check:changed` for formatting, lint, knip, affected typechecks, nearby tests, and React Compiler checks. When fixing a bug, add a focused test following [15_testing.md](docs/internals/15_testing.md) (and check [evals/README.md](evals/README.md) when changing agent instructions, MCP tool schemas or descriptions, or generated titles).

## Pull requests

### One problem

Keep each pull request focused on one problem so it is easier to review, while covering every surface that change touches across contracts, server, web, desktop, mobile, tests, and docs ([Hit every surface](AGENTS.md#hit-every-surface)).

- **Title and description.** Use a Conventional Commit title in plain language, such as `fix(web): new threads no longer spike CPU`, and fill out [`.github/pull_request_template.md`](.github/pull_request_template.md) with what was wrong or missing, how you changed it, and how you checked it.
- **UI changes.** Before and after screenshots (or a short recording when motion or timing matters) are appreciated. Upload them directly to the GitHub PR description rather than committing them to git.
- **Coding agents.** Contributions written with coding agents are welcome. Point agents at [AGENTS.md](AGENTS.md), review and verify what they produce, and name the model and harness at the end of the PR description.
- **Translations.** When adding or changing user-facing copy in web, mobile, or desktop, follow [14_i18n.md](docs/internals/14_i18n.md) to wrap strings and regenerate the translation catalogs.

## Security

Do not report security vulnerabilities in public issues or pull requests. Report them privately via [GitHub Security Advisories](https://github.com/poppinzhang/Sunbringer/security/advisories/new) as described in [.github/SECURITY.md](.github/SECURITY.md). Read [SECURITY.md](SECURITY.md) first for Sunbringer's trust model and security boundaries.

## License

Sunbringer is licensed under the [Apache License, Version 2.0](LICENSE). Under Section 5 of the license ("Submission of Contributions"), unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in Sunbringer is under the terms and conditions of the Apache License, Version 2.0, without any additional terms or conditions.

Code derived from the upstream project retains its original MIT copyright and license notices in [LICENSE-upstream](LICENSE-upstream). Third-party components remain subject to their respective licenses.
