const assert = require("node:assert/strict");
const test = require("node:test");
const {
  assertCommitOnDefaultBranch,
  assertReleaseSource,
  assertNightlyOrder,
  shouldReleaseNightly,
} = require("./check-nightly-release.cjs");
const { RELEASE_PACKAGE_FILES } = require("./set-release-version.cjs");

const now = Date.parse("2026-09-05T12:00:00Z");
const hour = 60 * 60 * 1000;
const nightly = (hoursAgo, overrides = {}) => ({
  tagName: "v1.0.1-nightly.20260905.123",
  isDraft: false,
  publishedAt: new Date(now - hoursAgo * hour).toISOString(),
  ...overrides,
});

function releaseSourceFixture({
  comparisonStatus = "ahead",
  eventName = "workflow_dispatch",
  ref = "refs/heads/main",
  sha = "candidate",
} = {}) {
  const calls = [];
  return {
    calls,
    options: {
      context: {
        eventName,
        payload: { repository: { default_branch: "main" } },
        ref,
        repo: { owner: "example", repo: "app" },
        sha,
      },
      github: {
        rest: {
          repos: {
            async compareCommitsWithBasehead(params) {
              calls.push(params);
              return { data: { status: comparisonStatus } };
            },
          },
        },
      },
    },
  };
}

test("allows preview releases from any branch without consulting main", async () => {
  const { options, calls } = releaseSourceFixture({ ref: "refs/heads/feature" });
  await assertReleaseSource({ ...options, releaseChannel: "preview" });
  assert.equal(calls.length, 0);
});

for (const releaseChannel of ["stable", "nightly"]) {
  test(`rejects a manual ${releaseChannel} release from a feature branch`, async () => {
    const { options, calls } = releaseSourceFixture({ ref: "refs/heads/feature" });
    await assert.rejects(
      assertReleaseSource({ ...options, releaseChannel }),
      new RegExp(`${releaseChannel} releases must be dispatched from main`),
    );
    assert.equal(calls.length, 0);
  });
}

test("rejects a nightly pushed to a branch other than main", async () => {
  const { options, calls } = releaseSourceFixture({
    eventName: "push",
    ref: "refs/heads/feature",
  });
  await assert.rejects(
    assertReleaseSource({ ...options, releaseChannel: "nightly" }),
    /nightly releases must be pushed to main; pushed refs\/heads\/feature/,
  );
  assert.equal(calls.length, 0);
});

for (const [releaseChannel, ref] of [
  ["nightly", "refs/heads/main"],
  ["stable", "refs/tags/v1.0.0"],
]) {
  test(`accepts a ${releaseChannel} push of ${ref} once its commit is on main`, async () => {
    const { options, calls } = releaseSourceFixture({ eventName: "push", ref });
    await assertReleaseSource({ ...options, releaseChannel });
    assert.deepEqual(
      calls.map((call) => call.basehead),
      ["candidate...main"],
    );
  });
}

for (const comparisonStatus of ["behind", "diverged"]) {
  test(`rejects a release commit that is ${comparisonStatus} from main`, async () => {
    const { options } = releaseSourceFixture({ comparisonStatus, eventName: "push" });
    await assert.rejects(
      assertCommitOnDefaultBranch({ ...options, sha: "release-commit" }),
      new RegExp(`not contained in main \\(${comparisonStatus}\\)`),
    );
  });
}

