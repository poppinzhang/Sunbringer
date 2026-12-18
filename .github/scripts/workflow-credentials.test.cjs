const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const { setMobileVersion } = require("./set-mobile-version.cjs");
const { RELEASE_PACKAGE_FILES, setReleaseVersion } = require("./set-release-version.cjs");

const read = (path) => readFileSync(join(__dirname, "..", path), "utf8");

function jobs(path) {
  const body = read(path).split(/^jobs:\n/m)[1];
  const found = {};
  for (const block of body.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

const steps = (block) => block.split(/^ {4,6}- /m).slice(1);
const runsProjectCode = (block) =>
  /setup-vp@|setup-ci-deps|eas-local-build|expo-github-action|\b(?:vp|pnpm|npm|npx|eas) /.test(
    block,
  );

test("npm publishing is bound to the environment that admits only main and v* tags", () => {
  const publish = jobs("workflows/release.yml").publish_cli;
  assert.match(publish, /^ {6}id-token: write$/m);
  assert.match(publish, /^ {4}environment: production$/m);
});

const mobileWorkflows = [
  "workflows/mobile-eas-preview.yml",
  "workflows/mobile-eas-preview-build.yml",
  "workflows/mobile-eas-production.yml",
  "workflows/mobile-eas-production-build.yml",
];

for (const path of mobileWorkflows) {
  test(`${path}: no job that installs or builds can push to the repository`, () => {
    for (const [name, block] of Object.entries(jobs(path))) {
      if (/^ {4}uses: /m.test(block)) continue;
      const writes = /contents: write|write-all|record-build-tag|create-github-app-token/.test(
        block,
      );
      assert.match(block, /^ {4}permissions:\n/m, `${name} declares its permissions`);
      assert.ok(!(writes && runsProjectCode(block)), `${name} holds a write token and runs code`);
    }
  });
}

test("the build record is pushed by the record job of each build workflow", () => {
  for (const path of [
    "workflows/mobile-eas-preview-build.yml",
    "workflows/mobile-eas-production-build.yml",
  ]) {
    const { record, ...builds } = jobs(path);
    assert.match(record, /uses: \.\/\.github\/actions\/record-build-tag/);
    assert.match(record, /^ {6}contents: write/m);
    for (const block of Object.values(builds)) assert.match(block, /^ {6}contents: read$/m);
  }
});

test("jobs that push run this workflow's own actions", () => {
  for (const file of mobileWorkflows) {
    for (const [name, block] of Object.entries(jobs(file))) {
      if (!/contents: write|create-github-app-token/.test(block)) continue;
      const jobSteps = steps(block);
      const checkout = jobSteps.findIndex((step) => /^ +ref: .*\b(?:inputs|needs)\./m.test(step));
      if (checkout === -1) continue;
      const local = jobSteps.slice(checkout).filter((step) => /^ +uses: \.\//m.test(step));
      assert.equal(local.length, 0, `${file} ${name} runs a local action from another checkout`);
    }
  }
});

const recordScript = read("actions/record-build-tag/action.yml")
  .split(/^ {6}run: \|\n/m)[1]
  .replace(/^ {8}/gm, "")
  .replace(/^remote=.*$/m, 'remote="$TEST_REMOTE"');

function recordTag(commitOf, failedFetches = 0) {
  const directory = mkdtempSync(join(tmpdir(), "t3-record-tag-"));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    const remote = join(directory, "remote.git");
    const work = join(directory, "work");
    git(directory, "init", "--quiet", "--bare", remote);
    git(directory, "init", "--quiet", "--initial-branch=main", work);
    const commit = (message) => {
      git(
        work,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        message,
      );
      return git(work, "rev-parse", "HEAD");
    };
    const shas = { first: commit("first") };
    shas.head = commit("second");
    git(work, "push", "--quiet", remote, "main");
    git(work, "checkout", "--quiet", "--detach");
    shas.elsewhere = commit("not on main");
    git(work, "push", "--quiet", remote, "HEAD:refs/heads/other");
    git(work, "checkout", "--quiet", "main");
    // The first fetches fail, and the waits between attempts are skipped.
    const bin = join(directory, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/bash\nif [ "$1" = fetch ] && [ "$(wc -l < "$FETCHES")" -lt "$FAILED_FETCHES" ]; then echo x >> "$FETCHES"; exit 1; fi\nexec "$REAL_GIT" "$@"\n`,
    );
    writeFileSync(join(bin, "sleep"), "#!/bin/bash\n");
    chmodSync(join(bin, "git"), 0o755);
    chmodSync(join(bin, "sleep"), 0o755);
    writeFileSync(join(directory, "fetches"), "");
    const result = spawnSync("bash", ["-c", recordScript], {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        REAL_GIT: execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim(),
        FETCHES: join(directory, "fetches"),
        FAILED_FETCHES: String(failedFetches),
        HOME: directory,
        TEST_REMOTE: remote,
        GITHUB_REF: "refs/heads/main",
        TAG: "build/1",
        MESSAGE: "",
        REPLACE: "false",
        COMMIT: commitOf(shas),
      },
    });
    const tagged = git(directory, "ls-remote", remote, "refs/tags/build/1").split(/\s/)[0];
    return { status: result.status, tagged, shas };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the build record tags the named commit only when it is on the workflow's ref", () => {
  const onRef = recordTag((shas) => shas.first);
  assert.deepEqual([onRef.status, onRef.tagged], [0, onRef.shas.first]);
  const retried = recordTag((shas) => shas.first, 2);
  assert.deepEqual([retried.status, retried.tagged], [0, retried.shas.first]);
  assert.equal(recordTag((shas) => shas.first, 3).status, 1);
  const head = recordTag(() => "");
  assert.deepEqual([head.status, head.tagged], [0, head.shas.head]);
  for (const commitOf of [(shas) => shas.elsewhere, () => "main", () => "0".repeat(40)]) {
    const refused = recordTag(commitOf);
    assert.deepEqual([refused.status, refused.tagged], [1, ""]);
  }
});

test("the store build record job runs the workflow's own action and passes the built commit as data", () => {
  const { record } = jobs("workflows/mobile-eas-production-build.yml");
  assert.doesNotMatch(record, /^ +ref: /m);
  assert.match(record, /^ {10}commit: \$\{\{ inputs\.sha \}\}$/m);
});

test("the version override token covers this repository only", () => {
  const { version, production } = jobs("workflows/mobile-eas-production.yml");
  const mint = steps(version).find((step) => step.includes("create-github-app-token"));
  assert.doesNotMatch(mint, /^\s+(?:owner|repositories):/m);
  assert.match(mint, /^\s+permission-contents: write$/m);
  assert.doesNotMatch(production, /RELEASE_APP|create-github-app-token/);
});

test("the release version bump is pushed by a job that installs nothing, with a token for this repository only", () => {
  const { finalize } = jobs("workflows/release.yml");
  const mint = steps(finalize).find((step) => step.includes("create-github-app-token"));
  assert.doesNotMatch(mint, /^\s+(?:owner|repositories):/m);
  assert.match(mint, /^\s+permission-contents: write$/m);
  assert.ok(!runsProjectCode(finalize), "finalize holds a write token and runs code");
  assert.match(finalize, /run: node \.github\/scripts\/set-release-version\.cjs /);
});

test("the Vite+ toolchain is cached before the job installs or runs project code", () => {
  const names = Array.from(
    read("actions/setup-ci-deps/action.yml").matchAll(
      /^ {4}- name: (.+)\n(?: {6}.*\n)*? {6}uses: (\S+)|^ {4}- name: (.+)$/gm,
    ),
    (match) => ({ name: match[1] ?? match[3], uses: match[2] ?? "" }),
  );
  const index = (name) => names.findIndex((step) => step.name === name);
  assert.match(names[index("Restore Vite+")].uses, /^actions\/cache\/restore@/);
  assert.match(names[index("Save Vite+")].uses, /^actions\/cache\/save@/);
  assert.ok(index("Save Vite+") < index("Resolve pnpm store"));
  assert.ok(index("Save Vite+") < index("Install dependencies"));
  // The combined action saves at the end of the job, after everything ran.
  assert.ok(names.every((step) => !step.uses.startsWith("actions/cache@")));
});

const forkPreview = jobs("workflows/mobile-eas-preview-fork.yml");
const forkPreviewScript = (id) =>
  new (Object.getPrototypeOf(async () => {}).constructor)(
    "github",
    "context",
    "core",
    steps(forkPreview.request)
      .find((step) => step.startsWith(`id: ${id}\n`))
      .split(/^ {10}script: \|\n/m)[1]
      .split(/^ {0,11}\S/m)[0]
      .replace(/^ {12}/gm, ""),
  );
const consume = forkPreviewScript("consume");
const pin = forkPreviewScript("pin");
const forkPreviewEnvironment = /^ {10}ENVIRONMENT: (\S+)$/m.exec(forkPreview.request)[1];

test("a fork preview is requested by a job that reads no secrets and checks out nothing", () => {
  const { request } = forkPreview;
  assert.match(request, /^ {6}vars\.MOBILE_RELEASE == 'true' &&$/m);
  assert.doesNotMatch(request, /secrets\.|actions\/checkout|^ {4}environment:/m);
  assert.ok(!runsProjectCode(request), "request runs project code");
  assert.match(request, /^ {6}sha: \$\{\{ steps\.pin\.outputs\.sha \}\}$/m);
  const pinStep = steps(request).find((step) => step.startsWith("id: pin\n"));
  assert.match(pinStep, /^ {8}if: steps\.consume\.outputs\.consumed == 'true'$/m);
});

test("every fork preview job that reads a secret or runs the PR's code waits in the environment and builds the requested commit", () => {
  const { request: _request, comment, ...gated } = forkPreview;
  assert.deepEqual(Object.keys(gated), ["preview", "android-build", "ios-build"]);
  for (const [name, block] of Object.entries(gated)) {
    assert.match(block, /^ {4}needs: (?:request|\[request, preview\])$/m, name);
    assert.ok(
      block.includes(`\n    environment:\n      name: ${forkPreviewEnvironment}\n`),
      `${name} waits in ${forkPreviewEnvironment}`,
    );
    assert.doesNotMatch(block, /github\.event\.pull_request\.head/, name);
    const refs = Array.from(block.matchAll(/^ {10}ref: (.+)$/gm), (match) => match[1]);
    assert.deepEqual(refs, ["${{ needs.request.outputs.sha }}"], name);
    const jobSteps = steps(block);
    assert.match(jobSteps[0], /^name: Confirm the PR is still open\n/, name);
    assert.ok(jobSteps.findIndex((step) => /secrets\.|actions\/checkout/.test(step)) > 0, name);
  }
  assert.match(gated.preview, /^ {4}if: needs\.request\.outputs\.sha != ''$/m);
  assert.doesNotMatch(comment, /secrets\.|^ +ref: |github\.event\.pull_request\.head/m);
});

async function runPin(environment, sha = "a".repeat(40)) {
  const outputs = {};
  const written = { comments: [], summary: "", failed: "" };
  await pin(
    {
      async request(route, params) {
        assert.equal(route, "GET /repos/{owner}/{repo}/environments/{environment_name}");
        assert.equal(params.environment_name, forkPreviewEnvironment);
        if (!environment) throw Object.assign(new Error("missing"), { status: 404 });
        return { data: environment };
      },
      rest: { issues: { createComment: async ({ body }) => written.comments.push(body) } },
    },
    {
      repo: { owner: "example", repo: "app" },
      serverUrl: "https://github.example",
      runId: 99,
      payload: { sender: { login: "labeler" }, pull_request: { number: 7, head: { sha } } },
    },
    {
      setFailed: (message) => (written.failed = message),
      setOutput: (name, value) => (outputs[name] = value),
      summary: {
        addRaw(text) {
          written.summary += text;
          return this;
        },
        async write() {},
      },
    },
  );
  return { outputs, ...written };
}

test("a fork preview request names the commit where the reviewer reads it", async () => {
  process.env.ENVIRONMENT = forkPreviewEnvironment;
  const sha = "a".repeat(40);
  const reviewers = { type: "required_reviewers", reviewers: [{ type: "Team" }] };
  const named = await runPin({ protection_rules: [{ type: "branch_policy" }, reviewers] });
  assert.deepEqual(named.outputs, { sha });
  assert.equal(named.failed, "");
  assert.deepEqual(named.comments, [named.summary]);
  assert.ok(named.summary.includes(`https://github.example/example/app/pull/7/commits/${sha}`));
  assert.ok(named.summary.includes("https://github.example/example/app/actions/runs/99"));
  // Quoted, or YAML would end the title at the " #".
  assert.match(
    read("workflows/mobile-eas-preview-fork.yml"),
    /^run-name: "\$\{\{ .*format\('Mobile preview of #\{0\} at \{1\}', github\.event\.pull_request\.number, github\.event\.pull_request\.head\.sha\) \|\| '' \}\}"$/m,
  );
});

test("a fork preview request builds nothing unless the environment has required reviewers", async () => {
  process.env.ENVIRONMENT = forkPreviewEnvironment;
  for (const environment of [
    undefined,
    {},
    { protection_rules: [] },
    { protection_rules: [{ type: "branch_policy" }, { type: "wait_timer", wait_timer: 5 }] },
    { protection_rules: [{ type: "required_reviewers", reviewers: [] }] },
  ]) {
    const refused = await runPin(environment);
    assert.deepEqual([refused.outputs, refused.comments, refused.summary], [{}, [], ""]);
    assert.match(refused.failed, /no required reviewers/);
  }
  const noCommit = await runPin(
    { protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User" }] }] },
    "main",
  );
  assert.deepEqual([noCommit.outputs, noCommit.comments], [{}, []]);
  assert.match(noCommit.failed, /no head commit/);
});

async function runConsume(permission, removeStatus, removed = []) {
  const outputs = {};
  await consume(
    {
      rest: {
        repos: {
          async getCollaboratorPermissionLevel({ username }) {
            assert.equal(username, "labeler");
            if (permission === undefined) throw Object.assign(new Error("denied"), { status: 403 });
            return { data: { permission } };
          },
        },
        issues: {
          async removeLabel(params) {
            if (removeStatus) throw Object.assign(new Error("gone"), { status: removeStatus });
            removed.push(params.name);
          },
        },
      },
    },
    {
      repo: { owner: "example", repo: "app" },
      payload: {
        sender: { login: "labeler" },
        label: { name: "deploy" },
        pull_request: { number: 7 },
      },
    },
    { info() {}, warning() {}, setOutput: (name, value) => (outputs[name] = value) },
  );
  return { outputs, removed };
}

for (const [permission, consumed] of [
  ["admin", "true"],
  ["maintain", "true"],
  ["write", "true"],
  ["triage", "false"],
  ["read", "false"],
  ["none", "false"],
]) {
  test(`a fork preview label from ${permission} access is removed and ${consumed === "true" ? "builds" : "builds nothing"}`, async () => {
    assert.deepEqual(await runConsume(permission), {
      outputs: { consumed },
      removed: ["deploy"],
    });
  });
}

test("a fork preview label is removed even when the access lookup fails", async () => {
  const removed = [];
  await assert.rejects(runConsume(undefined, undefined, removed), { status: 403 });
  assert.deepEqual(removed, ["deploy"]);
});

test("a fork preview label removed before the run builds nothing", async () => {
  assert.deepEqual(await runConsume("admin", 404), { outputs: { consumed: "false" }, removed: [] });
});

test("a version override rewrites only the app version", () => {
  const config = read("../apps/mobile/app.config.ts");
  const next = setMobileVersion(config, "9.8.7");
  assert.match(next, /^ {2}version: repoEnv\.SUNBRINGER_MOBILE_VERSION \?\? "9\.8\.7",$/m);
  assert.equal(setMobileVersion(next, "9.8.7"), next);
  assert.deepEqual(
    next.split("\n").filter((line, index) => line !== config.split("\n")[index]).length,
    1,
  );
  for (const version of ["", "1", "1.2.3.4", "1.2-beta", '1.2", extra: "x']) {
    assert.throws(() => setMobileVersion(config, version), /two or three dot-separated integers/);
  }
  assert.throws(() => setMobileVersion("export default {};", "1.2.3"), /Could not update/);
});

test("a release version bump rewrites only the version of each release manifest", () => {
  const listed = /releasePackageFiles = \[\n([^\]]+)\]/.exec(
    read("../scripts/lib/tagged-source-version.ts"),
  )[1];
  assert.deepEqual(
    RELEASE_PACKAGE_FILES,
    Array.from(listed.matchAll(/"([^"]+)"/g), (m) => m[1]),
  );
  for (const file of RELEASE_PACKAGE_FILES) {
    const manifest = read(`../${file}`);
    const next = setReleaseVersion(manifest, "98.7.6");
    assert.equal(JSON.parse(next).version, "98.7.6");
    assert.deepEqual(
      { ...JSON.parse(next), version: "" },
      { ...JSON.parse(manifest), version: "" },
    );
    assert.equal(setReleaseVersion(next, "98.7.6"), next);
    assert.deepEqual(
      next.split("\n").filter((line, index) => line !== manifest.split("\n")[index]).length,
      1,
    );
  }
  for (const version of ["", "1", "1.2", "v1.2.3", '1.2.3", "x": "y']) {
    assert.throws(() => setReleaseVersion('{\n  "version": "1.0.0"\n}\n', version), /Invalid/);
  }
  assert.equal(
    setReleaseVersion('{\n  "version": "1.0.0"\n}\n', "1.2.3-rc.1"),
    '{\n  "version": "1.2.3-rc.1"\n}\n',
  );
  assert.throws(() => setReleaseVersion('{\n  "name": "x"\n}\n', "1.2.3"), /exactly one/);
});

const releaseWorkflow = read("workflows/release.yml");
const releaseJobs = jobs("workflows/release.yml");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

// Runs a workflow expression with GitHub's comparisons mapped onto JavaScript's.
function evaluate(source, { event, refType, channel, vars = {}, needs = {} }) {
  const body = source
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
    .replace(/([!=])=/g, "$1==");
  const scope = {
    github: { repository: "poppinzhang/Sunbringer", event_name: event, ref_type: refType },
    inputs: { channel },
    vars,
    needs,
    failure: () => false,
    cancelled: () => false,
  };
  return new Function(...Object.keys(scope), `return (${body});`)(...Object.values(scope));
}

const jobIf = (block) => {
  const match = /^ {4}if: (?:\|\n((?: {6}.*\n)+)|(.+)\n)/m.exec(block);
  return (match[1] ?? match[2]).replace(/\s+/g, " ");
};

const branchPush = { event: "push", refType: "branch" };
const tagPush = { event: "push", refType: "tag" };
const dispatch = (channel) => ({ event: "workflow_dispatch", refType: "branch", channel });

test("release runs on pushes to main and stable version tags, and on no schedule", () => {
  const on = /^on:\n((?: .*\n|\n)+)/m.exec(releaseWorkflow)[1];
  const push = /^ {2}push:\n((?: {4}.*\n)+)/m.exec(on)[1];
  assert.equal(
    push,
    [
      "    branches: [main]",
      "    tags:",
      '      - "v*.*.*"',
      '      - "!v*-nightly.*"',
      '      - "!v*-preview.*"',
      "",
    ].join("\n"),
  );
  assert.doesNotMatch(on, /schedule:|cron:/);
  assert.match(on, /^ {2}workflow_dispatch:\n/m);
  assert.match(on, /options:\n {10}- preview\n {10}- stable\n {10}- nightly\n/);
});

test("pushes to main queue with nightlies, and tag pushes and stable dispatches with stable", () => {
  const concurrency = /^concurrency:\n((?: {2}.*\n)+)/m.exec(releaseWorkflow)[1];
  assert.match(concurrency, /^ {2}cancel-in-progress: false$/m);
  assert.match(concurrency, /^ {2}queue: max$/m);
  const group = /^ {2}group: release-(\$\{\{.*\}\})$/m.exec(concurrency)[1];
  for (const [run, expected] of [
    [branchPush, "nightly"],
    [dispatch("nightly"), "nightly"],
    [dispatch("preview"), "nightly"],
    [tagPush, "stable"],
    [dispatch("stable"), "stable"],
  ]) {
    assert.equal(evaluate(group, run), expected, JSON.stringify(run));
  }
});

test("PAUSE_NIGHTLY pauses pushes to main, never tag pushes or manual releases", () => {
  const gate = jobIf(releaseJobs.resolve_commit);
  const paused = { vars: { PAUSE_NIGHTLY: "true" } };
  assert.equal(evaluate(gate, branchPush), true);
  assert.equal(evaluate(gate, { ...branchPush, ...paused }), false);
  for (const run of [tagPush, dispatch("nightly"), dispatch("stable"), dispatch("preview")]) {
    assert.equal(evaluate(gate, { ...run, ...paused }), true, JSON.stringify(run));
  }
});

test("a push to main publishes only when resolve_commit found a nightly due", () => {
  const gate = jobIf(releaseJobs.preflight);
  const needs = (has_changes) => ({
    resolve_commit: { result: "success", outputs: { has_changes } },
  });
  assert.equal(evaluate(gate, { ...branchPush, needs: needs("true") }), true);
  assert.equal(evaluate(gate, { ...branchPush, needs: needs("false") }), false);
  for (const run of [tagPush, dispatch("nightly"), dispatch("stable")]) {
    assert.equal(evaluate(gate, { ...run, needs: needs("") }), true, JSON.stringify(run));
  }
});

const resolveCommitScript = new AsyncFunction(
  "require",
  "github",
  "context",
  "core",
  "process",
  steps(releaseJobs.resolve_commit)
    .find((step) => step.startsWith("id: resolve\n"))
    .split(/^ {10}script: \|\n/m)[1]
    .split(/^ {0,11}\S/m)[0]
    .replace(/^ {12}/gm, ""),
);

async function resolveCommit(context, { channel = "", hasChanges = true } = {}) {
  const outputs = {};
  const calls = [];
  const nightlyRelease = {
    async assertReleaseSource({ releaseChannel }) {
      calls.push(`source:${releaseChannel}`);
    },
    async shouldReleaseNightly() {
      calls.push("due");
      return hasChanges;
    },
    async resolveLatestNightlyCommit() {
      calls.push("latest");
      return { tag: "v1.0.1-nightly.20261213.7", sha: "nightly", version: "1.0.1" };
    },
    async assertCommitOnDefaultBranch({ sha }) {
      calls.push(`on-main:${sha}`);
    },
  };
  await resolveCommitScript(
    (path) => {
      assert.equal(path, "./.github/scripts/check-nightly-release.cjs");
      return nightlyRelease;
    },
    {},
    { sha: "pushed", ...context },
    { notice() {}, setOutput: (name, value) => (outputs[name] = value) },
    { env: { DISPATCH_CHANNEL: channel } },
  );
  return { outputs, calls };
}

test("resolve_commit builds a push to main as a nightly when one is due", async () => {
  const push = { eventName: "push", ref: "refs/heads/main" };
  assert.deepEqual(await resolveCommit(push), {
    outputs: { has_changes: true, ref: "pushed" },
    calls: ["source:nightly", "due"],
  });
  assert.deepEqual((await resolveCommit(push, { hasChanges: false })).outputs, {
    has_changes: false,
    ref: "pushed",
  });
  assert.deepEqual(await resolveCommit({ eventName: "push", ref: "refs/tags/v1.2.3" }), {
    outputs: { ref: "pushed" },
    calls: ["source:stable"],
  });
  const manual = { eventName: "workflow_dispatch", ref: "refs/heads/main" };
  assert.deepEqual(await resolveCommit(manual, { channel: "nightly" }), {
    outputs: { ref: "pushed" },
    calls: ["source:nightly"],
  });
  assert.deepEqual(await resolveCommit(manual, { channel: "stable" }), {
    outputs: { ref: "nightly", nightly_version: "1.0.1" },
    calls: ["source:stable", "latest", "on-main:nightly"],
  });
});

const releaseMetaScript = steps(releaseJobs.preflight)
  .find((step) => step.startsWith("id: release_meta\n"))
  .split(/^ {8}run: \|\n/m)[1]
  .replace(/^ {10}/gm, "");

function resolveReleaseMeta(env) {
  const directory = mkdtempSync(join(tmpdir(), "t3-release-meta-"));
  try {
    const bin = join(directory, "bin");
    const output = join(directory, "output");
    const nodeCalls = join(directory, "node-calls");
    mkdirSync(bin);
    // macOS date has no -d, and scripts/resolve-nightly-release.ts has its own tests.
    writeFileSync(join(bin, "date"), "#!/bin/bash\necho 20261213\n");
    writeFileSync(join(bin, "node"), '#!/bin/bash\necho "$*" >> "$NODE_CALLS"\n');
    chmodSync(join(bin, "date"), 0o755);
    chmodSync(join(bin, "node"), 0o755);
    writeFileSync(output, "");
    writeFileSync(nodeCalls, "");
    const result = spawnSync("bash", ["-c", releaseMetaScript], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
        NODE_CALLS: nodeCalls,
        NIGHTLY_DATE: "2026-12-13T08:00:00Z",
        NIGHTLY_SHA: "abc123",
        NIGHTLY_RUN_NUMBER: "42",
        ...env,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const lines = readFileSync(output, "utf8").split("\n").filter(Boolean);
    return {
      outputs: Object.fromEntries(lines.map((line) => line.split(/=(.*)/s).slice(0, 2))),
      node: readFileSync(nodeCalls, "utf8").trim(),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("preflight versions a push to main exactly like a manual nightly", () => {
  const pushed = resolveReleaseMeta({ GITHUB_EVENT_NAME: "push", REF_TYPE: "branch" });
  assert.deepEqual(pushed, {
    outputs: {
      release_channel: "nightly",
      cli_dist_tag: "nightly",
      is_prerelease: "true",
      make_latest: "false",
    },
    node: "scripts/resolve-nightly-release.ts --date 20261213 --run-number 42 --sha abc123 --github-output",
  });
  assert.deepEqual(
    resolveReleaseMeta({
      GITHUB_EVENT_NAME: "workflow_dispatch",
      REF_TYPE: "branch",
      DISPATCH_CHANNEL: "nightly",
    }),
    pushed,
  );
  assert.deepEqual(
    resolveReleaseMeta({ GITHUB_EVENT_NAME: "push", REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3" }),
    {
      outputs: {
        release_channel: "stable",
        version: "1.2.3",
        tag: "v1.2.3",
        name: "Sunbringer v1.2.3",
        cli_dist_tag: "latest",
        is_prerelease: "false",
        make_latest: "true",
      },
      node: "",
    },
  );
});

test("a release publishes only after every check, test, desktop build and Android build passes", () => {
  const { release } = releaseJobs;
  const gates = ["quality", "test", "test_web", "test_server"];
  const desktop = Object.keys(releaseJobs).filter((name) => name.startsWith("desktop_"));
  assert.equal(desktop.length, 6);
  for (const name of desktop) {
    const archive = name !== "desktop_mac_x64";
    assert.ok(releaseJobs[name].includes(`      cli_archive: ${archive}\n`), name);
  }
  const needs = /^ {4}needs:\n {6}\[\n((?: {8}\w+,\n)+) {6}\]$/m.exec(release)[1].match(/\w+/g);
  assert.deepEqual(needs, ["preflight", ...gates, ...desktop, "mobile_android"]);
  const gate = jobIf(release);
  const results = Object.fromEntries(needs.map((name) => [name, { result: "success" }]));
  assert.equal(evaluate(gate, { needs: results }), true);
  for (const name of needs) {
    for (const result of ["failure", "skipped", "cancelled"]) {
      assert.equal(evaluate(gate, { needs: { ...results, [name]: { result } } }), false, name);
    }
  }
});

test("only the read-only Android job's final signing command receives keystore secrets", () => {
  const android = releaseJobs.mobile_android;
  assert.match(android, /^    permissions:\n      contents: read$/m);
  assert.doesNotMatch(android, /: write\b|write-all/);
  assert.match(android, /^    needs: \[preflight\]$/m);
  assert.match(android, /ref: \$\{\{ needs\.preflight\.outputs\.ref \}\}/);
  const build = steps(android);
  const sign = build.find((step) => step.startsWith("id: sign_apk\n"));
  assert.match(sign, /node \.github\/scripts\/android-release\.cjs sign /);
  assert.ok(!runsProjectCode(sign));
  assert.doesNotMatch(sign, /gradlew|gomobile|cmake|prebuild/i);
  for (const key of [
    "ANDROID_KEYSTORE_BASE64",
    "ANDROID_KEYSTORE_PASSWORD",
    "ANDROID_KEY_ALIAS",
    "ANDROID_KEY_PASSWORD",
  ]) {
    assert.ok(sign.includes(`${key}: \${{ secrets.${key} }}`), key);
  }
  assert.doesNotMatch(releaseWorkflow.replace(sign, ""), /ANDROID_KEY|secrets: inherit/i);
  assert.doesNotMatch(android.replace(sign, ""), /\bsecrets\b/);
  assert.doesNotMatch(releaseWorkflow, /^\s+\w+:\s+[&*][A-Za-z_]/m);
  let previous = -1;
  for (const marker of [
    "id: android_meta",
    "setup-ci-deps",
    "expo prebuild",
    "gradlew :app:assembleRelease",
    "android-release.cjs verify-abis",
    "id: sign_apk",
    "actions/upload-artifact@",
  ]) {
    const index = build.findIndex((step) => step.includes(marker));
    assert.ok(index > previous, marker);
    previous = index;
  }
  assert.match(android, /SUNBRINGER_ANDROID_UNSIGNED_RELEASE: "1"/);
  assert.match(android, /-PreactNativeArchitectures=arm64-v8a,armeabi-v7a\s/);
  assert.match(
    android,
    /name: mobile-android\n +path: release-assets\/\*\.apk\n +if-no-files-found: error/,
  );
});

test("every release channel checksums and publishes the Android APK and all CLI archives", (t) => {
  assert.doesNotMatch(releaseWorkflow, /mirror-play-apk\.cjs|com\.t3tools\.t3code|android-apk\//);
  const publish = steps(releaseJobs.release);
  const checksums = publish.find((step) => step.startsWith("name: Write release checksums\n"));
  assert.ok(checksums.includes("RELEASE_VERSION: ${{ needs.preflight.outputs.version }}"));
  for (const artifact of ["name: mobile-android", "pattern: cli-*"]) {
    const download = publish.find((step) => step.includes(artifact));
    assert.match(download, /uses: actions\/download-artifact@/);
    assert.match(download, /path: release-assets/);
    assert.doesNotMatch(download, /\bif:|continue-on-error:/);
    assert.ok(publish.indexOf(download) < publish.indexOf(checksums));
  }
  const cwd = mkdtempSync(join(tmpdir(), "sunbringer-release-assets-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const assets = join(cwd, "release-assets");
  mkdirSync(assets);
  writeFileSync(join(assets, "desktop.zip"), "desktop");
  const run = (step) => step.split(/^ {8}run: \|\n/m)[1].replace(/^ {10}/gm, "");
  const env = {
    PATH: process.env.PATH,
    RELEASE_VERSION: "1.2.3-nightly.20261218.1",
    GITHUB_OUTPUT: join(cwd, "output"),
  };
  const checksum = () => spawnSync("bash", ["-ec", run(checksums)], { cwd, env, encoding: "utf8" });
  const missing = checksum();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No Android APK/);
  writeFileSync(join(assets, "android.apk"), "android");
  const archives = [
    "darwin-arm64.tar.gz",
    "linux-arm64.tar.gz",
    "linux-x64.tar.gz",
    "win32-arm64.zip",
    "win32-x64.zip",
  ].map((suffix) => `sunbringer-${env.RELEASE_VERSION}-${suffix}`);
  for (const archive of archives) writeFileSync(join(assets, archive), archive);
  for (const archive of archives) {
    rmSync(join(assets, archive));
    const partial = checksum();
    assert.equal(partial.status, 1, archive);
    assert.ok(partial.stderr.includes(archive), partial.stderr);
    writeFileSync(join(assets, archive), archive);
  }
  const complete = checksum();
  assert.equal(complete.status, 0, complete.stderr);
  const names = readFileSync(join(assets, "SHA256SUMS"), "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split("  ")[1]);
  assert.deepEqual(names, ["android.apk", "desktop.zip", ...archives]);
  execFileSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: assets });
  const files = run(publish.find((step) => step.startsWith("id: release_files\n")));
  for (const channel of ["stable", "nightly", "preview"]) {
    writeFileSync(env.GITHUB_OUTPUT, "");
    const command = files.replaceAll("${{ needs.preflight.outputs.release_channel }}", channel);
    execFileSync("bash", ["-ec", command], { cwd, env });
    const entries = readFileSync(env.GITHUB_OUTPUT, "utf8").split("\n");
    assert.ok(entries.includes("release-assets/*.apk"), channel);
    assert.ok(entries.includes("release-assets/*.tar.gz"), channel);
    assert.ok(entries.includes("release-assets/*.zip"), channel);
    assert.ok(entries.includes("release-assets/SHA256SUMS"), channel);
  }
});

test("published releases gate npm, finalization and feed updates by channel", () => {
  const published = (release_channel) => ({
    vars: { RELEASE_FINALIZE: "true" },
    needs: {
      preflight: { result: "success", outputs: { release_channel } },
      release: { result: "success" },
    },
  });
  const finalize = jobIf(releaseJobs.finalize);
  const updateFeed = jobIf(releaseJobs.update_feed);
  const npm = jobIf(releaseJobs.publish_cli);
  for (const [channel, finalized] of [
    ["stable", true],
    ["nightly", false],
    ["preview", false],
  ]) {
    const run = published(channel);
    assert.equal(evaluate(finalize, run), finalized, channel);
    assert.equal(evaluate(updateFeed, run), channel === "nightly", channel);
    assert.equal(evaluate(npm, { needs: run.needs }), false, channel);
    const optedIn = { needs: run.needs, vars: { RELEASE_NPM: "true" } };
    assert.equal(evaluate(npm, optedIn), channel !== "preview", channel);
  }
  const failed = published("nightly");
  failed.needs.release.result = "failure";
  assert.equal(evaluate(updateFeed, failed), false);
});

test("every sparse checkout of the nightly check carries the modules it requires", () => {
  const modules = Array.from(
    read("scripts/check-nightly-release.cjs").matchAll(/require\("\.\/([^"]+)"\)/g),
    (match) => `            /.github/scripts/${match[1]}`,
  );
  for (const [name, block] of Object.entries(releaseJobs)) {
    const lines = block.split("\n");
    if (!lines.includes("            /.github/scripts/check-nightly-release.cjs")) continue;
    for (const module of modules) assert.ok(lines.includes(module), `${name}: ${module.trim()}`);
  }
});
