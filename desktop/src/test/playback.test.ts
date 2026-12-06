import { describe, expect, it, vi } from "vitest";
import { FrameBuffer, PlaybackClock, playbackWindow } from "@/lib/playback";
import type { EvalFrame } from "@/lib/document";

describe("playback windows", () => {
  it("prefetches across the scene end", () => {
    const window = playbackWindow(48, 60, null, null, true);
    expect(window.start).toBe(48);
    expect(window.end).toBe(59);
    expect(window.prefetch).toEqual([{ start: 0, end: 11 }]);
  });

  it("aligns batches to a custom loop and splits the prefetch at its end", () => {
    const window = playbackWindow(34, 90, 10, 50, true);
    expect(window.start).toBe(34);
    expect(window.end).toBe(45);
    expect(window.prefetch).toEqual([{ start: 46, end: 50 }, { start: 10, end: 16 }]);
    expect(playbackWindow(46, 90, 10, 50, true).prefetch).toEqual([{ start: 10, end: 21 }]);
    expect(playbackWindow(10, 90, 10, 50, true).start).toBe(10);
  });

  it("does not wrap a disabled loop or request beyond its stop", () => {
    expect(playbackWindow(46, 90, 10, 50, false).prefetch).toEqual([]);
    expect(playbackWindow(34, 90, 10, 50, false).prefetch).toEqual([{ start: 46, end: 50 }]);
    expect(playbackWindow(59, 60, null, null, false).prefetch).toEqual([]);
  });

  it("bounds retained frames and prefetch work for short and long loops", () => {
    for (const [total, start, end] of [[1, 0, 0], [60, 2, 54], [200, 17, 132]]) {
      for (let frame = 0; frame < total; frame++) {
        const window = playbackWindow(frame, total, start, end, true);
        expect(window.start).toBeLessThanOrEqual(frame);
        expect(window.end).toBeGreaterThanOrEqual(frame);
        const retained = new Set<number>();
        for (const range of window.retained) {
          expect(range.start).toBeGreaterThanOrEqual(0);
          expect(range.end).toBeLessThan(total);
          for (let i = range.start; i <= range.end; i++) retained.add(i);
        }
        expect(retained.size).toBeLessThanOrEqual(36);
        expect(window.prefetch.reduce((sum, range) => sum + range.end - range.start + 1, 0)).toBeLessThanOrEqual(12);
      }
    }
  });
});

describe("playback clock", () => {
  it("keeps frame deadlines despite render work between ticks", () => {
    const clock = new PlaybackClock(0, 0, 24);
    let now = 0;
    let frame = 0;
    for (let i = 0; i < 60; i++) {
      now += clock.delay(frame, now);
      frame = clock.next(frame, now, null);
      now += 20;
      clock.observe(frame, now);
    }
    expect(frame).toBe(60);
    expect(now - 20).toBeCloseTo(2500, 6);
  });

  it("skips missed frames after a render or evaluation stall", () => {
    const clock = new PlaybackClock(0, 0, 24);
    expect(clock.next(0, 550, null)).toBe(13);
    clock.observe(13, 570);
    expect(clock.delay(13, 570)).toBeCloseTo(13.333333, 5);
  });

  it("restarts the deadline after seeking or wrapping", () => {
    const clock = new PlaybackClock(10, 100, 20);
    expect(clock.next(10, 150, null)).toBe(11);
    clock.observe(3, 170);
    expect(clock.delay(3, 170)).toBe(50);
    expect(clock.next(3, 220, null)).toBe(4);
    clock.observe(100, 230);
    expect(clock.next(100, 280, null)).toBe(101);
  });

  it("uses the audio timeline when it is available", () => {
    const clock = new PlaybackClock(0, 0, 10);
    expect(clock.next(0, 100, 2)).toBe(20);
    clock.observe(20, 100);
    expect(clock.next(20, 200, 2.1)).toBe(21);
  });

  it("preserves elapsed time across multiple missed loop cycles", () => {
    const clock = new PlaybackClock(2, 0, 10);
    expect(clock.next(2, 980, null)).toBe(11);
    clock.observe(3, 980, 2, 5);
    expect(clock.delay(3, 980)).toBe(20);
    expect(clock.next(3, 1000, null)).toBe(4);
  });
});