// `pages` holds the GraphQL release pages; `releases` is shorthand for one page.
// `payload` is the push event: its head commit and the commits it carried.
function fixture({
  releases = [nightly(7)],
  pages = [releases],
  comparisonStatus = "ahead",
  payload = { head_commit: { message: "fix: a change" }, commits: [] },
  commitFiles = [],
  commitHeaders = {},
} = {}) {
  const calls = [];
  const commitCalls = [];
  const cursors = [];
  return {
    calls,
    commitCalls,
    cursors,
    options: {
      context: { payload, repo: { owner: "example", repo: "app" }, sha: "new" },
      core: { info() {} },
      github: {
        rest: {
          repos: {
            async compareCommitsWithBasehead(params) {
              calls.push(params);
              return { data: { status: comparisonStatus } };
            },
            async getCommit(params) {
              commitCalls.push(params);
              return { data: { sha: params.ref, files: commitFiles }, headers: commitHeaders };
            },
          },
        },
        async graphql(_query, { owner, repo, cursor }) {
          assert.deepEqual({ owner, repo }, { owner: "example", repo: "app" });
          cursors.push(cursor);
          const index = cursor === null ? 0 : Number(cursor);
          const hasNextPage = index + 1 < pages.length;
          return {
            repository: {
              releases: {
                nodes: pages[index],
                pageInfo: { hasNextPage, endCursor: hasNextPage ? String(index + 1) : null },
              },
            },
          };
        },
      },
    },
  };
}

const pushOf = (...commits) => ({ head_commit: commits.at(-1), commits });
const prepareCommit = (overrides = {}) => ({
  message: "chore(release): prepare v0.1.10",
  added: [],
  modified: [...RELEASE_PACKAGE_FILES],
  removed: [],
  ...overrides,
});
const manifestCommitFiles = (files = RELEASE_PACKAGE_FILES) =>
  files.map((filename) => ({ filename, status: "modified", previous_filename: null }));

for (const [name, releases] of [
  ["no release is published", []],
  [
    "only stable releases and drafts are published",
    [nightly(0, { tagName: "v1.0.0" }), nightly(0, { isDraft: true })],
  ],
]) {
  test(`releases the first nightly when ${name}`, async () => {
    const { options, calls } = fixture({ releases });
    assert.equal(await shouldReleaseNightly(options), true);
    assert.equal(calls.length, 0);
  });
}

test("releases a push minutes after the last nightly, with no cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { options, calls } = fixture({ releases: [nightly(0.05)] });
  assert.equal(await shouldReleaseNightly(options), true);
  assert.deepEqual(
    calls.map((call) => call.basehead),
    ["v1.0.1-nightly.20260905.123...new"],
  );
});

for (const message of [
  "[SKIP NIGHTLY] chore: tidy",
  "ci: retry [Skip Nightly]",
  "docs: fix a typo [skip nightly]\n\nA body that says nothing more.",
  "docs: fix a typo\n\n[skip nightly]",
  "docs: fix a typo\n\nA first paragraph.\n  [Skip Nightly]\t\nCo-authored-by: someone",
  "docs: fix a typo\r\n\r\n[skip nightly]\r\n",
]) {
  test(`skips without asking GitHub when the head commit says ${JSON.stringify(message)}`, async () => {
    const { options, calls, cursors } = fixture({ payload: pushOf({ message }) });
    assert.equal(await shouldReleaseNightly(options), false);
    assert.deepEqual([calls, cursors], [[], []]);
  });
}

// eba131d15a explained the marker in its body and must still have shipped a nightly.
for (const message of [
  "ci(release): automatically publish nightly on pushes to main\n\nSkip single-commit manifest-only release-prepare bumps and [skip nightly] commits.",
  "docs: explain opt-outs\n\n[skip nightly] in the subject skips the release.",
  "docs: explain opt-outs\n\nWrite `[skip nightly]` to skip one.",
]) {
  test(`releases when only body prose mentions the marker: ${JSON.stringify(message)}`, async () => {
    const { options, calls } = fixture({ payload: pushOf({ message }) });
    assert.equal(await shouldReleaseNightly(options), true);
    assert.equal(calls.length, 1);
  });
}

