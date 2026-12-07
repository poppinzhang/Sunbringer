---
name: sync-upstream
description: Review and selectively port new upstream commits into Sunbringer. Use for an upstream sync, a compatibility review, or a request to advance fork/t3code and trace/t3code after integration.
---

# Sync upstream changes into Sunbringer

Use the [repository's fork policy and verification rules](../../../AGENTS.md). A sync request covers the local fetch, integration commits on `main`, verification and final tracking update. A review-only request produces recommendations from the requested refs. Publishing branches or opening a PR requires an explicit request.

## Pin the range

Check `git status --short --branch`, `git worktree list --porcelain`, the configured `t3code` remote and the three local branches. Protect existing edits and staged files. If they overlap the port, work in an isolated checkout following the repository's worktree guidance and land the verified changes on the requested target when safe. Record the starting Sunbringer revision for verification. Honor explicit branch or remote overrides throughout.

| Default ref                        | Purpose                                              |
| ---------------------------------- | ---------------------------------------------------- |
| `t3code` remote, `refs/heads/main` | Source for the fetch                                 |
| Local `fork/t3code`                | Fast-forward mirror of the fetched upstream revision |
| Local `trace/t3code`               | Last upstream revision fully reviewed and integrated |
| Local `main`                       | Sunbringer branch receiving selected changes         |

For a sync with these defaults, run from the repository root in a fail-fast shell. Keep the full object IDs for the entire run. Confirm the tracking branches are free of linked worktree checkouts before moving them.

```sh
set -eu
start_main=$(git rev-parse --verify refs/heads/main)
old=$(git rev-parse --verify refs/heads/trace/t3code)
git rev-parse --verify refs/heads/fork/t3code >/dev/null
git fetch --no-tags t3code refs/heads/main:refs/heads/fork/t3code
new=$(git rev-parse --verify refs/heads/fork/t3code)
git merge-base --is-ancestor "$old" "$new"
git log --reverse --topo-order --format='%H %s' "$old..$new"
```

Equal IDs mean the sync is already complete. If the fetch would rewind the mirror, or the previous marker falls outside the fetched history, report the divergence and preserve the marker for reconciliation. A previous selective port can have entirely different commit IDs on Sunbringer's `main`.

## Decide and port

Keep one decision per upstream commit, including merge commits. Inspect the patch, its dependencies, and the corresponding implementation on Sunbringer. Record the SHA and one of **port**, **partial**, **already present**, or **skip**, or mark it **awaiting decision** until the user answers. For partials, identify the retained behavior and omitted hunks. Give the reason for each skip. Account for the whole range before advancing the marker.

- Keep supported self-hosted improvements and bug fixes. For example, a mixed commit might fix a Windows environment lookup and use it to read a removed analytics setting. Port the lookup and its relevant coverage. Check caller behavior for localhost, LAN, SSH and Tailscale where applicable.
- Do not guess either way when the fork policy and code do not settle whether a commit or feature should be ported, such as a feature that may count as a removed upstream service, a product-direction choice or a compatibility trade-off only the maintainer can make. Mark it **awaiting decision**, batch open questions rather than interrupting once per commit and continue with clear commits as far as dependency order allows while waiting. Ask the user. For each undecided item, give the upstream SHA and subject, what it changes, why it is ambiguous, the realistic options from **port**, **partial** with specific hunks, or **skip**, and a recommendation. Apply the user's answers and record them alongside the other decisions so they appear in the final report.
- Apply changes in dependency order. A clean patch can still restore deleted services through a manifest, lockfile, installer, translation or test fixture. Inspect newly added files and changed lines. Reconcile dependencies using Sunbringer's manifests and pinned package manager. For merge commits, account for any merge-only resolutions and apply each behavior once.
- Use Sunbringer's branding in new copy, configuration, URLs, environment variables and MCP tools. Check existing persisted keys, database migrations, wire routes and published package names against their readers before renaming them. Preserve existing users' data and client interoperability through an explicit compatibility path when needed. Regenerate catalogs when changing source strings.
- Commit the selected delta on the target with the repository's attribution trailers, including `Co-authored-by: Codex <noreply@openai.com>`. Stage only the port. Record upstream SHAs or the pinned range and exceptions so a later run can distinguish completed work from pending work, even if a run stops after committing.

## Verify and advance the marker

In the target checkout, with the port committed, record `verified_main=$(git rev-parse --verify refs/heads/main)` for the exact target being tested. If local edits could affect the checks, verify a clean checkout of that commit. Check the integrated diff against `start_main`. Run relevant regressions and `vp run check:changed "$start_main"` in that checkout. Follow the repository's client, translation and eval guidance for the surfaces touched. Fix and rerun failed checks. If a fix changes the target commit, capture its new ID and verify the fix. On a resumed run, include the earlier integration commits in the verification range.

Once all decisions are settled and applicable verification is complete, advance the marker. A fully reviewed range consisting only of skipped or already-present changes can also advance. An unfinished port, unanswered or unapplied user decision, unresolved failure or review-only run leaves the marker at its previous position.

With the recorded IDs, verify the branch tips and update the marker in one Git transaction. If another process moved a ref, re-read the tips and reconcile the new state before retrying.

```sh
set -eu
git update-ref -m "Record reviewed upstream range $old..$new" --stdin <<EOF_REFS
verify refs/heads/main $verified_main
verify refs/heads/fork/t3code $new
update refs/heads/trace/t3code $new $old
EOF_REFS
git rev-list --left-right --count refs/heads/trace/t3code...refs/heads/fork/t3code
```

Report the old and new upstream IDs, decision counts, any user decisions, main features and fixes, notable omissions, verification results and any unverified surfaces. For a completed sync, give the resulting Sunbringer commit and confirm the final comparison is `0 0`. For a review, give the proposed actions and the pinned range. For a large range, keep the per-commit list available alongside the short report.
