import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { getFirstEncodableAudioCodec } from "mediabunny";
import { exportVideo } from "@/lib/export-video";

const mocks = vi.hoisted(() => ({ video: vi.fn(), audio: vi.fn(), addAudio: vi.fn(), finalize: vi.fn(), cancel: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("mediabunny", () => ({
  CanvasSource: class { add = mocks.video; },
  AudioBufferSource: class { add = mocks.audio; },
  StreamTarget: class {},
  Mp4OutputFormat: class {},
  Output: class {
    state = "pending";
    addVideoTrack() {}
    addAudioTrack = mocks.addAudio;
    async start() { this.state = "started"; }
    finalize = mocks.finalize;
    cancel = mocks.cancel;
  },
  getFirstEncodableVideoCodec: vi.fn(async () => "avc"),
  getFirstEncodableAudioCodec: vi.fn(async () => "aac"),
  QUALITY_HIGH: 1
}));

const runtime = (globalThis as unknown as { StickMate: { load(project: unknown): unknown } }).StickMate;
const options = { range: { kind: "whole" as const }, scale: 1, fps: 25, loop: false, transparent: false };
let render: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.cancel.mockResolvedValue(undefined);
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValueOnce({ token: "test", project: { width: 32, height: 32, fps: 25 } })
    .mockResolvedValueOnce("C:/output/test.mp4");
  vi.mocked(getFirstEncodableAudioCodec).mockResolvedValue("aac");
  render = vi.fn(async () => ({ length: 240000 }));
  vi.spyOn(runtime, "load").mockReturnValue({ frameCount: 130, ready: async () => {}, mount() {}, seek() {},
    audio: { hasSounds: true, render } });
});
afterEach(() => vi.restoreAllMocks());

test("MP4 mixes audio in bounded chunks while encoding every video frame", async () => {
  const result = await exportVideo("doc", options);
  expect(result.frames).toBe(130);
  expect(mocks.video).toHaveBeenCalledTimes(130);
  expect(mocks.addAudio).toHaveBeenCalledOnce();
  expect(render.mock.calls).toEqual([[0, 5], [5, 0.2]]);
  expect(mocks.audio).toHaveBeenCalledTimes(2);
  expect(mocks.finalize).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenLastCalledWith("video_close", { token: "test", publish: true });
});

test("silent projects keep a video-only MP4", async () => {
  vi.mocked(runtime.load).mockReturnValue({ frameCount: 2, ready: async () => {}, mount() {}, seek() {}, audio: { hasSounds: false } });
  await exportVideo("doc", options);
  expect(getFirstEncodableAudioCodec).not.toHaveBeenCalled();
  expect(mocks.addAudio).not.toHaveBeenCalled();
});

test("an unavailable audio encoder aborts instead of publishing a silent file", async () => {
  vi.mocked(getFirstEncodableAudioCodec).mockResolvedValue(null);
  await expect(exportVideo("doc", options)).rejects.toThrow("No MP4 audio encoder");
  expect(invoke).toHaveBeenLastCalledWith("video_close", { token: "test", publish: false });
});

test("audio rendering failures cancel the partial export", async () => {
  render.mockRejectedValueOnce(new Error("Sound decoding failed"));
  await expect(exportVideo("doc", options)).rejects.toThrow("Sound decoding failed");
  expect(mocks.cancel).toHaveBeenCalledOnce();
  expect(mocks.finalize).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenLastCalledWith("video_close", { token: "test", publish: false });
});
