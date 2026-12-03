import { applyAffine, composeAffine, gradientBox, gradientPlacement, polygonVertices, shapeGradient } from "@/lib/document";
import type { Affine, Shape } from "@/lib/document";
import { curvedEllipse, transformShape } from "../backend";
import type { MockExtension } from "../backend";

export function preparedTransform(shape: Shape, rotation: number): Shape {
  const ready = structuredClone(shape);
  if (ready.kind === "Group") {
    ready.children = ready.children.map((shape) => preparedTransform(shape, rotation));
    if (ready.clip) ready.clip = ready.clip.map((shape) => preparedTransform(shape, rotation));
  } else {
    const gradient = shapeGradient(shape);
    if (gradient && "gradient" in ready) ready.gradient = { ...gradient, space: gradientPlacement(gradientBox(shape), gradient) };
  }
  return curvedEllipse(ready, rotation);
}

export function reflect(shape: Shape, matrix: Affine, horizontal: boolean): Shape {
  const ready = structuredClone(shape);
  const gradient = shapeGradient(shape);
  const mapped = gradient ? { ...gradient, space: gradientPlacement(gradientBox(shape), gradient) } : null;
  const painted = mapped ? { ...mapped, space: { ...mapped.space, matrix: composeAffine(matrix, mapped.space.matrix) } } : null;
  if (painted?.kind === "linear") painted.angle = Math.atan2(painted.space.matrix.b, painted.space.matrix.a) * 180 / Math.PI;
  if (ready.kind === "Group") {
    ready.children = ready.children.map((shape) => reflect(shape, matrix, horizontal));
    if (ready.clip) ready.clip = ready.clip.map((shape) => reflect(shape, matrix, horizontal));
    return ready;
  }
  if (ready.kind === "Figure") {
    const figure = ready.figure;
    const origin = applyAffine(matrix, figure);
    figure.x = origin.x; figure.y = origin.y;
    figure.rotation = horizontal ? 180 - figure.rotation : -figure.rotation;
    for (const bone of figure.bones) {
      bone.anchor.y *= -1;
      bone.twist *= -1;
      bone.art = bone.art.map((shape) => reflect(shape, { a: 1, b: 0, c: 0, d: -1, e: 0, f: 0 }, false));
    }
    return ready;
  }
  if (ready.kind === "Rect" || ready.kind === "Ellipse") {
    const p = applyAffine(matrix, ready);
    ready.x = p.x - (horizontal ? ready.w : 0);
    ready.y = p.y - (horizontal ? 0 : ready.h);
    ready.gradient = painted;
    return ready;
  }
  if (ready.kind === "Polygon") {
    return { kind: "Path", nodes: polygonVertices(ready.x, ready.y, ready.w, ready.h, ready.sides).map((point) => ({ point: applyAffine(matrix, point), handle_in: null, handle_out: null })),
      closed: true, fill: ready.fill, stroke: ready.stroke, width: ready.width, gradient: painted };
  }
  if (ready.kind === "Text" || ready.kind === "Bitmap") {
    ready.matrix = composeAffine(matrix, ready.matrix ?? { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    return ready;
  }
  if (ready.kind === "Path") ready.gradient = mapped;
  return transformShape(ready, matrix, 1, 1, 0);
}

export const handlers: MockExtension = (context) => ({
  doc_flip_shapes: (args) => context.edit(args.id as string, (doc) => {
    const target = context.layer(doc, args.sceneId as string, args.layerId as string);
    context.writable(target);
    const frame = args.frame as number;
    const snapshot = context.evaluateLayer({ ...target, visible: true }, frame);
    if (!snapshot) throw new Error("frame is out of range");
    const indices = [...new Set(args.indices as number[])];
    if (!indices.length) throw new Error("no shapes selected");
    const pivot = args.pivot as { x: number; y: number };
    if (![pivot.x, pivot.y].every(Number.isFinite)) throw new Error("transform values must be finite");
    const horizontal = args.horizontal as boolean;
    const matrix = { a: horizontal ? -1 : 1, b: 0, c: 0, d: horizontal ? 1 : -1, e: horizontal ? 2 * pivot.x : 0, f: horizontal ? 0 : 2 * pivot.y };
    const updated = indices.map((index): [number, Shape] => {
      if (!snapshot.shapes[index]) throw new Error("unknown shape");
      return [index, reflect(snapshot.shapes[index], matrix, horizontal)];
    });
    const fresh = context.keyIndex(target, frame) < 0;
    const key = target.keys[context.keyAt(target, frame)];
    if (fresh) { key.shapes = structuredClone(snapshot.shapes); key.transform = snapshot.transform; }
    for (const [index, shape] of updated) key.shapes[index] = shape;
  }, "flip_shapes")
});
