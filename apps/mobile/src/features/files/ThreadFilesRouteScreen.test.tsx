import { ProjectReadFileError } from "@t3tools/contracts/project";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { harness, stub } = vi.hoisted(() => ({
  harness: {
    appBars: [] as Array<{ menus?: Array<{ items: Array<{ id: string }> }> }>,
    modelPreviews: [] as Array<{ readonly uri: string | null; readonly name: string }>,
    readFileCalls: 0,
    readFile: { data: null as unknown, failure: null as unknown },
    sourceSurfaces: [] as Array<{ readonly contents: string }>,
  },
  stub: () => null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("../../components/ui/Toast", () => ({ Toast: stub }));
vi.mock("react-native-svg", () => ({
  default: stub,
  Defs: stub,
  LinearGradient: stub,
  Rect: stub,
  Stop: stub,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: () => ({}), push: () => ({}) },
  useNavigation: () => ({ canGoBack: () => true, goBack: () => {}, dispatch: () => {} }),
  usePreventRemove: () => {},
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => ({ _tag: "Initial" }) }));
vi.mock("@t3tools/client-runtime/state/filesystem", () => ({
  resolveFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => "session" },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) =>
    atom === "metadata"
      ? { data: { kind: "file" }, error: null, isSuccess: true, failure: null }
      : { ...harness.readFile, error: null, isSuccess: false, refresh: async () => {} },
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentConnection: () => ({ isReady: true, connection: null }),
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    fileMetadata: () => "metadata",
    readFile: () => {
      harness.readFileCalls += 1;
      return "read";
    },
  },
}));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: { environmentId: "env" },
    selectedThreadProject: { title: "App", workspaceRoot: "/repo" },
  }),
}));
vi.mock("../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: "/repo" }),
}));
vi.mock("../../state/assets", () => ({
  useFreshAssetUrl: () => ({ _tag: "Initial" }),
  useUnloadedAssetUrl: (url: string | null) => ({ url, setLoaded: () => {} }),
}));
vi.mock("../../state/mediaActions", () => ({ useMediaActions: () => ({ actions: [] }) }));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  Inspector: stub,
  useAdaptiveWorkspaceLayout: () => ({ toggleAuxiliaryPane: () => {} }),
  useWorkspacePaneState: () => ({
    fileInspector: { supported: false },
    panes: { auxiliaryPaneVisible: false },
  }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    appearance: { codeWordBreak: false },
    setCodeWordBreak: () => {},
    themeAppearance: "dark",
  }),
}));
vi.mock("../threads/ThreadRouteScreen", () => ({ ThreadRouteScreen: stub }));
vi.mock("./workspaceFileAssetUrl", () => ({
  useWorkspaceFileAssetUrlState: (input: { relativePath: string | null }) =>
    input.relativePath === null
      ? { _tag: "Initial", resource: null, refresh: async () => null }
      : {
          _tag: "Success",
          url: `https://env.test/api/assets/token/${encodeURIComponent(input.relativePath)}`,
          resource: { _tag: "media-file", threadId: "thread", path: input.relativePath },
          refresh: async () => null,
        },
}));
vi.mock("./useFullFileText", () => ({
  MOBILE_FULL_FILE_MAX_BYTES: 1,
  useFullFileText: () => null,
}));
vi.mock("./useFileTreeEntries", () => ({ useFileTreeEntries: () => ({ refresh: () => {} }) }));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: (props: (typeof harness.appBars)[number]) => {
    harness.appBars.push(props);
    return null;
  },
}));
vi.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
  useUnadjustedBottomInset: () => 0,
}));
vi.mock("../review/ReviewSheet", () => ({ ReviewSelectionActionBar: stub }));
vi.mock("../review/useReviewCommentSelectionController", () => ({
  useReviewCommentSelectionController: () => ({ selectionAction: null }),
}));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: stub }));
vi.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: stub }));
vi.mock("../../components/LoadingScreen", () => ({ LoadingScreen: stub }));
vi.mock("../../lib/attachmentDocument", () => ({
  attachmentTextAtom: () => null,
  noAttachmentText: null,
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: () => {} }));
vi.mock("./DelimitedFilePreview", () => ({ DelimitedFilePreview: stub }));
vi.mock("./AudioFilePreview", () => ({ AudioFilePreview: stub }));
vi.mock("./EpubFilePreview", () => ({ EpubFilePreview: stub }));
vi.mock("./ModelFilePreview", () => ({
  ModelFilePreview: (props: { readonly uri: string | null; readonly name: string }) => {
    harness.modelPreviews.push(props);
    return null;
  },
}));
vi.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: stub, FilePreviewNotice: stub }));
vi.mock("./FileMarkdownPreview", () => ({ FileMarkdownPreview: stub }));
vi.mock("./FileTreeBrowser", () => ({ FileTreeBrowser: stub }));
vi.mock("./preload-workspace-file", () => ({ preloadWorkspaceFileContents: () => {} }));
vi.mock("./SourceFileSurface", () => ({
  SourceFileSurface: (props: { readonly contents: string }) => {
    harness.sourceSurfaces.push(props);
    return null;
  },
}));
vi.mock("./WorkspaceFileImagePreview", () => ({ WorkspaceFileImagePreview: stub }));
vi.mock("./WorkspaceFilePreviewError", () => ({ WorkspaceFilePreviewError: stub }));
vi.mock("./WorkspaceFileVideoPreview", () => ({ WorkspaceFileVideoPreview: stub }));
vi.mock("./WorkspaceFileWebPreview", () => ({ WorkspaceFileWebPreview: stub }));

