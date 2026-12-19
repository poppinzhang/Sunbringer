const { RELEASE_PACKAGE_FILES } = require("./set-release-version.cjs");

const RELEASE_PREPARE_MESSAGE = /^chore\(release\): prepare v\d+\.\d+\.\d+(?:[.-][0-9A-Za-z.-]+)?$/;
// Anywhere in the subject, or alone on a body line. Body prose that mentions the
// marker, such as a commit describing this check, must still release.
const SKIP_NIGHTLY = /\[skip nightly\]/i;
const SKIP_NIGHTLY_LINE = /^[ \t]*\[skip nightly\][ \t]*$/im;

function repositoryDefaultBranch(context) {
  const branch = context.payload.repository?.default_branch;
  if (!branch) {
    throw new Error("GitHub did not provide the repository default branch.");
  }
  return branch;
}

async function assertCommitOnDefaultBranch({ github, context, sha }) {
  const defaultBranch = repositoryDefaultBranch(context);
  const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({
    ...context.repo,
    basehead: `${sha}...${defaultBranch}`,
    per_page: 1,
  });
  if (comparison.status !== "ahead" && comparison.status !== "identical") {
    throw new Error(
      `Release commit ${sha} is not contained in ${defaultBranch} (${comparison.status}).`,
    );
  }
}

async function assertReleaseSource({ github, context, releaseChannel }) {
  if (releaseChannel === "preview") return;
  if (releaseChannel !== "stable" && releaseChannel !== "nightly") {
    throw new Error(`Unsupported release channel: ${releaseChannel}`);
  }

  const defaultBranch = repositoryDefaultBranch(context);
  const defaultRef = `refs/heads/${defaultBranch}`;
  if (context.eventName === "workflow_dispatch" && context.ref !== defaultRef) {
    throw new Error(
      `${releaseChannel} releases must be dispatched from ${defaultBranch}; selected ${context.ref}. Use the preview channel for branch builds.`,
    );
  }
  if (
    context.eventName === "push" &&
    context.ref.startsWith("refs/heads/") &&
    context.ref !== defaultRef
  ) {
    throw new Error(
      `${releaseChannel} releases must be pushed to ${defaultBranch}; pushed ${context.ref}.`,
    );
  }

  await assertCommitOnDefaultBranch({ github, context, sha: context.sha });
}

function nightlyVersion(tag) {
  const match = /^(?:nightly-)?v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)$/.exec(tag);
  return match?.slice(1).map(Number);
}

