import { expect, it } from "vite-plus/test";
import {
  epubPreviewRequest,
  epubPreviewUrl,
  modelPreviewRequest,
  modelPreviewUrl,
} from "@t3tools/shared/filePreview";
import {
  recordTailnetListener,
  retireTailnetListeners,
  suspendTailnetListeners,
  resumeTailnetListeners,
} from "./tailnet-listeners";
import {
  presentationAssetUrl,
  presentationHubAccess,
  presentationPdfUrl,
  presentationTunnelUrl,
} from "./tailnet-presentation";

it("hands native readers only binding-local URLs and fails closed after retirement", () => {
  const origin = "http://127.0.0.1:4133";
  const wsOrigin = origin.replace("http", "ws");
  const asset = "/api/assets/file.signature/hello%20world.mp4#t=2";
  const access = {
    httpBase: origin + "/api/preview-stream",
    wsBase: wsOrigin + "/api/preview-stream",
    credentials: false,
    query: { wsTicket: "upstream-ticket" },
  };
  const tunnel = wsOrigin + "/api/preview/tunnel?wsTicket=upstream-ticket";
  expect(presentationAssetUrl(origin, asset)).toBe(origin + asset);
  expect(presentationHubAccess(access)).toBe(access);
  expect(presentationTunnelUrl(tunnel)).toBe(tunnel);
  recordTailnetListener(
    origin,
    () => true,
    (_origin, scope, ticket) => {
      if (scope === "/api/assets" && ticket === "file.signature") return "/api/assets/~file";
      if (scope === "/api/preview-stream" && ticket === "upstream-ticket")
        return "/.sunbringer/media/stream";
      if (scope === "/api/preview/tunnel" && ticket === "upstream-ticket")
        return "/.sunbringer/media/tunnel";
      return "";
    },
  );
  expect(presentationAssetUrl(origin, asset)).toBe(
    origin + "/api/assets/~file/hello%20world.mp4#t=2",
  );
  const pdf = presentationPdfUrl(
    "http://localhost:3000/api/assets/file.signature/book.pdf?wsTicket=hidden#page=2",
    origin,
  );
  expect(pdf).toBe(origin + "/api/assets/~file/book.pdf#page=2");
  const epub = presentationAssetUrl(origin, "/api/assets/file.signature/book.epub")!;
  expect(epubPreviewRequest(new URL(epubPreviewUrl(epub, "Book")!))?.src).toBe(epub);
  const model = presentationAssetUrl(origin, "/api/assets/file.signature/scene.glb")!;
  expect(modelPreviewRequest(new URL(modelPreviewUrl(model, "Scene")!))?.src).toBe(model);
  expect(presentationHubAccess(access)).toEqual({
    httpBase: origin + "/.sunbringer/media/stream",
    wsBase: wsOrigin + "/.sunbringer/media/stream",
    query: {},
    credentials: false,
  });
  expect(presentationTunnelUrl(tunnel)).toBe(wsOrigin + "/.sunbringer/media/tunnel");
  suspendTailnetListeners();
  expect(presentationHubAccess(access)).toBeNull();
  resumeTailnetListeners();
  expect(presentationTunnelUrl(tunnel)).toBe(wsOrigin + "/.sunbringer/media/tunnel");
  retireTailnetListeners();
  expect(presentationAssetUrl(origin, asset)).toBeNull();
  expect(presentationHubAccess(access)).toBeNull();
  expect(presentationTunnelUrl(tunnel)).toBeNull();
});