for (const [name, commit] of [
  ["the finalize version bump", prepareCommit()],
  ["a prerelease version bump", prepareCommit({ message: "chore(release): prepare v0.1.10-rc.1" })],
  [
    "a bump of one manifest with a commit body",
    prepareCommit({
      message: "chore(release): prepare v0.1.10\n\nBy hand before tagging.",
      modified: [RELEASE_PACKAGE_FILES[0]],
    }),
  ],
]) {
  test(`skips ${name} without asking GitHub`, async () => {
    const { options, calls, commitCalls, cursors } = fixture({ payload: pushOf(commit) });
    assert.equal(await shouldReleaseNightly(options), false);
    assert.deepEqual([calls, commitCalls, cursors], [[], [], []]);
  });
}

for (const [name, payload, commitFiles, expectedRef] of [
  [
    "a GitHub Actions push without commit file lists",
    pushOf({ id: "0cdb5b8cdc", message: "chore(release): prepare v0.1.12" }),
    manifestCommitFiles(),
    "0cdb5b8cdc",
  ],
  [
    "a GitHub Actions push with CRLF commit body and no commit id",
    pushOf({ message: "chore(release): prepare v0.1.12\r\n\r\nAutomated version bump." }),
    manifestCommitFiles([RELEASE_PACKAGE_FILES[0]]),
    "new",
  ],
  [
    "a push whose payload has empty commit file arrays",
    pushOf(prepareCommit({ id: "9636123aa8", modified: [] })),
    manifestCommitFiles(),
    "9636123aa8",
  ],
]) {
  test(`skips ${name} after verifying changed files via getCommit`, async () => {
    const { options, calls, commitCalls, cursors } = fixture({ payload, commitFiles });
    assert.equal(await shouldReleaseNightly(options), false);
    assert.deepEqual(commitCalls, [
      {
        owner: "example",
        repo: "app",
        ref: expectedRef,
        per_page: RELEASE_PACKAGE_FILES.length + 1,
      },
    ]);
    assert.deepEqual([calls, cursors], [[], []]);
  });
}

for (const [name, { payload, commitFiles = [], commitHeaders = {}, expectedCommitCalls = 1 }] of [
  [
    "a GitHub Actions release-prepare push that also changes another file",
    {
      payload: pushOf({ id: "0cdb5b8cdc", message: "chore(release): prepare v0.1.12" }),
      commitFiles: manifestCommitFiles([...RELEASE_PACKAGE_FILES, "README.md"]),
    },
  ],
  [
    "a multi-commit GitHub Actions push ending with a release-prepare commit",
    {
      payload: pushOf(
        { id: "aaa111", message: "fix: a change" },
        { id: "0cdb5b8cdc", message: "chore(release): prepare v0.1.12" },
      ),
      commitFiles: manifestCommitFiles(),
      expectedCommitCalls: 0,
    },
  ],
  [
    "a GitHub Actions release-prepare push with a file renamed from outside the manifests",
    {
      payload: pushOf({ id: "0cdb5b8cdc", message: "chore(release): prepare v0.1.12" }),
      commitFiles: [
        {
          filename: RELEASE_PACKAGE_FILES[0],
          previous_filename: "old-package.json",
          status: "renamed",
        },
      ],
    },
  ],
  [
    "a GitHub Actions release-prepare push with a manifest renamed to another path",
    {
      payload: pushOf({ id: "0cdb5b8cdc", message: "chore(release): prepare v0.1.12" }),
      commitFiles: [
        {
          filename: "apps/other/package.json",
          previous_filename: RELEASE_PACKAGE_FILES[0],
          status: "renamed",
        },
      ],
    },
  ],
  [
    "a GitHub Actions release-prepare push with a renamed file missing previous_filename",
    {
      payload: pushOf({ id: "0cdb5b8cdc", message: "chore(release): prepare v0.1.12" }),
      commitFiles: [{ filename: RELEASE_PACKAGE_FILES[0], status: "renamed" }],
    },
  ],
  [
    "a GitHub Actions release-prepare push whose commit has no changed files",
    {
      payload: pushOf({ id: "0cdb5b8cdc", message: "chore(release): prepare v0.1.12" }),
      commitFiles: [],
    },
  ],
  [
    "a GitHub Actions release-prepare push whose commit file list is paginated",
    {
      payload: pushOf({ id: "0cdb5b8cdc", message: "chore(release): prepare v0.1.12" }),
      commitFiles: manifestCommitFiles([RELEASE_PACKAGE_FILES[0]]),
      commitHeaders: {
        link: '<https://api.github.com/repos/example/app/commits/0cdb5b8cdc?page=2>; rel="next"',
      },
    },
  ],
]) {
  test(`releases ${name}`, async () => {
    const { options, calls, commitCalls } = fixture({ payload, commitFiles, commitHeaders });
    assert.equal(await shouldReleaseNightly(options), true);
    assert.equal(commitCalls.length, expectedCommitCalls);
    assert.equal(calls.length, 1);
  });
}