describe("evaluated frame buffer", () => {
  const frames = (start: number, end: number): EvalFrame[] => Array.from({ length: end - start + 1 }, (_, i) => ({ frame: start + i, layers: [] }));

  it("reuses prefetched frames at a batch boundary", async () => {
    const evaluate = vi.fn(async (start: number, end: number) => frames(start, end));
    const buffer = new FrameBuffer(evaluate);
    await buffer.load(0, 11);
    await buffer.load(12, 23);
    await buffer.load(12, 23);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(buffer.read(12, 23).map((f) => f.frame)).toEqual(Array.from({ length: 12 }, (_, i) => i + 12));
  });

  it("shares an in-flight prefetch with the foreground request", async () => {
    let resolve!: (value: EvalFrame[]) => void;
    const evaluate = vi.fn(() => new Promise<EvalFrame[]>((done) => { resolve = done; }));
    const buffer = new FrameBuffer(evaluate);
    const prefetch = buffer.load(12, 23);
    const foreground = buffer.load(12, 23);
    resolve(frames(12, 23));
    await Promise.all([prefetch, foreground]);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(buffer.read(12, 23)).toHaveLength(12);
  });

  it("shares partial prefetches and waits for every missing frame", async () => {
    const completions: Array<(value: EvalFrame[]) => void> = [];
    const evaluate = vi.fn(() => new Promise<EvalFrame[]>(done => { completions.push(done); }));
    const buffer = new FrameBuffer(evaluate);
    const prefetch = buffer.load(10, 16);
    let ready = false;
    const foreground = buffer.load(10, 21).then(() => { ready = true; });
    expect(evaluate.mock.calls).toEqual([[10, 16], [17, 21]]);
    completions[1](frames(17, 21));
    await Promise.resolve();
    expect(ready).toBe(false);
    completions[0](frames(10, 16));
    await Promise.all([prefetch, foreground]);
    expect(buffer.read(10, 21)).toHaveLength(12);
  });

  it("evaluates only the holes between cached and pending frames", async () => {
    let complete!: (value: EvalFrame[]) => void;
    const evaluate = vi.fn(async (start: number, end: number) => frames(start, end));
    const buffer = new FrameBuffer(evaluate);
    await buffer.load(14, 16);
    evaluate.mockImplementationOnce(() => new Promise(done => { complete = done; }));
    const prefetch = buffer.load(19, 21);
    const foreground = buffer.load(10, 23);
    expect(evaluate.mock.calls).toEqual([[14, 16], [19, 21], [10, 13], [17, 18], [22, 23]]);
    complete(frames(19, 21));
    await Promise.all([prefetch, foreground]);
    expect(buffer.read(10, 23)).toHaveLength(14);
  });

  it("retries a failed shared range without reevaluating successful frames", async () => {
    let fail!: (reason: Error) => void;
    const evaluate = vi.fn(async (start: number, end: number) => frames(start, end));
    evaluate.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const buffer = new FrameBuffer(evaluate);
    const prefetch = buffer.load(10, 16);
    const foreground = buffer.load(10, 21);
    const settled = Promise.allSettled([prefetch, foreground]);
    fail(new Error("busy"));
    expect((await settled).map(result => result.status)).toEqual(["rejected", "rejected"]);
    await buffer.load(10, 21);
    expect(evaluate.mock.calls).toEqual([[10, 16], [17, 21], [10, 16]]);
    expect(buffer.read(10, 21)).toHaveLength(12);
  });

  it("evicts distant frames and retries failed requests", async () => {
    const evaluate = vi.fn(async (start: number, end: number) => frames(start, end));
    const buffer = new FrameBuffer(evaluate);
    await buffer.load(0, 35);
    buffer.retain([{ start: 12, end: 35 }]);
    expect(buffer.read(0, 35)).toHaveLength(24);
    buffer.retain([{ start: 12, end: 47 }]);
    evaluate.mockRejectedValueOnce(new Error("busy"));
    await expect(buffer.load(36, 47)).rejects.toThrow("busy");
    await buffer.load(36, 47);
    expect(buffer.read(36, 47)).toHaveLength(12);
  });

  it("does not restore evicted frames when an old prefetch finishes", async () => {
    let resolve!: (value: EvalFrame[]) => void;
    const buffer = new FrameBuffer(() => new Promise<EvalFrame[]>((done) => { resolve = done; }));
    const pending = buffer.load(0, 11);
    buffer.retain([{ start: 96, end: 119 }]);
    resolve(frames(0, 11));
    await pending;
    expect(buffer.read(0, 119)).toEqual([]);
  });

  it("retains a disjoint loop head and reuses it after wrapping", async () => {
    const evaluate = vi.fn(async (start: number, end: number) => frames(start, end));
    const buffer = new FrameBuffer(evaluate);
    const tail = playbackWindow(50, 60, 2, 54, true);
    buffer.retain(tail.retained);
    await buffer.load(tail.start, tail.end);
    for (const range of tail.prefetch) await buffer.load(range.start, range.end);
    expect(buffer.read().map((f) => f.frame)).toEqual([...Array.from({ length: 12 }, (_, i) => i + 2), 50, 51, 52, 53, 54]);
    const head = playbackWindow(2, 60, 2, 54, true);
    buffer.retain(head.retained);
    await buffer.load(head.start, head.end);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(buffer.read(2, 13)).toHaveLength(12);
  });
});
