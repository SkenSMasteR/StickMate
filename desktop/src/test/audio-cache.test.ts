import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";
import source from "@/export/runtime.js?raw";

type AudioHandle = {
  ready(): Promise<void>;
  render(position: number, duration: number): Promise<unknown>;
  dispose(): void;
};

function cache() {
  const decode = vi.fn(async () => ({ length: 2621440, numberOfChannels: 2 }));
  const fetch = vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }));
  const played: Array<{ buffer: unknown; start: ReturnType<typeof vi.fn> }> = [];
  const context = { fetch, OfflineAudioContext: class {
    decodeAudioData = decode;
    destination = {};
    createBufferSource() { const node = { buffer: null, connect() {}, start: vi.fn() }; played.push(node); return node; }
    createChannelSplitter() { return { connect() {} }; }
    createChannelMerger() { return { connect() {} }; }
    createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } }; }
    async startRendering() { return {}; }
  },
    StickMate: undefined as unknown as { createAudio(project: unknown, previous?: AudioHandle): AudioHandle } };
  runInNewContext(source, context);
  const open = (name: string | null, previous?: AudioHandle, cue: Record<string, unknown> = {}) => context.StickMate.createAudio({ fps: 24, startFrame: 0, endFrame: null,
    sounds: name === null ? [] : [{ id: "sound", source: `data:audio/wav;base64,${name}`, samples: 48000, sampleRate: 48000 }],
    symbols: [], scenes: [{ layers: [{ visible: true, length: 24, keys: [{ frame: 0, shapes: [],
      sound: { sound: "sound", sync: "stream", loops: 1, looping: false, inPoint: 0, outPoint: null, envelope: [], effect: "none", ...cue } }] }] }] }, previous);
  return { decode, fetch, open, played };
}

test("document updates reuse oversized audio while rebuilding cue timing", async () => {
  const { open, fetch, decode, played } = cache();
  decode.mockResolvedValue({ length: 10000000, numberOfChannels: 2 });
  const first = open("large");
  await first.ready();
  first.dispose();
  const changed = open("large", first, { inPoint: 22050 });
  await changed.render(0, 0.25);
  expect(fetch).toHaveBeenCalledOnce();
  expect(decode).toHaveBeenCalledOnce();
  expect(played[0].start).toHaveBeenCalledWith(0, 0.5, 0.25);
  const replaced = open("replacement", changed);
  await replaced.ready();
  expect(fetch).toHaveBeenCalledTimes(2);
  const unused = open("replacement", replaced, { sound: "missing" });
  await unused.ready();
  const removed = open(null, unused);
  await removed.ready();
  await open("replacement", removed).ready();
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("a handed-off failed decode can retry without retaining a rejected resource", async () => {
  const { open, fetch, decode } = cache();
  let reject!: (reason: Error) => void;
  decode.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const first = open("same");
  const original = first.ready();
  const replacement = open("same", first);
  const updated = replacement.ready();
  const settled = Promise.allSettled([original, updated]);
  await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
  reject(new Error("decode failed"));
  expect((await settled).map(result => result.status)).toEqual(["rejected", "rejected"]);
  await replacement.ready();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(decode).toHaveBeenCalledTimes(2);
});

test("shared audio memory evicts the least recently used clips by decoded size", async () => {
  const { open, fetch } = cache();
  for (const name of ["a", "b", "c", "a", "d", "a"]) await open(name).ready();
  expect(fetch).toHaveBeenCalledTimes(4);
  await open("b").ready();
  expect(fetch).toHaveBeenCalledTimes(5);
});

test("oversized clips remain usable without displacing reusable small clips", async () => {
  const { open, fetch, decode, played } = cache();
  await open("small").ready();
  decode.mockResolvedValueOnce({ length: 10000000, numberOfChannels: 2 });
  const large = open("large");
  await large.ready();
  await large.ready();
  await large.render(0, 0.5);
  expect(played[0].buffer).toEqual({ length: 10000000, numberOfChannels: 2 });
  await open("small").ready();
  expect(fetch).toHaveBeenCalledTimes(2);
  await open("large").ready();
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("concurrent projects share a pending decode and can retry a failure", async () => {
  const { open, fetch, decode } = cache();
  let reject!: (reason: Error) => void;
  decode.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const first = open("same").ready();
  const second = open("same").ready();
  const settled = Promise.allSettled([first, second]);
  await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
  reject(new Error("decode failed"));
  expect((await settled).map(result => result.status)).toEqual(["rejected", "rejected"]);
  await open("same").ready();
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("a late failure from an evicted decode preserves its replacement", async () => {
  const { open, fetch, decode } = cache();
  decode.mockResolvedValue({ length: 1, numberOfChannels: 2 });
  let reject!: (reason: Error) => void;
  decode.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const original = open("old").ready();
  const failure = original.catch(error => error.message);
  await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
  for (let i = 0; i < 8; i++) await open(String(i)).ready();
  await open("old").ready();
  expect(fetch).toHaveBeenCalledTimes(10);
  reject(new Error("old decode failed"));
  expect(await failure).toBe("old decode failed");
  await open("old").ready();
  expect(fetch).toHaveBeenCalledTimes(10);
});
