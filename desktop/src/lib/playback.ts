import type { EvalFrame } from "./document";

export interface FrameRange { start: number; end: number }

export function playbackWindow(frame: number, total: number, loopStart: number | null, loopEnd: number | null, loop: boolean) {
  const last = Math.max(0, total - 1);
  const ranged = loopStart !== null && loopEnd !== null;
  const stop = ranged ? Math.max(0, Math.min(last, loopEnd)) : last;
  const resume = ranged ? Math.max(0, Math.min(stop, loopStart)) : 0;
  const origin = frame >= resume && frame <= stop ? resume : 0;
  const start = origin + Math.floor((frame - origin) / 12) * 12;
  const end = Math.min(last, start + 11, frame <= stop ? stop : last);
  const prefetch: FrameRange[] = [];
  let remaining = 12;
  if (end < stop) {
    const to = Math.min(stop, end + remaining);
    prefetch.push({ start: end + 1, end: to });
    remaining -= to - end;
  }
  if (loop && remaining > 0) prefetch.push({ start: resume, end: Math.min(stop, resume + remaining - 1) });
  return { start, end, prefetch, retained: [{ start: Math.max(0, start - 12), end }, ...prefetch] };
}

export class PlaybackClock {
  private originFrame: number;
  private originTime: number;
  private observed: number;
  private expected: number;

  constructor(frame: number, now: number, private fps: number) {
    this.originFrame = this.observed = this.expected = frame;
    this.originTime = now;
  }

  observe(frame: number, now: number, loopStart?: number, loopEnd?: number): void {
    if (loopStart !== undefined && loopEnd !== undefined && this.expected > loopEnd
      && frame === loopStart + (this.expected - loopEnd - 1) % (loopEnd - loopStart + 1)) {
      this.originFrame += frame - this.expected;
      this.expected = frame;
    }
    if (frame !== this.observed && frame !== this.expected) {
      this.originFrame = frame;
      this.originTime = now;
    }
    this.observed = frame;
  }

  delay(frame: number, now: number): number {
    return Math.max(0, this.originTime + (frame + 1 - this.originFrame) * 1000 / this.fps - now);
  }

  next(frame: number, now: number, audio: number | null | undefined): number {
    const position = audio == null ? this.originFrame + (now - this.originTime) * this.fps / 1000 : audio * this.fps;
    this.expected = Math.max(frame + 1, Math.floor(position + 1e-7));
    return this.expected;
  }
}

export class FrameBuffer {
  private frames = new Map<number, EvalFrame>();
  private requests = new Map<number, Promise<void>>();
  private ranges: FrameRange[] = [{ start: 0, end: Infinity }];

  constructor(private evaluate: (start: number, end: number) => Promise<EvalFrame[]>) {}

  async load(start: number, end: number): Promise<void> {
    const pending = new Set<Promise<void>>();
    while (start <= end) {
      if (this.frames.has(start)) { start++; continue; }
      const existing = this.requests.get(start);
      if (existing) { pending.add(existing); start++; continue; }
      const from = start++;
      while (start <= end && !this.frames.has(start) && !this.requests.has(start)) start++;
      const to = start - 1;
      const request = this.evaluate(from, to).then((frames) => {
        for (const frame of frames) if (this.contains(frame.frame)) this.frames.set(frame.frame, frame);
      }).finally(() => {
        for (let frame = from; frame <= to; frame++) this.requests.delete(frame);
      });
      for (let frame = from; frame <= to; frame++) this.requests.set(frame, request);
      pending.add(request);
    }
    await Promise.all(pending);
  }

  read(start = 0, end = Infinity): EvalFrame[] {
    return [...this.frames.values()].filter((frame) => frame.frame >= start && frame.frame <= end)
      .sort((a, b) => a.frame - b.frame);
  }

  retain(ranges: FrameRange[]): void {
    this.ranges = ranges;
    for (const frame of this.frames.keys()) if (!this.contains(frame)) this.frames.delete(frame);
  }

  private contains(frame: number): boolean {
    return this.ranges.some(({ start, end }) => frame >= start && frame <= end);
  }
}
