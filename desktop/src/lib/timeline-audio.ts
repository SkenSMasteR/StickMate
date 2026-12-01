import "../export/runtime.js";
import type { Document } from "./document";

export interface TimelineAudio {
  hasSounds: boolean;
  ready(): Promise<void>;
  start(position: number): Promise<void>;
  stop(): void;
  setMuted(muted: boolean): void;
  position(): number | null;
  render(position: number, duration: number, sampleRate?: number): Promise<AudioBuffer>;
  dispose(): void;
}

export function createTimelineAudio(project: Document, sceneId?: string): TimelineAudio {
  const runtime = (globalThis as typeof globalThis & {
    StickMate: { createAudio(project: unknown): TimelineAudio };
  }).StickMate;
  return runtime.createAudio({ ...project, scenes: sceneId ? project.scenes.filter((scene) => scene.id === sceneId) : project.scenes,
    startFrame: 0, endFrame: null });
}