import { ThreadFileScreen } from "./ThreadFilesRouteScreen";

function renderFileScreen(
  path: readonly string[],
  options: { readonly line?: string; readonly readFile?: typeof harness.readFile } = {},
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  harness.appBars.length = 0;
  harness.modelPreviews.length = 0;
  harness.sourceSurfaces.length = 0;
  harness.readFileCalls = 0;
  harness.readFile = options.readFile ?? { data: null, failure: null };
  try {
    const route = {
      params: { environmentId: "env", threadId: "thread", path: [...path], line: options.line },
    };
    const props = { route } as unknown as Parameters<typeof ThreadFileScreen>[0];
    act(() => root.render(<ThreadFileScreen {...props} />));
    return {
      menuIds: harness.appBars.at(-1)?.menus?.[0]?.items.map((item) => item.id) ?? [],
      modelPreview: harness.modelPreviews.at(-1) ?? null,
      readFileCalls: harness.readFileCalls,
      source: harness.sourceSurfaces.at(-1)?.contents ?? null,
    };
  } finally {
    act(() => root.unmount());
    container.remove();
  }
}

it("offers Open PDF for a workspace PDF with # in its name", () => {
  expect(renderFileScreen(["docs", "Invoice #42.pdf"]).menuIds).toContain("open-pdf");
});

it.each(["scene #1.glb", "scene #1.blend"])(
  "previews a workspace %s model without reading UTF-8 text or offering a source toggle",
  (fileName) => {
    const result = renderFileScreen(["models", fileName]);
    expect(result.modelPreview).toEqual({
      uri: `https://env.test/api/assets/token/${encodeURIComponent(`models/${fileName}`)}`,
      name: fileName,
    });
    expect(result.readFileCalls).toBe(0);
    expect(result.menuIds).toContain("refresh");
    expect(result.menuIds).toContain("copy-path");
    expect(result.menuIds).not.toContain("modes");
  },
);

const FBX_SOURCE = "; FBX 7.4.0 project file\nObjects:  {\n}\n";
const asciiFbx = {
  data: { contents: FBX_SOURCE, byteLength: FBX_SOURCE.length, truncated: false },
  failure: null,
};

it("opens an ASCII FBX file in 3D and offers its source", () => {
  const result = renderFileScreen(["models", "scene.fbx"], { readFile: asciiFbx });
  expect(result.modelPreview?.name).toBe("scene.fbx");
  expect(result.source).toBeNull();
  expect(result.menuIds).toContain("modes");
});

it("opens an ASCII FBX line link in the source", () => {
  const result = renderFileScreen(["models", "scene.fbx"], { readFile: asciiFbx, line: "2" });
  expect(result.source).toBe(FBX_SOURCE);
  expect(result.modelPreview).toBeNull();
  expect(result.menuIds).toContain("modes");
});

it.each([undefined, "2"])("shows a binary FBX file only in 3D (line %s)", (line) => {
  const failure = new ProjectReadFileError({
    cwd: "/repo",
    relativePath: "models/scene.fbx",
    failure: "binary_file",
  });
  const result = renderFileScreen(["models", "scene.fbx"], {
    readFile: { data: null, failure },
    line,
  });
  expect(result.modelPreview?.name).toBe("scene.fbx");
  expect(result.source).toBeNull();
  expect(result.menuIds).not.toContain("modes");
});
