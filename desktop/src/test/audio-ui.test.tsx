import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { store } from "./backend";
import { drag, flush, getCanvas, press, renderEditor } from "./utils";

const audio = vi.hoisted(() => ({ hasSounds: true, current: null as number | null,
  ready: vi.fn(), start: vi.fn(), stop: vi.fn(), setMuted: vi.fn(), dispose: vi.fn(),
  position: () => audio.current }));
const createAudio = vi.hoisted(() => vi.fn());
vi.mock("@/lib/timeline-audio", () => ({ createTimelineAudio: createAudio }));

beforeEach(() => {
  createAudio.mockImplementation(() => audio);
  audio.current = null;
  audio.ready.mockResolvedValue(undefined);
  audio.start.mockImplementation(async (position: number) => { audio.current = position; });
  audio.stop.mockImplementation(() => { audio.current = null; });
});
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

async function openAudioProject() {
  const { doc } = await renderEditor();
  const project = store.get(doc.id)!.doc;
  project.fps = 10;
  project.sounds = [{ id: "music", name: "Music.wav", source: "data:audio/wav;base64,AA==", sampleRate: 44100, channels: 2, samples: 441000 }];
  project.scenes[0].layers[0].length = 100;
  project.scenes[0].layers[0].keys[0].sound = { sound: "music", sync: "stream", inPoint: 0, outPoint: null,
    loops: 1, looping: false, effect: "none", envelope: [] };
  await act(async () => { await emit("editor-open", doc.id); });
  await waitFor(() => expect(screen.getByLabelText("Sound cue: music")).toBeTruthy());
  return doc;
}

test("drawing hands reusable audio to the updated controller", async () => {
  createAudio.mockImplementation(() => ({ ...audio }));
  const doc = await openAudioProject();
  const previous = createAudio.mock.results[createAudio.mock.results.length - 1].value;
  await drag(getCanvas(), [[20, 20], [40, 40]]);
  await waitFor(() => expect(store.get(doc.id)!.doc.scenes[0].layers[0].keys[0].shapes).toHaveLength(1));
  expect(createAudio.mock.lastCall?.[2]).toBe(previous);
  expect(audio.dispose).toHaveBeenCalled();
});

test("audio cues are visible and transport mute changes the output gain", async () => {
  await openAudioProject();
  const mute = screen.getByRole("button", { name: "Mute audio" });
  await act(async () => { fireEvent.click(mute); });
  expect(mute.getAttribute("aria-pressed")).toBe("true");
  expect(audio.setMuted).toHaveBeenLastCalledWith(true);
  await act(async () => { fireEvent.click(mute); });
  expect(audio.setMuted).toHaveBeenLastCalledWith(false);
});

test("playback catches up to the audio clock and pause stops the sound", async () => {
  await openAudioProject();
  vi.useFakeTimers();
  await press("space");
  expect(audio.start).toHaveBeenCalledWith(0);
  audio.current = 2;
  await act(async () => { vi.advanceTimersByTime(100); });
  await flush();
  expect((screen.getByLabelText("Frame") as HTMLInputElement).value).toBe("21");
  await press("space");
  expect(audio.current).toBeNull();
});

test("a pending audio start can be cancelled without restarting playback", async () => {
  await openAudioProject();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  audio.start.mockImplementation(async () => { await pending; });
  await press("space");
  await press("space");
  await act(async () => { release(); await pending; });
  await flush();
  expect(screen.getByRole("button", { name: "Play" }).getAttribute("aria-pressed")).toBe("false");
  expect(audio.current).toBeNull();
});
