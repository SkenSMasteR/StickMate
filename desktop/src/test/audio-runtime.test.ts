import { runInThisContext } from "node:vm";
import { afterEach, expect, test, vi } from "vitest";
import source from "@/export/runtime.js?raw";
import type { Document, Keyframe, Layer, SoundAsset, SoundCue } from "@/lib/document";
import type { TimelineAudio } from "@/lib/timeline-audio";

runInThisContext(source);
const runtime = (globalThis as unknown as { StickMate: {
  audioPlan(project: unknown): Array<{ start: number; end: number; low: number; from: number; cycle: number }>;
  createAudio(project: unknown): TimelineAudio;
} }).StickMate;

const asset: SoundAsset = { id: "music", name: "Music", source: "data:audio/wav;base64,AA==", sampleRate: 44100, channels: 2, samples: 176400 };
const cue = (patch: Partial<SoundCue> = {}): SoundCue => ({ sound: "music", sync: "stream", loops: 1, looping: false,
  inPoint: 0, outPoint: null, effect: "none", envelope: [], ...patch });
const key = (frame: number, sound: SoundCue | null): Keyframe => ({ frame, sound, shapes: [], tween: false,
  transform: { x: 0, y: 0, rotation: 0, scale: 1, opacity: 1 }, easing: { x1: 0, y1: 0, x2: 1, y2: 1 }, label: null });
const layer = (keys: Keyframe[], patch: Partial<Layer> = {}): Layer => ({ id: "l", name: "Audio", visible: true, locked: false,
  opacity: 1, blend: "normal", effects: [], masked: false, length: 20, keys, folder: false, children: [], ...patch });
const project = (layers: Layer[], patch: Partial<Document> = {}) => ({ id: "p", name: "Audio", width: 32, height: 32, fps: 10,
  background: "#fff", sounds: [asset], symbols: [], scenes: [{ id: "s", name: "Scene", layers }], startFrame: 0, endFrame: null, ...patch });

afterEach(() => { vi.restoreAllMocks(); });

test("stream cues follow held frame spans and exported ranges retain the source offset", () => {
  const p = project([layer([key(5, cue()), key(15, null)])]);
  expect(runtime.audioPlan(p).map(({ start, end }) => [start, end])).toEqual([[0.5, 1.5]]);
  const [selected] = runtime.audioPlan({ ...p, startFrame: 8, endFrame: 11 });
  expect(selected.start).toBeCloseTo(-0.3);
  expect(selected.end).toBeCloseTo(0.4);
  expect(selected.low).toBe(0);
});

test("start avoids duplicate event sounds and stop terminates the active sound", () => {
  const p = project([layer([key(0, cue({ sync: "event" })), key(5, cue({ sync: "start" })), key(10, cue({ sync: "stop" }))])]);
  expect(runtime.audioPlan(p).map(({ start, end }) => [start, end])).toEqual([[0, 1]]);
});

test("trim points use 44.1 kHz samples and repeat counts bound playback", () => {
  const p = project([layer([key(0, cue({ sync: "event", inPoint: 44100, outPoint: 88200, loops: 2 }))], { length: 50 })]);
  expect(runtime.audioPlan(p).map(({ start, end, from, cycle }) => [start, end, from, cycle])).toEqual([[0, 2, 1, 1]]);
});

test("looping placements trigger only the sound events they actually pass", () => {
  const art = layer([key(0, null)], { length: 10 });
  art.keys[0].shapes = [{ kind: "Instance", symbol: "nested", name: "", firstFrame: 2, looping: "loop", visible: true }];
  const p = project([art], { sounds: [{ ...asset, samples: 4410 }], symbols: [{ id: "nested", name: "Nested", kind: "movieClip",
    layers: [layer([key(1, cue({ sync: "event" }))], { length: 4 })] }] });
  expect(runtime.audioPlan(p).map(({ start }) => start)).toEqual([0.3, 0.7]);
});

test("hidden folders silence descendants and scenes retain their own timeline offsets", () => {
  const p = project([layer([key(0, cue())], { folder: true, keys: [], children: [layer([key(0, cue())])], visible: false })]);
  expect(runtime.audioPlan(p)).toEqual([]);
  const first = { id: "one", name: "One", layers: [layer([key(0, null)], { length: 10 })] };
  const second = { id: "two", name: "Two", layers: [layer([key(2, cue())], { length: 10 })] };
  expect(runtime.audioPlan({ ...p, scenes: [first, second] }).map(({ start, end }) => [start, end])).toEqual([[1.2, 2]]);
});

test("offline mixing preserves trim offsets and authoritative stereo envelopes", async () => {
  const starts: number[][] = [];
  const levels: number[][] = [];
  const lengths: number[] = [];
  const previous = globalThis.OfflineAudioContext;
  class OfflineContext {
    destination = {};
    constructor(_channels: number, length: number) { lengths.push(length); }
    decodeAudioData() { return Promise.resolve({ numberOfChannels: 2 }); }
    createBufferSource() { return { buffer: null, connect() {}, start: (...args: number[]) => starts.push(args) }; }
    createChannelSplitter() { return { connect() {} }; }
    createChannelMerger() { return { connect() {} }; }
    createGain() { return { connect() {}, gain: { setValueAtTime: (...args: number[]) => levels.push(args), linearRampToValueAtTime() {} } }; }
    startRendering() { return Promise.resolve({ length: 24000 }); }
  }
  Object.defineProperty(globalThis, "OfflineAudioContext", { configurable: true, value: OfflineContext });
  vi.spyOn(globalThis, "fetch").mockResolvedValue({ arrayBuffer: async () => new ArrayBuffer(1) } as Response);
  try {
    const p = project([layer([key(0, cue({ inPoint: 44100, outPoint: 132300, effect: "fade in",
      envelope: [{ mark: 0, left: 0, right: 32768 }, { mark: 88200, left: 32768, right: 0 }] }))], { length: 8 })]);
    const audio = runtime.createAudio({ ...p, fps: 4, startFrame: 1, endFrame: 2 });
    await audio.render(0, 0.5);
    expect(lengths).toEqual([1, 24000]);
    expect(starts).toEqual([[0, 1.25, 0.5]]);
    expect(levels).toEqual([[0.625, 0], [0.375, 0]]);
  } finally {
    if (previous) Object.defineProperty(globalThis, "OfflineAudioContext", { configurable: true, value: previous });
    else Reflect.deleteProperty(globalThis, "OfflineAudioContext");
  }
});
