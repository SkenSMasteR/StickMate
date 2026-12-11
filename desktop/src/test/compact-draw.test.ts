import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { docDrawUpdate, docGet } from "@/lib/document";
import type { Document, Shape } from "@/lib/document";

const invoke = vi.hoisted(() => vi.fn());

const stroke: Shape = { kind: "Stroke", points: [{ x: 0, y: 0 }, { x: 10, y: 10 }], color: "#000000", width: 2 };
const document = (): Document => ({ id: "drawing", name: "Drawing", width: 100, height: 100, fps: 24, background: "#ffffff",
  scenes: [{ id: "scene", name: "Scene", layers: [] }],
  sounds: [{ id: "sound", name: "Voice", source: "data:audio/wav;base64,AA==", sampleRate: 44100, channels: 1, samples: 1 }],
  symbols: [{ id: "symbol", name: "Character", kind: "graphic", layers: [] }] });
const draw = (doc: Document) => docDrawUpdate(doc, "scene", "layer", 0, stroke);

async function cached(soundsVersion?: string) {
  const doc = document();
  const full = structuredClone(doc);
  invoke.mockResolvedValueOnce({ document: full, resourceVersion: "first", resourcesOmitted: false, soundsVersion, soundsOmitted: false });
  const next = await draw(doc);
  expect(invoke.mock.lastCall?.[1].resourceVersion).toBeNull();
  invoke.mockClear();
  return next;
}

beforeEach(() => {
  invoke.mockReset();
  const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke(command: string, args: unknown): Promise<unknown> } }).__TAURI_INTERNALS__;
  vi.spyOn(internals, "invoke").mockImplementation(invoke);
});
afterEach(() => vi.restoreAllMocks());

test("compact drawing replies reuse cached libraries and accept current scene data", async () => {
  const doc = await cached();
  invoke.mockResolvedValueOnce({ document: { ...doc, name: "Edited", sounds: [], symbols: [] }, resourceVersion: "first", resourcesOmitted: true });
  const next = await draw(doc);
  expect(next.name).toBe("Edited");
  expect(next.symbols).toBe(doc.symbols);
  expect(next.sounds).toBe(doc.sounds);
  expect(invoke.mock.lastCall?.[1].resourceVersion).toBe("first");
});

test("a full fallback replaces resources even when the drawing base is stale", async () => {
  const doc = await cached();
  const changed = { ...structuredClone(doc), name: "New library", symbols: [{ ...doc.symbols![0], name: "Updated" }], sounds: [] };
  invoke.mockResolvedValue({ document: changed, resourceVersion: "changed", resourcesOmitted: false });
  const next = await draw(doc);
  expect(next.symbols![0].name).toBe("Updated");
  expect(next.sounds).toEqual([]);
  const later = await draw(doc);
  expect(later.symbols![0].name).toBe("Updated");
  expect(invoke.mock.lastCall?.[1].resourceVersion).toBe("first");
});

test("mismatched compact resources are rejected", async () => {
  const doc = await cached();
  invoke.mockResolvedValueOnce({ document: { ...doc, sounds: [], symbols: [] }, resourceVersion: "different", resourcesOmitted: true });
  await expect(draw(doc)).rejects.toThrow("does not match");
});

test("symbol changes accept fresh library data while retaining unchanged audio", async () => {
  const doc = await cached("audio");
  const symbols = [{ ...doc.symbols![0], name: "Edited" }];
  invoke.mockResolvedValueOnce({ document: { ...doc, symbols, sounds: [] }, resourceVersion: "changed", resourcesOmitted: false,
    soundsVersion: "audio", soundsOmitted: true });
  const next = await draw(doc);
  expect(next.symbols).toBe(symbols);
  expect(next.sounds).toBe(doc.sounds);
  expect(invoke.mock.lastCall?.[1].soundsVersion).toBe("audio");
});

test("symbol updates replace changed entries and preserve untouched library objects", async () => {
  const doc = await cached("audio");
  const untouched = { ...doc.symbols![0], id: "untouched" };
  doc.symbols!.push(untouched);
  const changed = { ...doc.symbols![0], name: "Edited" };
  invoke.mockResolvedValueOnce({ document: { ...doc, symbols: [], sounds: [] }, resourceVersion: "changed", resourcesOmitted: false,
    soundsVersion: "audio", soundsOmitted: true, symbolUpdate: { baseVersion: "first", symbols: [changed] } });
  const next = await draw(doc);
  expect(next.symbols).toEqual([changed, untouched]);
  expect(next.symbols![0]).toBe(changed);
  expect(next.symbols![1]).toBe(untouched);
  expect(next.sounds).toBe(doc.sounds);
  expect(doc.symbols![0].name).toBe("Character");
  expect(invoke.mock.lastCall?.[1].symbolUpdates).toBe(true);
  invoke.mockResolvedValueOnce({ document: { ...next, symbols: [], sounds: [] }, resourceVersion: "changed", resourcesOmitted: true });
  expect((await draw(next)).symbols).toBe(next.symbols);
});

