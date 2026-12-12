import { describe, expect, it } from "vite-plus/test";

import { prepareVideoFirstFrame } from "./videoFirstFrame";

type PreviewVideo = Parameters<typeof prepareVideoFirstFrame>[0];

function previewVideo(overrides: Partial<PreviewVideo> = {}) {
  const seeks: number[] = [];
  let currentTime = 0;
  const video: PreviewVideo = {
    autoplay: false,
    paused: true,
    seeking: false,
    duration: 5,
    readyState: 0,
    played: { length: 0, start: () => 0, end: () => 0 },
    src: "https://environment.test/api/assets/signed/video.mp4?signature=example",
    ...overrides,
    get currentTime() {
      return currentTime;
    },
    set currentTime(value: number) {
      seeks.push(value);
      currentTime = value;
    },
  };
  return { video, seeks };
}

describe("prepareVideoFirstFrame", () => {
  it.each([
    ["video.mp4#t=0,4", []],
    ["video.mp4#xywh=0,0,100,100&%74=3", []],
    ["video%23t=3.mp4", [0]],
  ])("distinguishes temporal fragments from encoded filename hashes: %s", (path, expectedSeeks) => {
    const { video, seeks } = previewVideo({ src: `https://environment.test/${path}` });

    prepareVideoFirstFrame(video);

    expect(seeks).toEqual(expectedSeeks);
  });

  it("leaves a video that already has its current frame alone", () => {
    const { video, seeks } = previewVideo({ readyState: 2 });

    prepareVideoFirstFrame(video);

    expect(seeks).toEqual([]);
  });
});