function compareNightlies(left, right) {
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

// Only the three fields the gate reads. The REST list also returns every asset,
// which made a full scan tens of megabytes.
const RELEASES_QUERY = `
  query ($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      releases(first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
        pageInfo { hasNextPage endCursor }
        nodes { tagName isDraft publishedAt }
      }
    }
  }
`;

// A retry can publish an older version last. Match updater version order across all pages.
async function findLatestNightly({ github, context }) {
  let latest;
  let latestRun;
  let cursor = null;
  do {
    const { repository } = await github.graphql(RELEASES_QUERY, { ...context.repo, cursor });
    const { nodes, pageInfo } = repository.releases;
    for (const release of nodes) {
      if (release.isDraft || !release.publishedAt) continue;
      const version = nightlyVersion(release.tagName);
      if (!version) continue;
      if (!latest || compareNightlies(version, latest.version) > 0) {
        latest = { ...release, version };
      }
      if (!latestRun || version.at(-1) > latestRun.version.at(-1)) {
        latestRun = { ...release, version };
      }
    }
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);
  return latest && { ...latest, latestRun };
}

async function assertNightlyOrder({ github, context, tag }) {
  const candidate = nightlyVersion(tag);
  if (!candidate) throw new Error(`Invalid nightly tag: ${tag}`);
  const latest = await findLatestNightly({ github, context });
  if (!latest) return;

  // A full rerun can regenerate the date after midnight, but keeps its original run number.
  if (compareNightlies(candidate, latest.version) < 0) {
    throw new Error(
      `Refusing to publish ${tag}. A newer nightly already shipped: ${latest.tagName}.`,
    );
  }
  if (candidate.at(-1) < latest.latestRun.version.at(-1)) {
    throw new Error(
      `Refusing to publish ${tag}. A newer nightly already shipped: ${latest.latestRun.tagName}.`,
    );
  }
}

function isManifestCommitFile(file) {
  if (!RELEASE_PACKAGE_FILES.includes(file?.filename)) return false;
  if (file.previous_filename != null && !RELEASE_PACKAGE_FILES.includes(file.previous_filename)) {
    return false;
  }
  if ((file.status === "renamed" || file.status === "copied") && !file.previous_filename) {
    return false;
  }
  return true;
}

// A push that only bumps the release manifests ships no new code: `finalize`
// pushes it after a stable release, or a maintainer pushes it just before the tag.
// GitHub Actions omits commit file lists from push payloads, so fall back to the
// commit API when the payload lists none.
async function isReleasePreparePush({ github, context }) {
  const commits = context.payload?.commits;
  if (commits?.length !== 1) return false;
  const [commit] = commits;
  const subject = commit?.message?.split(/\r?\n/, 1)[0] ?? "";
  if (!RELEASE_PREPARE_MESSAGE.test(subject)) return false;

  const payloadFiles = [
    ...(commit.added ?? []),
    ...(commit.modified ?? []),
    ...(commit.removed ?? []),
  ];
  if (payloadFiles.length > 0) {
    return payloadFiles.every((file) => RELEASE_PACKAGE_FILES.includes(file));
  }

  const ref = commit.id || context.sha;
  if (!ref) return false;
  const { data, headers } = await github.rest.repos.getCommit({
    ...context.repo,
    ref,
    per_page: RELEASE_PACKAGE_FILES.length + 1,
  });
  const linkHeader = headers?.link ?? headers?.Link ?? "";
  if (/\brel="next"/i.test(linkHeader)) return false;
  const files = Array.isArray(data?.files) ? data.files : [];
  return (
    files.length > 0 &&
    files.length <= RELEASE_PACKAGE_FILES.length &&
    files.every(isManifestCommitFile)
  );
}

async function shouldReleaseNightly({ github, context, core }) {
  const headMessage = context.payload?.head_commit?.message ?? "";
  const subject = headMessage.split("\n", 1)[0];
  if (SKIP_NIGHTLY.test(subject) || SKIP_NIGHTLY_LINE.test(headMessage)) {
    core.info("The head commit asks to [skip nightly]. Skipping.");
    return false;
  }
  if (await isReleasePreparePush({ github, context })) {
    core.info(
      "This push only prepares a release version. Its tag publishes the release. Skipping.",
    );
    return false;
  }

  const lastNightly = await findLatestNightly({ github, context });
  if (!lastNightly) {
    core.info("No published nightly found. Proceeding with release.");
    return true;
  }

  const tag = lastNightly.tagName;
  const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({
    ...context.repo,
    basehead: `${tag}...${context.sha}`,
    per_page: 1,
  });
  if (comparison.status !== "ahead") {
    core.info(`Candidate commit is ${comparison.status} relative to ${tag}. Skipping.`);
    return false;
  }

  core.info(`New commits since ${tag}. Proceeding with release.`);
  return true;
}

async function resolveLatestNightlyCommit({ github, context, core }) {
  const lastNightly = await findLatestNightly({ github, context });
  if (!lastNightly) {
    throw new Error("No published nightly found. Stable releases build the latest nightly commit.");
  }

  const tag = lastNightly.tagName;
  const { data: commit } = await github.rest.repos.getCommit({ ...context.repo, ref: tag });
  const version = lastNightly.version.slice(0, 3).join(".");
  core.info(`Latest nightly ${tag} shipped ${commit.sha} as a preview of ${version}.`);
  return { tag, sha: commit.sha, version };
}

async function readNightlyPointer({
  context,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  expectedTag,
}) {
  const base = `https://github.com/${context.repo.owner}/${context.repo.repo}`;
  // Uploading deletes the old asset first. A download error must never trigger a rewrite.
  // On read-back, GitHub can serve the replaced asset for more than 20s, so allow ~3 minutes.
  const attempts = expectedTag ? 18 : 3;
  for (let attempt = 1; ; attempt++) {
    try {
      const pointer = await fetch(`${base}/releases/download/update-feed/nightly.json`, {
        signal: AbortSignal.timeout(30_000),
      });
      if (!pointer.ok && pointer.status !== 404) {
        throw new Error(`The update-feed pointer answered HTTP ${pointer.status}.`);
      }
      let tag;
      if (pointer.ok) {
        const body = await pointer.text();
        try {
          tag = JSON.parse(body)?.tag_name;
        } catch {}
      }
      if (expectedTag && tag !== expectedTag) {
        throw new Error(`Expected nightly.json to offer ${expectedTag}, got ${tag ?? "no tag"}.`);
      }
      return tag;
    } catch (error) {
      if (attempt === attempts) throw error;
      await sleep(10_000);
    }
  }
}

async function readNightlyUpdateFeed({ github, context, fetch = globalThis.fetch, sleep }) {
  const latest = await findLatestNightly({ github, context });
  if (!latest) return {};

  const pointerTag = await readNightlyPointer({ context, fetch, sleep });
  const result = { tag: latest.tagName, pointerTag };

  // Older installs take the first nightly from GitHub's ten most recent tags.
  const base = `https://github.com/${context.repo.owner}/${context.repo.repo}`;
  try {
    const feed = await fetch(`${base}/releases.atom`, { signal: AbortSignal.timeout(30_000) });
    const body = feed.ok ? await feed.text() : "";
    if (!/<feed[\s>]/.test(body)) return result;
    const feedTags = Array.from(body.matchAll(/href="[^"]*\/releases\/tag\/([^"]+)"/g), (match) =>
      decodeURIComponent(match[1]),
    );
    const feedNightly = feedTags.find((tag) => /^v?\d+\.\d+\.\d+-nightly\./.test(tag));
    return { ...result, feedTags, feedNightly };
  } catch {
    return result;
  }
}

module.exports = {
  assertCommitOnDefaultBranch,
  assertReleaseSource,
  assertNightlyOrder,
  shouldReleaseNightly,
  resolveLatestNightlyCommit,
  readNightlyUpdateFeed,
  readNightlyPointer,
};