test("fails instead of releasing when GitHub cannot supply commit files for a release-prepare push", async () => {
  const { options } = fixture({
    payload: pushOf({ id: "0cdb5b8cdc", message: "chore(release): prepare v0.1.12" }),
  });
  options.github.rest.repos.getCommit = async () => {
    throw new Error("GitHub commit API unavailable");
  };
  await assert.rejects(shouldReleaseNightly(options), /GitHub commit API unavailable/);
});

for (const [name, payload] of [
  [
    "a version bump that also changes another file",
    pushOf(
      prepareCommit({ modified: [...RELEASE_PACKAGE_FILES, ".github/workflows/release.yml"] }),
    ),
  ],
  [
    "a push whose last commit is a version bump",
    pushOf({ message: "fix: a change", modified: ["apps/web/src/main.tsx"] }, prepareCommit()),
  ],
  ["a version bump that lists no changed files", pushOf(prepareCommit({ modified: [] }))],
  [
    "a release commit for a malformed version",
    pushOf(prepareCommit({ message: "chore(release): prepare v0.1" })),
  ],
]) {
  test(`releases ${name}`, async () => {
    const { options, calls } = fixture({ payload });
    assert.equal(await shouldReleaseNightly(options), true);
    assert.equal(calls.length, 1);
  });
}

test("compares against the newest nightly across every page", async () => {
  const { options, calls, cursors } = fixture({
    pages: [
      [nightly(1, { tagName: "v1.0.1-nightly.20260905.99" }), nightly(0, { tagName: "v1.0.0" })],
      [nightly(10), nightly(0, { isDraft: true, tagName: "v1.0.1-nightly.20260905.999" })],
    ],
  });
  assert.equal(await shouldReleaseNightly(options), true);
  assert.deepEqual(cursors, [null, "1"]);
  assert.deepEqual(
    calls.map((call) => call.basehead),
    ["v1.0.1-nightly.20260905.123...new"],
  );
});

test("fails instead of releasing when GitHub cannot supply release state", async () => {
  const { options } = fixture();
  options.github.graphql = async () => {
    throw new Error("GitHub unavailable");
  };
  await assert.rejects(shouldReleaseNightly(options), /GitHub unavailable/);
});

for (const status of ["identical", "behind", "diverged"]) {
  test(`skips a candidate commit that is ${status} relative to the last nightly`, async () => {
    const { options } = fixture({ comparisonStatus: status });
    assert.equal(await shouldReleaseNightly(options), false);
  });
}

const { resolveLatestNightlyCommit } = require("./check-nightly-release.cjs");

function nightlyCommitFixture({ releases, pages, commitSha = "abc123" }) {
  const refs = [];
  const { options } = fixture({ releases, pages });
  options.github.rest.repos.getCommit = async ({ ref }) => {
    refs.push(ref);
    return { data: { sha: commitSha } };
  };
  return { options, refs };
}

