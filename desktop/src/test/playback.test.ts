import { describe, expect, it, vi } from "vitest";
import { FrameBuffer, PlaybackClock } from "@/lib/playback";
import type { EvalFrame } from "@/lib/document";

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

  it("evicts distant frames and retries failed requests", async () => {
    const evaluate = vi.fn(async (start: number, end: number) => frames(start, end));
    const buffer = new FrameBuffer(evaluate);
    await buffer.load(0, 35);
    buffer.retain(12, 35);
    expect(buffer.read(0, 35)).toHaveLength(24);
    buffer.retain(12, 47);
    evaluate.mockRejectedValueOnce(new Error("busy"));
    await expect(buffer.load(36, 47)).rejects.toThrow("busy");
    await buffer.load(36, 47);
    expect(buffer.read(36, 47)).toHaveLength(12);
  });

  it("does not restore evicted frames when an old prefetch finishes", async () => {
    let resolve!: (value: EvalFrame[]) => void;
    const buffer = new FrameBuffer(() => new Promise<EvalFrame[]>((done) => { resolve = done; }));
    const pending = buffer.load(0, 11);
    buffer.retain(96, 119);
    resolve(frames(0, 11));
    await pending;
    expect(buffer.read(0, 119)).toEqual([]);
  });
});
