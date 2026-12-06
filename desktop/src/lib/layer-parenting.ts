import "../export/runtime.js";
import type { Affine, Layer } from "./document";

export function parentMatrixForLayer(layers: Layer[], id: string, frame: number): Affine | null {
  const runtime = (globalThis as typeof globalThis & {
    StickMate: { layerParentMatrix(layers: Layer[], id: string, frame: number): Affine | null };
  }).StickMate;
  return runtime.layerParentMatrix(layers, id, frame);
}
