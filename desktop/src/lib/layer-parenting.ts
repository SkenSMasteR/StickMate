import "../export/runtime.js";
import { composeAffine } from "./document";
import type { Affine, Layer, Scene } from "./document";

const runtime = (globalThis as typeof globalThis & {
  StickMate: {
    layerParentMatrix(layers: Layer[], id: string, frame: number): Affine | null;
    cameraLayerMatrix(scene: Scene, id: string, frame: number): Affine | null;
  };
}).StickMate;

export function parentMatrixForLayer(layers: Layer[], id: string, frame: number): Affine | null {
  return runtime.layerParentMatrix(layers, id, frame);
}

export function stageMatrixForLayer(scene: Scene, id: string, frame: number, parent: Affine | null): Affine | null {
  const view = scene.camera ? runtime.cameraLayerMatrix(scene, id, frame) : null;
  return view && parent ? composeAffine(view, parent) : view ?? parent;
}