test.each([
  { baseVersion: "stale", symbols: [] },
  { baseVersion: "first", symbols: [{ id: "missing", name: "Unknown", kind: "graphic", layers: [] }] },
  { baseVersion: "first", symbols: [document().symbols![0], document().symbols![0]] }
])("invalid symbol updates cannot corrupt the cached library: %j", async symbolUpdate => {
  const doc = await cached("audio");
  invoke.mockResolvedValueOnce({ document: { ...doc, symbols: [], sounds: [] }, resourceVersion: "changed", resourcesOmitted: false,
    soundsVersion: "audio", soundsOmitted: true, symbolUpdate });
  await expect(draw(doc)).rejects.toThrow("does not match");
  expect(doc.symbols![0].name).toBe("Character");
});

test("opening a project requires a complete library", async () => {
  const doc = document();
  invoke.mockResolvedValueOnce({ document: { ...doc, symbols: [] }, resourceVersion: "first", resourcesOmitted: false,
    symbolUpdate: { baseVersion: "old", symbols: doc.symbols } });
  await expect(docGet(doc.id)).rejects.toThrow("missing its resources");
});

test("a late symbol update uses its own base after another reply replaces the library", async () => {
  const doc = await cached("audio");
  let release!: (value: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const first = draw(doc);
  const replacement = { ...doc.symbols![0], name: "Replacement" };
  invoke.mockResolvedValueOnce({ document: { ...doc, symbols: [replacement] }, resourceVersion: "second", resourcesOmitted: false });
  const second = await draw(doc);
  const earlier = { ...doc.symbols![0], name: "Earlier" };
  release({ document: { ...doc, symbols: [], sounds: [] }, resourceVersion: "earlier", resourcesOmitted: false,
    soundsVersion: "audio", soundsOmitted: true, symbolUpdate: { baseVersion: "first", symbols: [earlier] } });
  expect((await first).symbols![0]).toBe(earlier);
  expect(second.symbols![0]).toBe(replacement);
});

test("audio-only omissions require the matching audio version", async () => {
  const doc = await cached("audio");
  invoke.mockResolvedValueOnce({ document: { ...doc, sounds: [] }, resourceVersion: "changed", resourcesOmitted: false,
    soundsVersion: "different", soundsOmitted: true });
  await expect(draw(doc)).rejects.toThrow("does not match");
});

test("replaced audio becomes the resource used by later symbol changes", async () => {
  const doc = await cached("audio");
  const sounds = [{ ...doc.sounds![0], source: "data:audio/wav;base64,AQ==" }];
  invoke.mockResolvedValueOnce({ document: { ...doc, sounds }, resourceVersion: "changed", resourcesOmitted: false,
    soundsVersion: "replacement", soundsOmitted: false });
  const replaced = await draw(doc);
  expect(replaced.sounds).toBe(sounds);
  invoke.mockResolvedValueOnce({ document: { ...replaced, sounds: [], name: "Symbol edit" }, resourceVersion: "again", resourcesOmitted: false,
    soundsVersion: "replacement", soundsOmitted: true });
  expect((await draw(replaced)).sounds).toBe(sounds);
});

test("opening a project primes resources for its first stroke", async () => {
  const doc = document();
  const full = structuredClone(doc);
  invoke.mockResolvedValueOnce({ document: full, resourceVersion: "learned", resourcesOmitted: false });
  invoke.mockResolvedValueOnce({ document: { ...doc, name: "Second", sounds: [], symbols: [] }, resourceVersion: "learned", resourcesOmitted: true });
  const opened = await docGet(doc.id);
  const next = await draw(opened);
  expect(next.symbols).toBe(full.symbols);
  expect(next.sounds).toBe(full.sounds);
  expect(invoke.mock.calls[1][1].resourceVersion).toBe("learned");
});

test("concurrent drawing replies hydrate the resources for their own snapshot", async () => {
  const doc = await cached();
  let release!: (value: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const changed = { ...structuredClone(doc), name: "Second", symbols: [{ ...doc.symbols![0], name: "Changed" }] };
  invoke.mockResolvedValueOnce({ document: changed, resourceVersion: "changed", resourcesOmitted: false });
  const first = draw(doc);
  const second = draw(doc);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect((await second).symbols![0].name).toBe("Changed");
  release({ document: { ...doc, name: "First", sounds: [], symbols: [] }, resourceVersion: "first", resourcesOmitted: true });
  const earlier = await first;
  expect(earlier.name).toBe("First");
  expect(earlier.symbols).toBe(doc.symbols);
  invoke.mockRejectedValueOnce(new Error("stroke failed"));
  invoke.mockResolvedValueOnce({ document: doc, resourceVersion: "first", resourcesOmitted: false });
  const failed = expect(draw(doc)).rejects.toThrow("stroke failed");
  const recovered = draw(doc);
  await failed;
  expect((await recovered).sounds).toEqual(doc.sounds);
});
