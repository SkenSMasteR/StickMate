import "@/export/runtime.js";
import type { Point, Shape, StrokeStyle } from "./document";

const runtime = (globalThis as unknown as {
  StickMate: {
    strokeOutline(shape: Extract<Shape, { kind: "Path" }>): Point[][];
    mixStrokeStyle(a: StrokeStyle | null | undefined, b: StrokeStyle | null | undefined, t: number): StrokeStyle | null | undefined;
  };
}).StickMate;

export const strokeOutline = runtime.strokeOutline;
export const mixStrokeStyle = runtime.mixStrokeStyle;

const dataCache = new WeakMap<Shape, string>();

export function strokeData(shape: Extract<Shape, { kind: "Path" }>): string {
  const cached = dataCache.get(shape);
  if (cached !== undefined) return cached;
  const data = strokeOutline(shape).map(points => points.map((p, i) => `${i ? "L" : "M"}${p.x} ${p.y}`).join("") + "Z").join("");
  dataCache.set(shape, data);
  return data;
}
