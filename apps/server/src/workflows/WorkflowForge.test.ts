import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { IssueTrackerKind, IssueOperationError } from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  IssueTrackerApi,
  TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { StepReferences } from "./runReferences.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";
import { text } from "./workflow.ts";

const projectId = ProjectId.make("project-1");
const TIMESTAMP = "2026-07-01T00:00:00.000Z";

const ME_APP: RepositoryIdentity = {
  canonicalKey: "github.com/me/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/Me/App.git",
  },
  provider: SourceControlProviderKind.make("github"),
  displayName: "Me/App",
  owner: "Me",
  name: "App",
};

const makeProject = (workspaceRoot: string): OrchestrationProjectShell => ({
  id: projectId,
  title: "App",
  workspaceRoot,
  repositoryIdentity: ME_APP,
  defaultModelSelection: null,
  scripts: [],
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});

const changeRequestDetail: ProviderChangeRequestDetail = {
  number: 7,
  title: "Minutes wrap at the hour",
  url: "https://github.com/Me/App/pull/7",
  author: null,
  body: "",
  baseBranch: "main",
  headBranch: "fix/minutes",
  headSha: "1".repeat(40),
  state: "merged",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  mergedAt: TIMESTAMP,
  closedAt: null,
  reviewRequestLogins: [],
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: false, rebase: false },
  viewerPermissions: {
    actions: ["merge"],
    comment: true,
    resolve: true,
    verdicts: ["comment"],
    requestReviewers: false,
  },
};

const issueDetail = (key: string): TrackerIssueDetail => ({
  key,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
  url: `https://github.com/me/app/issues/${key}`,
  author: null,
  state: { category: "open", name: "open" },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  body: "",
  viewer: "me",
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  states: [],
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
});

const fakeGithubTracker: IssueTrackerApi = {
  kind: IssueTrackerKind.make("github"),
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  getViewer: () => Effect.succeed("me"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getIssue: (input) => Effect.succeed(issueDetail(input.key)),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  comment: () => Effect.void,
  update: () => Effect.void,
  setState: () => Effect.void,
};

const makeForge = (
  workspaceRoot: string,
  wrapIssues?: (real: IssueService.IssueService["Service"]) => IssueService.IssueService["Service"],
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const prHarness = yield* makePullRequestServiceHarness({
        projects: [makeProject(workspaceRoot)],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () => Effect.succeed(changeRequestDetail),
            runAction: () => Effect.void,
          }),
        ],
      });
      const projectServiceLayer = Layer.succeed(
        ProjectService.ProjectService,
        ProjectService.ProjectService.of({
          ...prHarness.projectService,
          getByWorkspaceRoot: (path) =>
            path.replaceAll("\\", "/") === "C:/Users/me/app"
              ? prHarness.projectService.getById(projectId)
              : prHarness.projectService.getByWorkspaceRoot(path),
        }),
      );
      const issueServiceLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IssueTrackerBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([fakeGithubTracker]),
            ),
            projectServiceLayer,
            Layer.succeed(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                resolve: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
      );
      return WorkflowForge.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            wrapIssues === undefined
              ? issueServiceLayer
              : Layer.effect(
                  IssueService.IssueService,
                  Effect.map(IssueService.IssueService, wrapIssues),
                ).pipe(Layer.provide(issueServiceLayer)),
            prHarness.layer,
            projectServiceLayer,
          ),
        ),
      );
    }),
  );