test("stable releases resolve the commit of the newest published nightly", async () => {
  const { options, refs } = nightlyCommitFixture({
    releases: [
      nightly(0, { tagName: "v1.0.1-nightly.20260905.100" }),
      nightly(1, { tagName: "v1.0.1-nightly.20260905.123" }),
      nightly(0, { tagName: "v1.0.0" }),
      nightly(0, { isDraft: true, tagName: "v1.0.1-nightly.20260905.999" }),
    ],
    commitSha: "deadbeef",
  });
  assert.deepEqual(await resolveLatestNightlyCommit(options), {
    tag: "v1.0.1-nightly.20260905.123",
    sha: "deadbeef",
    version: "1.0.1",
  });
  assert.deepEqual(refs, ["v1.0.1-nightly.20260905.123"]);
});

test("stable releases derive the version from legacy nightly tags", async () => {
  const { options } = nightlyCommitFixture({
    releases: [nightly(1, { tagName: "nightly-v0.9.0-nightly.20260905.5" })],
  });
  assert.equal((await resolveLatestNightlyCommit(options)).version, "0.9.0");
});

test("stable releases read every page, even after a recent nightly", async () => {
  const { options, refs } = nightlyCommitFixture({
    pages: [
      [nightly(2, { tagName: "v1.0.1-nightly.20260905.100" })],
      [nightly(1, { tagName: "v1.0.1-nightly.20260905.123" })],
    ],
  });
  assert.equal((await resolveLatestNightlyCommit(options)).tag, "v1.0.1-nightly.20260905.123");
  assert.deepEqual(refs, ["v1.0.1-nightly.20260905.123"]);
});

test("stable releases fail when no nightly is published", async () => {
  const { options } = nightlyCommitFixture({ releases: [nightly(1, { tagName: "v1.0.0" })] });
  await assert.rejects(resolveLatestNightlyCommit(options), /No published nightly found/);
});

const { readNightlyPointer, readNightlyUpdateFeed } = require("./check-nightly-release.cjs");

// GitHub percent-encodes tag names in the feed, and any tag in the repository takes a slot.
const atomEntry = (tag) =>
  `<entry><link rel="alternate" type="text/html" href="https://github.com/example/app/releases/tag/${encodeURIComponent(tag)}"/></entry>`;
const atomFeed = (tags) => new Response(`<feed>${tags.map(atomEntry).join("")}</feed>`);
const NEWEST = "v1.0.1-nightly.20260905.123";
const OLDER = "v1.0.1-nightly.20260905.100";

test("an older run cannot replace a shipped nightly, even on a different day", async () => {
  const { options } = fixture();
  await assert.rejects(
    assertNightlyOrder({ ...options, tag: "v1.0.1-nightly.20260906.100" }),
    /A newer nightly already shipped/,
  );
  await assertNightlyOrder({ ...options, tag: NEWEST });

  const inverted = fixture({
    releases: [
      nightly(2, { tagName: NEWEST }),
      nightly(1, { tagName: "v1.0.1-nightly.20260906.100" }),
    ],
  });
  await assert.rejects(
    assertNightlyOrder({ ...inverted.options, tag: "v1.0.1-nightly.20260907.110" }),
    new RegExp(`A newer nightly already shipped: ${NEWEST}`),
  );
  await assertNightlyOrder({ ...inverted.options, tag: "v1.0.1-nightly.20260907.124" });
});

function updateFeedFixture({ feed, pointer }) {
  const { options } = fixture({
    releases: [
      nightly(1),
      nightly(0, { tagName: OLDER }),
      nightly(0, { tagName: "v1.0.2-preview.1" }),
    ],
  });
  const pointers = [pointer].flat();
  options.fetch = async (url) => {
    if (url === "https://github.com/example/app/releases.atom") return feed;
    assert.equal(url, "https://github.com/example/app/releases/download/update-feed/nightly.json");
    const response = pointers.length > 1 ? pointers.shift() : pointers[0];
    return response instanceof Response ? response.clone() : response;
  };
  options.sleeps = [];
  options.sleep = async (ms) => void options.sleeps.push(ms);
  return options;
}

