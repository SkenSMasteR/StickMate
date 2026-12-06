import { act, render, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { expect, test } from "vitest";
import App from "@/App";
import { docNew, identityTransform, inverseAffine, applyAffine } from "@/lib/document";
import type { Affine, Keyframe, Layer, Shape } from "@/lib/document";
import { parentMatrixForLayer } from "@/lib/layer-parenting";
import { mapBounds } from "@/lib/snapping";
import { installBackend, store } from "./backend";
import { click, flush, getCanvas, press } from "./utils";

const shifted = (x: number, y = 0): Affine => ({ a: 1, b: 0, c: 0, d: 1, e: x, f: y });
const instance = (matrix: Affine): Shape => ({ kind: "Instance", symbol: "art", name: "", matrix, visible: true, firstFrame: 0, looping: "singleFrame" });
const key = (frame: number, matrix?: Affine): Keyframe => ({ frame, shapes: matrix ? [instance(matrix)] : [],
  transform: { ...identityTransform }, tween: false, label: null });
const layer = (id: string, parentLayer: string | null = null, matrix?: Affine): Layer => ({ id, name: id, visible: true,
  locked: false, opacity: 1, blend: "normal", effects: [], masked: false, folder: false, children: [], length: 20,
  keys: [{ ...key(0, matrix), parentLayer }] });

test("guide drivers and parent chains retain full affine transforms without inheriting opacity", () => {
  const matrix = { a: 0, b: 2, c: -3, d: 0, e: 100, f: 50 };
  const root = { ...layer("root", null, matrix), guide: true, visible: false, opacity: 0.1 };
  const body = layer("body", "root", shifted(10, 5));
  expect(parentMatrixForLayer([root, body, layer("face", "body")], "face", 0))
    .toEqual({ a: 0, b: 2, c: -3, d: 0, e: 85, f: 70 });
});

test("children follow interpolated parent rotations and scaling", () => {
  const parent = layer("body", null, shifted(0));
  parent.keys = [{ ...key(0, shifted(0)), tween: true }, key(10, { a: 0, b: 2, c: -2, d: 0, e: 100, f: 0 })];
  const matrix = parentMatrixForLayer([parent, layer("face", "body")], "face", 5)!;
  expect(matrix.a).toBeCloseTo(Math.SQRT1_2 * 1.5);
  expect(matrix.b).toBeCloseTo(Math.SQRT1_2 * 1.5);
  expect(matrix.c).toBeCloseTo(-Math.SQRT1_2 * 1.5);
  expect(matrix.e).toBe(50);
});

test("parent changes apply on their exact keyframe", () => {
  const child = layer("child", "a");
  child.keys.push({ ...key(5), parentLayer: "b" });
  const layers = [layer("a", null, shifted(10)), layer("b", null, shifted(100)), child];
  expect(parentMatrixForLayer(layers, "child", 4)?.e).toBe(10);
  expect(parentMatrixForLayer(layers, "child", 5)?.e).toBe(100);
});

test("long parent chains and cyclic input terminate without recursive traversal", () => {
  const layers = Array.from({ length: 200 }, (_, index) => layer(String(index), index < 199 ? String(index + 1) : null, shifted(1)));
  layers.unshift(layer("child", "0"));
  expect(parentMatrixForLayer(layers, "child", 0)?.e).toBe(200);
  layers[layers.length - 1].keys[0].parentLayer = "0";
  const cycle = parentMatrixForLayer(layers, "child", 0)!;
  expect(Object.values(cycle).every(Number.isFinite)).toBe(true);
});

test("snapping bounds and inverse points include parent rotation and skew", () => {
  const parent = { a: 1, b: 0.5, c: 0.25, d: 1, e: 100, f: 50 };
  const bounds = mapBounds({ x: 0, y: 0, w: 10, h: 20 }, { ...identityTransform, x: 5, y: 6, scale: 2, rotation: 90 }, parent);
  expect(bounds.x).toBeCloseTo(66.5);
  expect(bounds.y).toBeCloseTo(38.5);
  expect(bounds.w).toBeCloseTo(45);
  expect(bounds.h).toBeCloseTo(40);
  const restored = applyAffine(inverseAffine(parent)!, applyAffine(parent, { x: 12, y: 34 }));
  expect(restored.x).toBeCloseTo(12);
  expect(restored.y).toBeCloseTo(34);
});

test("pen anchors on a parented layer stay in editable local coordinates", async () => {
  installBackend("editor");
  const doc = await docNew("Parented pen", 800, 600, 24, "#ffffff");
  const state = store.get(doc.id)!;
  const ink = state.doc.scenes[0].layers[0];
  ink.keys[0].parentLayer = "driver";
  state.doc.scenes[0].layers.push({ ...layer("driver", null, shifted(100, 50)), guide: true });
  state.doc.symbols = [{ id: "art", name: "Driver", kind: "graphic", layers: [layer("asset")] }];
  render(<App />);
  await act(async () => { await emit("editor-open", doc.id); });
  await waitFor(() => getCanvas());
  await flush();
  await press("n");
  await click(getCanvas(), [110, 65]);
  await click(getCanvas(), [120, 75]);
  await press("Enter");
  const path = store.get(doc.id)!.doc.scenes[0].layers[0].keys[0].shapes[0];
  expect(path.kind).toBe("Path");
  if (path.kind !== "Path") throw new Error("pen path is missing");
  expect(path.nodes.map(node => node.point)).toEqual([{ x: 10, y: 15 }, { x: 20, y: 25 }]);
  expect(getCanvas().querySelector('g[transform^="matrix(1 0 0 1 100 50)"]')).not.toBeNull();
});
