import type { EvalFrame } from "./document";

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
  private requests = new Map<string, Promise<void>>();
  private start = 0;
  private end = Infinity;

  constructor(private evaluate: (start: number, end: number) => Promise<EvalFrame[]>) {}

  async load(start: number, end: number): Promise<void> {
    while (start <= end && this.frames.has(start)) start++;
    while (end >= start && this.frames.has(end)) end--;
    if (start > end) return;
    const key = `${start}:${end}`;
    let request = this.requests.get(key);
    if (!request) {
      request = this.evaluate(start, end).then((frames) => {
        for (const frame of frames) if (frame.frame >= this.start && frame.frame <= this.end) this.frames.set(frame.frame, frame);
      }).finally(() => { this.requests.delete(key); });
      this.requests.set(key, request);
    }
    await request;
  }

  read(start: number, end: number): EvalFrame[] {
    return [...this.frames.values()].filter((frame) => frame.frame >= start && frame.frame <= end)
      .sort((a, b) => a.frame - b.frame);
  }

  retain(start: number, end: number): void {
    this.start = start;
    this.end = end;
    for (const frame of this.frames.keys()) if (frame < start || frame > end) this.frames.delete(frame);
  }
}