test("update feed check reads the pointer again after a stray error status", async () => {
  const options = updateFeedFixture({
    feed: atomFeed([NEWEST]),
    // `Response` refuses a status above 599, which GitHub has sent.
    pointer: [{ ok: false, status: 618 }, Response.json({ tag_name: NEWEST })],
  });
  const { pointerTag } = await readNightlyUpdateFeed(options);
  assert.equal(pointerTag, NEWEST);
  assert.deepEqual(options.sleeps, [10_000]);
});

test("pointer verification retries until the repaired tag is served and fails if it stays stale", async () => {
  const recovered = updateFeedFixture({
    feed: atomFeed([NEWEST]),
    // Release 6055 still served the replaced asset 20s after the upload.
    pointer: [
      ...Array(5).fill(Response.json({ tag_name: OLDER })),
      Response.json({ tag_name: NEWEST }),
    ],
  });
  assert.equal(await readNightlyPointer({ ...recovered, expectedTag: NEWEST }), NEWEST);
  assert.deepEqual(recovered.sleeps, Array(5).fill(10_000));

  const stuck = updateFeedFixture({
    feed: atomFeed([NEWEST]),
    pointer: Response.json({ tag_name: OLDER }),
  });
  await assert.rejects(
    readNightlyPointer({ ...stuck, expectedTag: NEWEST }),
    new RegExp(`Expected nightly\\.json to offer ${NEWEST}, got ${OLDER}`),
  );
  assert.deepEqual(stuck.sleeps, Array(17).fill(10_000));
});

const missing = () => new Response("Not Found", { status: 404 });
// HTTP 200, then the connection drops before the body arrives.
const brokenBody = () =>
  new Response(new ReadableStream({ start: (controller) => controller.error(new Error("reset")) }));
for (const [name, { feed, pointer }, expected] of [
  [
    "a nightly crowded out of the feed and a missing pointer",
    { feed: atomFeed(["v1.0.2-preview.1", "mobile-android-build/2.3.0/abc"]), pointer: missing() },
    { pointerTag: undefined, feedNightly: undefined },
  ],
  [
    "the first nightly in the feed, which is the one older installs take",
    { feed: atomFeed(["update-feed", OLDER, NEWEST]), pointer: Response.json({ tag_name: OLDER }) },
    { pointerTag: OLDER, feedNightly: OLDER },
  ],
  [
    "a malformed pointer as stale and an unreadable feed as naming nothing",
    { feed: new Response("", { status: 503 }), pointer: Response.json(null) },
    { pointerTag: undefined, feedNightly: undefined, unreadable: true },
  ],
  [
    "an HTML page with release links as an unreadable feed",
    {
      feed: new Response(
        `<html><feedback-form></feedback-form><a href="/example/app/releases/tag/${OLDER}">x</a></html>`,
      ),
      pointer: Response.json({ tag_name: NEWEST }),
    },
    { pointerTag: NEWEST, feedNightly: undefined, unreadable: true },
  ],
  [
    "the pointer when the feed's body fails to arrive",
    { feed: brokenBody(), pointer: Response.json({ tag_name: NEWEST }) },
    { pointerTag: NEWEST, feedNightly: undefined, unreadable: true },
  ],
]) {
  test(`update feed check reports ${name}`, async () => {
    const { tag, pointerTag, feedNightly, feedTags } = await readNightlyUpdateFeed(
      updateFeedFixture({ feed, pointer }),
    );
    const { unreadable = false, ...named } = expected;
    assert.deepEqual({ tag, pointerTag, feedNightly }, { tag: NEWEST, ...named });
    assert.equal(feedTags === undefined, unreadable);
  });
}

for (const [name, pointer, error] of [
  ["answers with an error", () => new Response("", { status: 503 }), /pointer answered HTTP 503/],
  ["drops the connection", brokenBody, /reset/],
]) {
  test(`update feed check does not call a pointer stale when GitHub ${name}`, async () => {
    const options = updateFeedFixture({ feed: atomFeed([NEWEST]), pointer: pointer() });
    await assert.rejects(readNightlyUpdateFeed(options), error);
  });
}