it.effect("what a step does through the forge is kept against it, one key per thing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({
      prefix: "sunbringer-workflow-forge-",
    });
    yield* Effect.gen(function* () {
      const { issues, pullRequests } = yield* WorkflowForge.WorkflowForge;
      const noted: Array<ReferenceInput> = [];
      const inStep = Context.make(StepReferences, {
        note: (reference) => Effect.sync(() => void noted.push(reference)),
      });
      const issue = {
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "me/app",
        key: "3",
      };
      yield* Effect.provideContext(
        Effect.all([
          // By its address, then as a listing names it: the same pull request either way.
          pullRequests.act(
            { project: workspaceRoot, url: "https://github.com/Me/App/pull/7" },
            "merge",
          ),
          pullRequests.read({ projectId, host: "github.com", repository: "me/app", number: 7 }),
          issues.comment(issue, "Looking at it."),
        ]),
        inStep,
      );
      // Outside a step nothing is kept.
      yield* issues.comment(issue, "Again.");
      assert.deepStrictEqual(
        noted.map(({ kind, key, title, state }) => ({ kind, key, title, state })),
        [
          { kind: "pullRequest", key: noted[1]!.key, title: "", state: undefined },
          {
            kind: "pullRequest",
            key: '["github.com","me/app",7]',
            title: "Minutes wrap at the hour",
            state: "merged",
          },
          {
            kind: "issue",
            key: '["github","github.com","me/app","3"]',
            title: "",
            state: undefined,
          },
        ],
      );
      assert.deepStrictEqual(noted[1]!.address, {
        projectId,
        host: "github.com",
        repository: "me/app",
        number: 7,
      });
    }).pipe(Effect.provide(makeForge(workspaceRoot)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step can name its project by a Windows folder", () =>
  Effect.gen(function* () {
    const { pullRequests } = yield* WorkflowForge.WorkflowForge;
    const noted: Array<ReferenceInput> = [];
    const inStep = Context.make(StepReferences, {
      note: (reference) => Effect.sync(() => void noted.push(reference)),
    });
    for (const project of ["C:\\Users\\me\\app", "C:/Users/me/app"]) {
      yield* Effect.provideContext(
        pullRequests.act({ project, url: "https://github.com/Me/App/pull/7" }, "merge"),
        inStep,
      );
    }
    const address = { projectId, host: "github.com", repository: "me/app", number: 7 };
    assert.deepStrictEqual(
      noted.map((reference) => reference.address),
      [address, address],
    );
  }).pipe(Effect.provide(makeForge("C:\\Users\\me\\app"))),
);

it("a step's pull requests are the ones its thread was linked to while it ran", () => {
  const link = (number: number, linkedAt: string, source = "agent") => ({
    host: "github.com",
    repository: "me/app",
    number,
    url: `https://github.com/me/app/pull/${number}`,
    source,
    linkedAt,
    snapshot: null,
  });
  const references = WorkflowForge.linkedPullRequestReferences(
    {
      projectId,
      pullRequests: [
        link(1, "2026-01-01T00:00:00.000Z"),
        link(2, "2026-01-01T00:10:00.000Z"),
        link(3, "2026-01-01T00:10:00.000Z", "stack-dismissed"),
      ] as never,
    },
    Date.parse("2026-01-01T00:05:00.000Z"),
  );
  assert.deepStrictEqual(
    references.map((reference) => [reference.key, reference.url]),
    [['["github.com","me/app",2]', "https://github.com/me/app/pull/2"]],
  );
});

it.effect("a forge failure keeps what went wrong as its cause, out of its message", () =>
  Effect.gen(function* () {
    const tracker = new IssueOperationError({
      operation: "detail",
      detail: TrimmedNonEmptyString.make("tracker 503"),
    });
    const problem = {
      projectId,
      projectTitle: TrimmedNonEmptyString.make("App"),
      message: TrimmedNonEmptyString.make("tracker rate limited"),
    };
    const { issues } = yield* Effect.provide(
      WorkflowForge.WorkflowForge,
      makeForge("/tmp/app", (real) => ({
        ...real,
        detail: () => Effect.fail(tracker),
        list: () =>
          Effect.succeed({
            viewers: {},
            trackers: [],
            entries: [],
            errors: [problem],
            nextCursors: {},
          }),
      })),
    );

    const read = yield* Effect.flip(
      issues.read({
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "me/app",
        key: "3",
      }),
    );
    assert.strictEqual(read.message, "Could not read the issue");
    assert.strictEqual(read.cause, tracker);
    assert.strictEqual(text(read), `Could not read the issue: ${tracker.message}`);

    // A listing that read nothing fails with the problem it reported.
    const list = yield* Effect.flip(issues.list({ project: projectId }));
    assert.strictEqual(list.cause, problem);
    assert.strictEqual(text(list), "Could not list issues: tracker rate limited");
  }),
);

const issueListResult = {
  entries: [
    {
      projectId,
      projectTitle: "App",
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "me/app",
      key: "3",
      displayKey: "#3",
      title: "Issue 3",
      url: "https://github.com/me/app/issues/3",
      author: null,
      state: { category: "open" as const, name: "open" },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 0,
    },
  ],
  errors: [
    {
      projectId,
      projectTitle: "App",
      tracker: IssueTrackerKind.make("linear"),
      host: "linear.app",
      scope: "ENG",
      message: "Linear unavailable",
    },
  ],
  trackers: [],
  viewers: {},
  nextCursors: {},
};

it.effect("an issue listing missing a tracker scope says it is incomplete", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    let current = issueListResult;
    yield* Effect.gen(function* () {
      const { issues } = yield* WorkflowForge.WorkflowForge;
      const partial = yield* issues.listPage({ project: workspaceRoot });
      assert.isTrue(partial.incomplete);
      assert.lengthOf(partial.entries, 1);
      assert.lengthOf(yield* issues.list({ project: workspaceRoot }), 1);

      current = { ...issueListResult, errors: [] };
      assert.isFalse((yield* issues.listPage({ project: workspaceRoot })).incomplete);
    }).pipe(
      Effect.provide(
        makeForge(workspaceRoot, (real) => ({ ...real, list: () => Effect.succeed(current) })),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
