import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { mapBounds } from "@/lib/snapping";
import { resolveTimeline } from "@/lib/symbols";
import { preparedTransform } from "./backend/transforms";
import { validateSymbolEdit } from "./backend/symbols";
import { combineShapes } from "@/lib/boolean";
import { mixStrokeStyle } from "@/lib/stroke";
import { parentMatrixForLayer, stageMatrixForLayer } from "@/lib/layer-parenting";
import type { BoolOp } from "@/lib/boolean";
import {
  affineFrom,
  applyAffine,
  bitmapCorners,
  blends,
  boneMatrix,
  clampEasing,
  composeAffine,
  easeProgress,
  figurePlaces,
  flattenPath,
  gradientBox,
  gradientPlacement,
  humanoidFigure,
  linearEasing,
  looksLikeImage,
  polygonVertices,
  sceneLength,
  shapeBounds,
  shapeGradient,
  TEXT_LEADING,
  textCorners,
  unionBoxes
} from "@/lib/document";
import type {
  Affine,
  AlignMode,
  AlignReference,
  Blend,
  Bounds,
  ColorTransform,
  Document,
  Effect,
  EvalMask,
  Easing,
  EvalFrame,
  EvalLayer,
  Figure,
  FrameRun,
  Gradient,
  GradientStop,
  Keyframe,
  Layer,
  LoopMode,
  PathNode,
  Place,
  Point,
  Scene,
  Shape,
  SymbolDef,
  SymbolFilter,
  StrokeStyle,
  Transform
} from "@/lib/document";

let counter = 0;
function id(prefix: string): string {
  counter += 1;
  return `${prefix}${Date.now().toString(16)}${counter.toString(16)}`;
}

function cleanName(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function clampEffect(value: number): number {
  return Number.isFinite(value) ? Math.min(500, Math.max(0, value)) : 0;
}

function sanitizeEffects(effects: Effect[]): Effect[] {
  return effects.map((effect) =>
    effect.kind === "blur"
      ? { kind: "blur", radius: clampEffect(effect.radius) }
      : {
          kind: "shadow",
          x: Math.min(500, Math.max(-500, effect.x)),
          y: Math.min(500, Math.max(-500, effect.y)),
          blur: clampEffect(effect.blur),
          color: effect.color
        }
  );
}

function maskFrom(
  provider: Layer | undefined,
  frame: number,
  symbols: SymbolDef[] = [],
  book: Map<string, Shape[]> = new Map(),
  roots: Layer[] = []
): EvalMask | null {
  if (!provider || provider.folder || !provider.visible || frame >= provider.length) {
    return null;
  }
  const evaluated = evaluateLayer(provider, frame);
  if (!evaluated) {
    return null;
  }
  const elapsed = Math.max(0, frame - heldFrame(provider, frame));
  const mask: EvalMask = {
    transform: evaluated.transform,
    shapes: expandShapes(evaluated.shapes, elapsed, symbols, book)
  };
  const parent = parentOf(provider, frame, roots);
  if (parent) mask.parentMatrix = parent;
  return mask;
}

function validateLayerMasks(layers: Layer[]): void {
  for (let index = 1; index < layers.length; index += 1) {
    const clipped = !maskProvider(layers, index);
    if (layers[index].folder || layers[index].guide || (layers[index].masked && clipped)) {
      layers[index].masked = false;
    }
  }
  if (layers.length > 0) {
    layers[0].masked = false;
  }
  layers.forEach((layer) => validateLayerMasks(layer.children));
}

function validateSceneMasks(target: Scene): void {
  validateFolders(target.layers, 1, []);
  validateLayerMasks(target.layers);
}

const identity = (): Transform => ({
  x: 0,
  y: 0,
  rotation: 0,
  scale: 1,
  opacity: 1
});

function sanitize(t: Transform): Transform {
  return {
    x: t.x,
    y: t.y,
    rotation: t.rotation,
    scale: t.scale <= 0 ? 0.01 : t.scale,
    opacity: Math.min(1, Math.max(0, t.opacity))
  };
}

function lerp(a: Transform, b: Transform, t: number): Transform {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    rotation: a.rotation + (b.rotation - a.rotation) * t,
    scale: a.scale + (b.scale - a.scale) * t,
    opacity: a.opacity + (b.opacity - a.opacity) * t
  };
}

function within(a: Point, b: Point, radius: number): boolean {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy <= radius * radius;
}

function nearSegment(p: Point, a: Point, b: Point, radius: number): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t =
    len2 <= Number.EPSILON
      ? 0
      : Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return within(p, { x: a.x + dx * t, y: a.y + dy * t }, radius);
}

function insidePolygon(p: Point, vertices: Point[]): boolean {
  let inside = false;
  for (let index = 0; index < vertices.length; index += 1) {
    const a = vertices[index];
    const b = vertices[(index + 1) % vertices.length];
    if (a.y > p.y !== b.y > p.y) {
      const cross = a.x + ((p.y - a.y) * (b.x - a.x)) / (b.y - a.y);
      if (p.x < cross) {
        inside = !inside;
      }
    }
  }
  return inside;
}

function finiteShape(value: unknown): boolean {
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(finiteShape);
  }
  if (value && typeof value === "object") {
    return Object.values(value).every(finiteShape);
  }
  return true;
}

export function checkFigure(figure: Figure): void {
  if (
    !Number.isFinite(figure.x) ||
    !Number.isFinite(figure.y) ||
    !Number.isFinite(figure.rotation) ||
    figure.bones.length === 0 ||
    figure.bones.length > 1000
  ) {
    throw new Error("invalid clipboard shape");
  }
  figure.bones.forEach((bone, index) => {
    if (
      (bone.parent !== null && bone.parent >= index) ||
      !Number.isFinite(bone.length) ||
      bone.length < 0 ||
      !Number.isFinite(bone.twist) ||
      Math.abs(bone.twist) > 3600 ||
      !Number.isFinite(bone.width) ||
      bone.width < 0 ||
      bone.width > 1000 ||
      !finiteShape(bone.anchor) ||
      bone.color.length > 1024 ||
      bone.art.length > 10000 ||
      !bone.art.every(finiteShape)
    ) {
      throw new Error("invalid clipboard shape");
    }
  });
}

function invertAffine(matrix: Affine): Affine | null {
  const det = matrix.a * matrix.d - matrix.b * matrix.c;
  if (Math.abs(det) < 1e-9) {
    return null;
  }
  return {
    a: matrix.d / det,
    b: -matrix.b / det,
    c: -matrix.c / det,
    d: matrix.a / det,
    e: (matrix.c * matrix.f - matrix.d * matrix.e) / det,
    f: (matrix.b * matrix.e - matrix.a * matrix.f) / det
  };
}

function flattenedEllipse(shape: Extract<Shape, { kind: "Ellipse" }>): Shape {
  const step = (Math.PI * 2) / 16;
  const k = (4 / 3) * Math.tan(step / 4);
  return {
    kind: "Path",
    closed: true,
    fill: shape.fill,
    stroke: shape.stroke,
    width: shape.width,
    gradient: shape.gradient ?? null,
    nodes: Array.from({ length: 16 }, (_, index) => {
      const angle = index * step;
      const point = {
        x: shape.x + shape.w / 2 + (shape.w / 2) * Math.cos(angle),
        y: shape.y + shape.h / 2 + (shape.h / 2) * Math.sin(angle)
      };
      const dx = -(shape.w / 2) * Math.sin(angle) * k;
      const dy = (shape.h / 2) * Math.cos(angle) * k;
      return {
        point,
        handle_in: { x: point.x - dx, y: point.y - dy },
        handle_out: { x: point.x + dx, y: point.y + dy }
      };
    })
  };
}

function convertedShape(shape: Shape, matrix: Affine, scale: number, rotation: number): Shape {
  const source =
    shape.kind === "Ellipse" && rotation % 90 !== 0 ? flattenedEllipse(shape) : shape;
  const result = transformShape(source, matrix, scale, scale, rotation);
  if ("width" in result) {
    result.width *= scale;
  }
  if (!finiteShape(result)) {
    throw new Error("invalid clipboard shape");
  }
  return result;
}

function artWorld(shape: Shape, place: Place): Shape {
  return convertedShape(shape, boneMatrix(place), 1, (place.angle * 180) / Math.PI);
}

function artLocal(shape: Shape, place: Place): Shape {
  const matrix = invertAffine(boneMatrix(place));
  if (!matrix) {
    throw new Error("bone has no inverse");
  }
  return convertedShape(shape, matrix, 1, -(place.angle * 180) / Math.PI);
}

function figurePlace(figure: Figure, bone: number): Place {
  const place = figurePlaces(figure)[bone];
  if (!place) {
    throw new Error("no such bone");
  }
  return place;
}

function artShapes(figure: Figure): Shape[] {
  const out: Shape[] = [];
  figurePlaces(figure).forEach((place, index) => {
    for (const shape of figure.bones[index].art) {
      try {
        out.push(artWorld(shape, place));
      } catch {
        continue;
      }
    }
  });
  return out;
}

function swingFigure(figure: Figure, bone: number, target: Point): void {
  const places = figurePlaces(figure);
  const place = places[bone];
  if (!place) {
    throw new Error("no such bone");
  }
  const parent = figure.bones[bone].parent;
  const found = parent === null ? undefined : places[parent];
  const parentAngle = found ? found.angle : (figure.rotation * Math.PI) / 180;
  const dx = target.x - place.base.x;
  const dy = target.y - place.base.y;
  if (Math.hypot(dx, dy) < 0.001) {
    throw new Error("the pointer is on the joint");
  }
  figure.bones[bone].twist = ((Math.atan2(dy, dx) - parentAngle) * 180) / Math.PI;
}

function ikChain(figure: Figure, bone: number): number[] {
  const current = figure.bones[bone];
  if (!current) {
    throw new Error("no such bone");
  }
  const out = [bone];
  let parent = current.parent;
  while (parent !== null && figure.bones[parent]) {
    const joined = figure.bones.filter((item) => item.parent === parent).length;
    if (joined !== 1) {
      break;
    }
    out.push(parent);
    parent = figure.bones[parent].parent;
  }
  return out.reverse();
}

function reachFigure(figure: Figure, bone: number, target: Point): void {
  const chain = ikChain(figure, bone);
  let placed = figurePlaces(figure);
  for (let step = 0; step < 48; step += 1) {
    const tip = placed[bone]?.tip;
    if (!tip || Math.hypot(tip.x - target.x, tip.y - target.y) < 0.01) {
      return;
    }
    for (let walk = chain.length - 1; walk >= 0; walk -= 1) {
      const joint = chain[walk];
      const base = placed[joint];
      const arm = placed[bone];
      if (!base || !arm) {
        continue;
      }
      const armX = arm.tip.x - base.base.x;
      const armY = arm.tip.y - base.base.y;
      const goalX = target.x - base.base.x;
      const goalY = target.y - base.base.y;
      if (Math.hypot(armX, armY) < 0.001 || Math.hypot(goalX, goalY) < 0.001) {
        continue;
      }
      const delta = Math.atan2(armX * goalY - armY * goalX, armX * goalX + armY * goalY);
      const turned = (((figure.bones[joint].twist + (delta * 180) / Math.PI) % 360) + 360) % 360;
      figure.bones[joint].twist = turned > 180 ? turned - 360 : turned;
      placed = figurePlaces(figure);
    }
  }
}

function placeArt(figure: Figure, bone: number, shapes: Shape[]): void {
  const place = figurePlace(figure, bone);
  for (const shape of shapes) {
    figure.bones[bone].art.push(artLocal(shape, place));
  }
}

function detachArt(figure: Figure, bone: number): Shape[] {
  const place = figurePlace(figure, bone);
  return figure.bones[bone].art.map((shape) => artWorld(shape, place));
}

function figureOf(shape: Shape): Figure {
  if (shape.kind !== "Figure") {
    throw new Error("shape is not a figure");
  }
  return shape.figure;
}

function shapeHit(shape: Shape, p: Point, radius: number): boolean {
  if (shape.kind === "Group" || shape.kind === "Instance") {
    const box = shapeBounds(shape);
    return (
      p.x >= box.x - radius &&
      p.x <= box.x + box.w + radius &&
      p.y >= box.y - radius &&
      p.y <= box.y + box.h + radius
    );
  }
  if (shape.kind === "Figure") {
    return (
      figurePlaces(shape.figure).some((place, index) => {
        const reach = radius + shape.figure.bones[index].width / 2;
        return (
          nearSegment(p, place.base, place.tip, reach) || within(p, place.tip, reach)
        );
      }) || artShapes(shape.figure).some((item) => shapeHit(item, p, radius))
    );
  }
  if (shape.kind === "Stroke") {
    const reach = radius + shape.width / 2;
    return (
      shape.points.some(
        (point, index) =>
          index > 0 && nearSegment(p, shape.points[index - 1], point, reach)
      ) || (shape.points.length > 0 && within(p, shape.points[0], reach))
    );
  }
  if (shape.kind === "Rect") {
    return (
      p.x >= shape.x - radius &&
      p.x <= shape.x + shape.w + radius &&
      p.y >= shape.y - radius &&
      p.y <= shape.y + shape.h + radius
    );
  }
  if (shape.kind === "Ellipse") {
    const rx = shape.w / 2 + radius;
    const ry = shape.h / 2 + radius;
    if (rx <= 0 || ry <= 0) {
      return false;
    }
    const dx = (p.x - (shape.x + shape.w / 2)) / rx;
    const dy = (p.y - (shape.y + shape.h / 2)) / ry;
    return dx * dx + dy * dy <= 1;
  }
  if (shape.kind === "Polygon") {
    const vertices = polygonVertices(shape.x, shape.y, shape.w, shape.h, shape.sides);
    return (
      insidePolygon(p, vertices) ||
      vertices.some((a, index) =>
        nearSegment(p, a, vertices[(index + 1) % vertices.length], radius)
      )
    );
  }
  if (shape.kind === "Path") {
    const reach = radius + shape.width / 2;
    const outline = flattenPath(shape.nodes, shape.closed);
    return (
      outline.some(
        (point, index) =>
          index > 0 && nearSegment(p, outline[index - 1], point, reach)
      ) ||
      (outline.length > 0 && within(p, outline[0], reach)) ||
      (shape.closed && insidePolygon(p, outline))
    );
  }
  if (shape.kind === "Bitmap") {
    const vertices = bitmapCorners(shape);
    return (
      insidePolygon(p, vertices) ||
      vertices.some((a, index) =>
        nearSegment(p, a, vertices[(index + 1) % vertices.length], radius)
      )
    );
  }
  const vertices = textCorners(shape);
  return (
    insidePolygon(p, vertices) ||
    vertices.some((a, index) =>
      nearSegment(p, a, vertices[(index + 1) % vertices.length], radius)
    )
  );
}

function densify(path: Point[], spacing: number): Point[] {
  const out: Point[] = [];
  for (let index = 0; index < path.length; index += 1) {
    const point = path[index];
    out.push(point);
    const next = path[index + 1];
    if (!next) {
      continue;
    }
    const distance = Math.hypot(next.x - point.x, next.y - point.y);
    const steps = Math.ceil(distance / spacing);
    for (let step = 1; step < steps; step += 1) {
      if (out.length >= 20000) {
        return out;
      }
      const t = step / steps;
      out.push({
        x: point.x + (next.x - point.x) * t,
        y: point.y + (next.y - point.y) * t
      });
    }
  }
  return out;
}

function validateShape(shape: Shape): void {
  if (shape.kind === "Group" || shape.kind === "Instance") {
    for (const filter of shape.filters ?? []) {
      if (!["blur", "glow", "drop-shadow"].includes(filter.kind) ||
        [filter.blurX, filter.blurY, filter.alpha, filter.strength, filter.angle, filter.distance].some((value) => !Number.isFinite(value)) ||
        filter.blurX < 0 || filter.blurY < 0 || filter.strength < 0 || filter.alpha < 0 || filter.alpha > 1 ||
        !Number.isInteger(filter.quality) || filter.quality < 1 || filter.quality > 15 || filter.color.length > 1024) {
        throw new Error("symbol filter parameters are invalid");
      }
    }
  }
  if ((shape.kind === "Group" || shape.kind === "Instance") && shape.color &&
      [...shape.color.mult, ...shape.color.offset].some((value) => !Number.isFinite(value))) {
    throw new Error("color transform must be finite");
  }
  if (shape.kind === "Group") {
    if (shape.children.length === 0) {
      throw new Error("group is empty");
    }
    for (const child of shape.children) {
      validateShape(child);
    }
    for (const child of shape.clip ?? []) validateShape(child);
    return;
  }
  if (shape.kind === "Figure") {
    checkFigure(shape.figure);
    return;
  }
  const gradient = shapeGradient(shape);
  if (gradient) {
    validateGradient(gradient);
  }
  if (shape.kind === "Polygon" && shape.sides < 3) {
    throw new Error("polygon needs at least 3 sides");
  }
  if (shape.kind === "Bitmap") {
    if (!Number.isFinite(shape.x) || !Number.isFinite(shape.y)) {
      throw new Error("bitmap coordinates must be finite");
    }
    if (
      !Number.isFinite(shape.w) ||
      !Number.isFinite(shape.h) ||
      shape.w <= 0 ||
      shape.h <= 0 ||
      shape.w > 16384 ||
      shape.h > 16384
    ) {
      throw new Error("bitmap size must be between 1 and 16384");
    }
    if (!looksLikeImage(shape.source)) {
      throw new Error("bitmap must be an embedded png, jpeg, gif or svg");
    }
    if (shape.matrix) {
      const m = shape.matrix;
      if (![m.a, m.b, m.c, m.d, m.e, m.f].every(Number.isFinite)) {
        throw new Error("bitmap matrix must be finite");
      }
    }
  }
  if (shape.kind === "Text") {
    if (shape.text.trim() === "") {
      throw new Error("text is empty");
    }
    if (!Number.isFinite(shape.size) || shape.size <= 0) {
      throw new Error("text size must be positive");
    }
    if (
      shape.spacing !== undefined &&
      (!Number.isFinite(shape.spacing) || shape.spacing < -500 || shape.spacing > 500)
    ) {
      throw new Error("text spacing must be between -500 and 500");
    }
    if (
      shape.leading !== undefined &&
      (!Number.isFinite(shape.leading) || shape.leading < 0.2 || shape.leading > 10)
    ) {
      throw new Error("text line spacing must be between 0.2 and 10");
    }
    if (
      shape.align !== undefined &&
      shape.align !== "left" &&
      shape.align !== "center" &&
      shape.align !== "right"
    ) {
      throw new Error("unknown text alignment");
    }
    if (!Number.isFinite(shape.x) || !Number.isFinite(shape.y)) {
      throw new Error("text coordinates must be finite");
    }
    if (shape.matrix) {
      const m = shape.matrix;
      if (![m.a, m.b, m.c, m.d, m.e, m.f].every(Number.isFinite)) {
        throw new Error("text matrix must be finite");
      }
    }
  }
  if (shape.kind === "Path") {
    if (shape.closed && shape.nodes.length < 3) {
      throw new Error("closed path needs at least 3 nodes");
    }
    if (shape.nodes.length < 2) {
      throw new Error("path needs at least 2 nodes");
    }
    for (const node of shape.nodes) {
      for (const point of [node.point, node.handle_in, node.handle_out]) {
        if (point && (!Number.isFinite(point.x) || !Number.isFinite(point.y))) {
          throw new Error("path coordinates must be finite");
        }
      }
    }
    if (shape.width < 0.5 || shape.width > 200) {
      throw new Error("width must be between 0.5 and 200");
    }
  }
}

function paintFill(shape: Shape, color: string): Shape {
  if (shape.kind === "Group") {
    return {
      kind: "Group",
      children: shape.children.map((child) => paintFill(child, color))
    };
  }
  if (shape.kind === "Figure") {
    return {
      kind: "Figure",
      figure: {
        ...shape.figure,
        bones: shape.figure.bones.map((bone) => ({
          ...bone,
          color,
          art: bone.art.map((item) => paintFill(item, color))
        }))
      }
    };
  }
  if (
    shape.kind === "Stroke" ||
    shape.kind === "Text" ||
    shape.kind === "Bitmap" ||
    shape.kind === "Instance"
  ) {
    return shape;
  }
  return { ...shape, fill: color, gradient: null };
}

function cornersPath(
  corners: Point[],
  matrix: Affine,
  fill: string,
  stroke: string,
  width: number,
  gradient: Gradient | null
): Shape {
  const nodes: PathNode[] = corners.map((point) => ({
    point: applyAffine(matrix, point),
    handle_in: null,
    handle_out: null
  }));
  return { kind: "Path", nodes, closed: true, fill, stroke, width, gradient };
}

function rotatedGradient(gradient: Gradient | null | undefined, rotation: number): Gradient | null {
  if (!gradient) {
    return null;
  }
  return gradient.kind === "linear"
    ? { ...gradient, angle: gradient.angle + rotation }
    : gradient;
}

function transformedGradient(gradient: Gradient | null | undefined, matrix: Affine, rotation: number): Gradient | null {
  if (!gradient?.space) return rotatedGradient(gradient, rotation);
  const placed = composeAffine(matrix, gradient.space.matrix);
  return { ...gradient, ...(gradient.kind === "linear" ? { angle: Math.atan2(placed.b, placed.a) * 180 / Math.PI } : {}), space: { ...gradient.space, matrix: placed } };
}

function validateGradient(gradient: Gradient): void {
  if (gradient.space) {
    const m = gradient.space.matrix;
    if (![m.a, m.b, m.c, m.d, m.e, m.f, gradient.space.focal].every(Number.isFinite) || Math.abs(gradient.space.focal) > 1 || Math.abs(m.a * m.d - m.b * m.c) < 1e-12) throw new Error("gradient placement is invalid");
  }
  if (gradient.stops.length < 2) {
    throw new Error("gradient needs at least 2 stops");
  }
  if (gradient.stops.length > 32) {
    throw new Error("gradient has too many stops");
  }
  if (gradient.kind === "linear" && !Number.isFinite(gradient.angle)) {
    throw new Error("gradient angle must be finite");
  }
  let previous = 0;
  gradient.stops.forEach((stop, index) => {
    if (!Number.isFinite(stop.offset) || stop.offset < 0 || stop.offset > 1) {
      throw new Error("gradient stop offset must be between 0 and 1");
    }
    if (index > 0 && stop.offset < previous) {
      throw new Error("gradient stops must be in order");
    }
    if (stop.color.length > 1024) {
      throw new Error("gradient stop color is too long");
    }
    previous = stop.offset;
  });
}

export function transformShape(
  shape: Shape,
  matrix: Affine,
  sx: number,
  sy: number,
  rotation: number
): Shape {
  if (shape.kind === "Group") {
    return {
      kind: "Group",
      blend: shape.blend,
      color: shape.color,
      clip: shape.clip?.map((child) => transformShape(child, matrix, sx, sy, rotation)),
      filters: shape.filters,
      children: shape.children.map((child) => transformShape(child, matrix, sx, sy, rotation))
    };
  }
  if (shape.kind === "Figure") {
    if (Math.abs(sx - sy) > 0.0001) {
      throw new Error("a figure cannot be stretched in one direction");
    }
    const scale = Math.sqrt(matrix.a * matrix.d - matrix.b * matrix.c);
    const grown: Affine = { a: scale, b: 0, c: 0, d: scale, e: 0, f: 0 };
    const moved = applyAffine(matrix, { x: shape.figure.x, y: shape.figure.y });
    return {
      kind: "Figure",
      figure: {
        x: moved.x,
        y: moved.y,
        rotation: shape.figure.rotation + rotation,
        bones: shape.figure.bones.map((bone) => ({
          ...bone,
          anchor: { x: bone.anchor.x * scale, y: bone.anchor.y * scale },
          length: bone.length * scale,
          width: bone.width * scale,
          art: bone.art.map((item) => transformShape(item, grown, scale, scale, 0))
        }))
      }
    };
  }
  if (shape.kind === "Instance") {
    return { ...shape, matrix: composeAffine(matrix, shape.matrix ?? { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) };
  }
  if (shape.kind === "Stroke") {
    return {
      ...shape,
      points: shape.points.map((point) => applyAffine(matrix, point))
    };
  }
  if (shape.kind === "Path") {
    return {
      ...shape,
      strokeStyle: shape.strokeStyle ? { ...shape.strokeStyle, matrix: composeAffine(matrix, shape.strokeStyle.matrix) } : shape.strokeStyle,
      gradient: transformedGradient(shape.gradient, matrix, 0),
      nodes: shape.nodes.map((node) => ({
        point: applyAffine(matrix, node.point),
        handle_in: node.handle_in ? applyAffine(matrix, node.handle_in) : null,
        handle_out: node.handle_out ? applyAffine(matrix, node.handle_out) : null
      }))
    };
  }
  if (shape.kind === "Text") {
    if (!shape.matrix && rotation === 0 && sx === sy) {
      const q = applyAffine(matrix, { x: shape.x, y: shape.y });
      return {
        ...shape,
        x: q.x,
        y: q.y,
        size: shape.size * sx,
        spacing: (shape.spacing ?? 0) * sx
      };
    }
    return { ...shape, matrix: shape.matrix ? composeAffine(matrix, shape.matrix) : matrix };
  }
  if (shape.kind === "Bitmap") {
    if (!shape.matrix && rotation === 0 && sx === sy) {
      const scale = Math.sqrt(matrix.a * matrix.d - matrix.b * matrix.c);
      const corner = applyAffine(matrix, { x: shape.x, y: shape.y });
      return {
        kind: "Bitmap",
        x: corner.x,
        y: corner.y,
        w: shape.w * scale,
        h: shape.h * scale,
        source: shape.source
      };
    }
    return { ...shape, matrix: shape.matrix ? composeAffine(matrix, shape.matrix) : matrix };
  }
  if (shape.kind === "Ellipse" && rotation !== 0) {
    if (rotation % 90 !== 0) {
      throw new Error("ellipse cannot be rotated");
    }
    const center = applyAffine(matrix, {
      x: shape.x + shape.w / 2,
      y: shape.y + shape.h / 2
    });
    const odd = Math.abs(Math.trunc(rotation / 90)) % 2 === 1;
    const nw = odd ? shape.h * sy : shape.w * sx;
    const nh = odd ? shape.w * sx : shape.h * sy;
    return { ...shape, x: center.x - nw / 2, y: center.y - nh / 2, w: nw, h: nh, gradient: transformedGradient(shape.gradient, matrix, 0) };
  }
  if (shape.kind === "Rect" && rotation !== 0) {
    return cornersPath(
      [
        { x: shape.x, y: shape.y },
        { x: shape.x + shape.w, y: shape.y },
        { x: shape.x + shape.w, y: shape.y + shape.h },
        { x: shape.x, y: shape.y + shape.h }
      ],
      matrix,
      shape.fill,
      shape.stroke,
      shape.width,
      transformedGradient(shape.gradient, matrix, rotation)
    );
  }
  if (shape.kind === "Polygon" && rotation !== 0) {
    return cornersPath(
      polygonVertices(shape.x, shape.y, shape.w, shape.h, shape.sides),
      matrix,
      shape.fill,
      shape.stroke,
      shape.width,
      transformedGradient(shape.gradient, matrix, rotation)
    );
  }
  const q = applyAffine(matrix, { x: shape.x, y: shape.y });
  return { ...shape, x: q.x, y: q.y, w: shape.w * sx, h: shape.h * sy, gradient: transformedGradient(shape.gradient, matrix, 0) };
}

const alignModes: AlignMode[] = [
  "left",
  "center_h",
  "right",
  "top",
  "center_v",
  "bottom",
  "distribute_h",
  "distribute_v"
];

const alignReferences: AlignReference[] = ["stage", "selection"];

function parseAlignMode(value: unknown): AlignMode {
  if (alignModes.includes(value as AlignMode)) {
    return value as AlignMode;
  }
  throw new Error("unknown align mode");
}

function parseAlignReference(value: unknown): AlignReference {
  if (alignReferences.includes(value as AlignReference)) {
    return value as AlignReference;
  }
  throw new Error("unknown align reference");
}

function alignOffsets(
  stage: Bounds,
  source: Bounds[],
  indices: number[],
  mode: AlignMode,
  reference: AlignReference
): Array<[number, number, number]> {
  const referenceBox =
    reference === "stage"
      ? stage
      : unionBoxes(indices.map((index) => source[index])) ?? { x: 0, y: 0, w: 0, h: 0 };
  const offsets: Array<[number, number, number]> = [];
  if (mode === "left" || mode === "center_h" || mode === "right") {
    for (const index of indices) {
      const item = source[index];
      const dx =
        mode === "left"
          ? referenceBox.x - item.x
          : mode === "right"
            ? referenceBox.x + referenceBox.w - (item.x + item.w)
            : referenceBox.x + referenceBox.w / 2 - (item.x + item.w / 2);
      offsets.push([index, dx, 0]);
    }
  } else if (mode === "top" || mode === "center_v" || mode === "bottom") {
    for (const index of indices) {
      const item = source[index];
      const dy =
        mode === "top"
          ? referenceBox.y - item.y
          : mode === "bottom"
            ? referenceBox.y + referenceBox.h - (item.y + item.h)
            : referenceBox.y + referenceBox.h / 2 - (item.y + item.h / 2);
      offsets.push([index, 0, dy]);
    }
  } else if (indices.length >= 3) {
    const horizontal = mode === "distribute_h";
    const placed = indices
      .map((index) => {
        const item = source[index];
        return {
          edge: horizontal ? item.x : item.y,
          size: horizontal ? item.w : item.h,
          index
        };
      })
      .sort((a, b) => a.edge - b.edge || a.index - b.index);
    const start = horizontal ? referenceBox.x : referenceBox.y;
    const span = horizontal ? referenceBox.w : referenceBox.h;
    const total = placed.reduce((sum, item) => sum + item.size, 0);
    const gap = (span - total) / (placed.length - 1);
    let cursor = start;
    for (const item of placed) {
      const delta = cursor - item.edge;
      offsets.push(horizontal ? [item.index, delta, 0] : [item.index, 0, delta]);
      cursor += item.size + gap;
    }
  }
  return offsets.filter(([, dx, dy]) => dx !== 0 || dy !== 0);
}

const emptyKey = (frame: number): Keyframe => ({
  frame,
  shapes: [],
  transform: identity(),
  tween: false,
  easing: { ...linearEasing },
  label: null
});

function newLayer(name: string): Layer {
  return {
    id: id("l"),
    name,
    visible: true,
    locked: false,
    opacity: 1,
    blend: "normal",
    effects: [],
    masked: false,
    length: 1,
    keys: [emptyKey(0)],
    folder: false,
    children: []
  };
}

function newFolder(name: string): Layer {
  return {
    id: id("l"),
    name,
    visible: true,
    locked: false,
    opacity: 1,
    blend: "normal",
    effects: [],
    masked: false,
    length: 0,
    keys: [],
    folder: true,
    children: []
  };
}

const maxFolderDepth = 16;

function findLayer(layers: Layer[], layerId: string): Layer | null {
  for (const layer of layers) {
    if (layer.id === layerId) {
      return layer;
    }
    const nested = findLayer(layer.children, layerId);
    if (nested) {
      return nested;
    }
  }
  return null;
}

function leafCount(layers: Layer[]): number {
  return layers.reduce((total, layer) => total + (layer.folder ? leafCount(layer.children) : 1), 0);
}

function subtreeLeafCount(layer: Layer): number {
  return layer.folder ? layer.children.reduce((total, child) => total + subtreeLeafCount(child), 0) : 1;
}

function containsLayer(layers: Layer[], layerId: string): boolean {
  return layers.some((layer) => layer.id === layerId || containsLayer(layer.children, layerId));
}

function subtreeHeight(layer: Layer): number {
  return 1 + layer.children.reduce((tallest, child) => Math.max(tallest, subtreeHeight(child)), 0);
}

function layerDepth(layers: Layer[], layerId: string, level: number): number | null {
  for (const layer of layers) {
    if (layer.id === layerId) {
      return level;
    }
    const nested = layerDepth(layer.children, layerId, level + 1);
    if (nested !== null) {
      return nested;
    }
  }
  return null;
}

function ancestorLocked(layers: Layer[], layerId: string, inherited = false): boolean {
  for (const layer of layers) {
    if (layer.id === layerId) {
      return inherited;
    }
    if (ancestorLocked(layer.children, layerId, inherited || layer.locked)) {
      return true;
    }
  }
  return false;
}

function reseedLayer(layer: Layer): void {
  reseedLayers([layer]);
}

function reseedLayers(layers: Layer[]): void {
  const ids = new Map<string, string>();
  const assign = (items: Layer[]) => items.forEach(item => {
    const next = id("l");
    ids.set(item.id, next);
    item.id = next;
    assign(item.children);
  });
  const link = (items: Layer[]) => items.forEach(item => {
    item.keys.forEach(key => {
      if (key.parentLayer && ids.has(key.parentLayer)) key.parentLayer = ids.get(key.parentLayer)!;
    });
    link(item.children);
  });
  assign(layers);
  link(layers);
}

function insertLayerTree(
  layers: Layer[],
  parentId: string | null | undefined,
  index: number,
  layer: Layer
): void {
  if (parentId === null || parentId === undefined) {
    layers.splice(Math.min(index, layers.length), 0, layer);
    return;
  }
  for (const current of layers) {
    if (current.id === parentId) {
      if (!current.folder) {
        throw new Error("target is not a folder");
      }
      current.children.splice(Math.min(index, current.children.length), 0, layer);
      return;
    }
    if (findLayer(current.children, parentId)) {
      insertLayerTree(current.children, parentId, index, layer);
      return;
    }
  }
  throw new Error("unknown folder");
}

function removeLayerTree(layers: Layer[], layerId: string): Layer {
  const index = layers.findIndex((layer) => layer.id === layerId);
  if (index >= 0) {
    return layers.splice(index, 1)[0];
  }
  for (const layer of layers) {
    if (findLayer(layer.children, layerId)) {
      return removeLayerTree(layer.children, layerId);
    }
  }
  throw new Error("unknown layer");
}

function duplicateLayerTree(layers: Layer[], layerId: string): void {
  const index = layers.findIndex((layer) => layer.id === layerId);
  if (index >= 0) {
    const copy = structuredClone(layers[index]);
    reseedLayer(copy);
    copy.name = `${copy.name} copy`;
    layers.splice(index + 1, 0, copy);
    return;
  }
  for (const layer of layers) {
    if (findLayer(layer.children, layerId)) {
      duplicateLayerTree(layer.children, layerId);
      return;
    }
  }
  throw new Error("unknown layer");
}

function openFolderTree(layers: Layer[], folderId: string): void {
  const index = layers.findIndex((layer) => layer.id === folderId);
  if (index >= 0) {
    if (!layers[index].folder) {
      throw new Error("target is not a folder");
    }
    const [folder] = layers.splice(index, 1);
    folder.children.forEach((child, offset) => layers.splice(index + offset, 0, child));
    return;
  }
  for (const layer of layers) {
    if (findLayer(layer.children, folderId)) {
      openFolderTree(layer.children, folderId);
      return;
    }
  }
  throw new Error("unknown folder");
}

function setLayerMask(layers: Layer[], layerId: string, masked: boolean): void {
  for (let index = 0; index < layers.length; index += 1) {
    if (layers[index].id === layerId) {
      if (masked) {
        if (layers[index].folder) {
          throw new Error("folders cannot be clipped");
        }
        if (index === 0) {
          throw new Error("the top layer cannot be clipped");
        }
        if (layers[index].guide) throw new Error("guide layers cannot be clipped");
        const previous = layers.slice(0, index).reverse().find(layer => !layer.guide);
        if (!previous) throw new Error("clipping needs a published layer above");
        if (previous.masked && !maskProvider(layers, index)) {
          throw new Error("a mask layer cannot itself be clipped");
        }
        if (previous.folder) {
          throw new Error("clipping needs a layer directly above");
        }
      }
      layers[index].masked = masked;
      return;
    }
    if (findLayer(layers[index].children, layerId)) {
      setLayerMask(layers[index].children, layerId, masked);
      return;
    }
  }
  throw new Error("unknown layer");
}

function validateFolders(layers: Layer[], level: number, ids: string[]): void {
  for (const layer of layers) {
    if (level > maxFolderDepth) {
      throw new Error("folders cannot nest deeper than 16 levels");
    }
    if (!layer.id || ids.includes(layer.id)) {
      throw new Error("duplicate layer id");
    }
    ids.push(layer.id);
    if (layer.folder) {
      if (layer.keys.length > 0 || layer.masked) {
        throw new Error("folders cannot hold keyframes or clips");
      }
      validateFolders(layer.children, level + 1, ids);
    } else if (layer.children.length > 0) {
      throw new Error("only folders can hold layers");
    }
  }
}

function newScene(name: string): Scene {
  return { id: id("s"), name, layers: [newLayer("Layer 1")] };
}

function keyIndex(layer: Layer, frame: number): number {
  return layer.keys.findIndex((key) => key.frame === frame);
}

function heldIndex(layer: Layer, frame: number): number {
  let found = -1;
  layer.keys.forEach((key, index) => {
    if (key.frame <= frame) {
      found = index;
    }
  });
  return found;
}

function keyAt(layer: Layer, frame: number): number {
  const existing = keyIndex(layer, frame);
  if (existing >= 0) {
    return existing;
  }
  const held = heldIndex(layer, frame);
  const evaluated = held >= 0 && layer.keys[held].tween
    ? evaluateLayer({ ...layer, visible: true, guide: false }, frame) : null;
  const driver = layer.keys[held]?.rigMatrix;
  const next = layer.keys[held + 1];
  const rigMatrix = driver && layer.keys[held].tween && next
    ? mixPlacement(driver, next.rigMatrix ?? { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
      easeProgress((frame - layer.keys[held].frame) / (next.frame - layer.keys[held].frame), layer.keys[held].easing)) : driver;
  const key: Keyframe =
    held >= 0
      ? {
          frame,
          parentLayer: layer.keys[held].parentLayer,
          rigMatrix: structuredClone(rigMatrix),
          shapes: structuredClone(evaluated?.shapes ?? layer.keys[held].shapes),
          transform: { ...(evaluated?.transform ?? layer.keys[held].transform) },
          tween: false,
          easing: { ...linearEasing },
          label: null
        }
      : emptyKey(frame);
  const at = layer.keys.filter((item) => item.frame < frame).length;
  layer.keys.splice(at, 0, key);
  layer.length = Math.max(layer.length, frame + 1);
  return at;
}

function writable(layer: Layer): void {
  if (layer.locked) {
    throw new Error("layer is locked");
  }
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function mixPoint(a: Point, b: Point, t: number): Point {
  return { x: mix(a.x, b.x, t), y: mix(a.y, b.y, t) };
}

function mixBytes(value: string): number[] | null {
  if (value.charAt(0) !== "#") {
    return null;
  }
  const hex = value.slice(1);
  if (/^[0-9a-fA-F]{3,4}$/.test(hex)) {
    return [
      parseInt(hex.charAt(0), 16) * 17,
      parseInt(hex.charAt(1), 16) * 17,
      parseInt(hex.charAt(2), 16) * 17,
      hex.length === 4 ? parseInt(hex.charAt(3), 16) * 17 : 255
    ];
  }
  if (/^(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(hex)) {
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      hex.length === 8 ? parseInt(hex.slice(6, 8), 16) : 255
    ];
  }
  return null;
}

function mixColor(a: string, b: string, t: number): string {
  const from = mixBytes(a);
  const to = mixBytes(b);
  if (!from || !to) {
    return a;
  }
  let out = "#";
  for (let index = 0; index < (from[3] === 255 && to[3] === 255 ? 3 : 4); index += 1) {
    out += Math.floor(mix(from[index], to[index], t) + 0.5)
      .toString(16)
      .padStart(2, "0");
  }
  return out;
}

function mixHandle(
  a: Point | null | undefined,
  b: Point | null | undefined,
  aPoint: Point,
  bPoint: Point,
  t: number
): Point | null {
  if (!a && !b) {
    return null;
  }
  return mixPoint(a ?? aPoint, b ?? bPoint, t);
}

function mixAffine(a: Affine, b: Affine, t: number): Affine {
  return {
    a: mix(a.a, b.a, t),
    b: mix(a.b, b.b, t),
    c: mix(a.c, b.c, t),
    d: mix(a.d, b.d, t),
    e: mix(a.e, b.e, t),
    f: mix(a.f, b.f, t)
  };
}

function gradientsMixable(a: Gradient | null, b: Gradient | null): boolean {
  if (!a && !b) {
    return true;
  }
  return !!a && !!b && a.kind === b.kind && a.stops.length === b.stops.length;
}

function placementParts(matrix: Affine): number[] {
  const scale = Math.hypot(matrix.a, matrix.b);
  return scale < 1e-12 ? [0, 0, matrix.c, matrix.d] : [
    Math.atan2(matrix.b, matrix.a),
    scale,
    (matrix.a * matrix.c + matrix.b * matrix.d) / scale,
    (matrix.a * matrix.d - matrix.b * matrix.c) / scale
  ];
}

function mixPlacement(a: Affine, b: Affine, t: number): Affine {
  const [angle, sx, skew, sy] = placementParts(a);
  const [otherAngle, otherSx, otherSkew, otherSy] = placementParts(b);
  if (sx === 0 || otherSx === 0) return mixAffine(a, b, t);
  const tau = Math.PI * 2;
  const delta = otherAngle - angle + Math.PI;
  const rotation = angle + (((delta % tau + tau) % tau) - Math.PI) * t;
  const scaleX = mix(sx, otherSx, t);
  const scaleY = mix(sy, otherSy, t);
  const shear = mix(skew, otherSkew, t);
  const sin = Math.sin(rotation);
  const cos = Math.cos(rotation);
  return {
    a: cos * scaleX, b: sin * scaleX,
    c: cos * shear - sin * scaleY, d: sin * shear + cos * scaleY,
    e: mix(a.e, b.e, t), f: mix(a.f, b.f, t)
  };
}

function mixStops(a: GradientStop[], b: GradientStop[], t: number): GradientStop[] {
  return a.map((stop, index) => ({
    offset: mix(stop.offset, b[index].offset, t),
    color: mixColor(stop.color, b[index].color, t)
  }));
}

function mixGradient(a: Gradient | null, b: Gradient | null, t: number): Gradient | null {
  if (a && b && a.kind === b.kind && a.stops.length === b.stops.length) {
    const stops = mixStops(a.stops, b.stops, t);
    const space = a.space && b.space ? { matrix: mixAffine(a.space.matrix, b.space.matrix, t), spread: a.space.spread, focal: mix(a.space.focal, b.space.focal, t) } : a.space;
    if (a.kind === "linear" && b.kind === "linear") {
      return { kind: "linear", angle: mix(a.angle, b.angle, t), stops, ...(space ? { space } : {}) };
    }
    return { kind: "radial", stops, ...(space ? { space } : {}) };
  }
  return a ? structuredClone(a) : null;
}

function mixable(a: Shape, b: Shape): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  const fills = gradientsMixable(shapeGradient(a), shapeGradient(b));
  if (a.kind === "Rect" || a.kind === "Ellipse") {
    return fills;
  }
  if (a.kind === "Text" || a.kind === "Bitmap") {
    return true;
  }
  if (a.kind === "Instance" && b.kind === "Instance") {
    return a.symbol === b.symbol;
  }
  if (a.kind === "Polygon" && b.kind === "Polygon") {
    return a.sides === b.sides && fills;
  }
  if (a.kind === "Stroke" && b.kind === "Stroke") {
    return a.points.length === b.points.length && a.points.length > 1;
  }
  if (a.kind === "Path" && b.kind === "Path") {
    return (
      a.closed === b.closed && a.nodes.length === b.nodes.length && a.nodes.length > 1 && fills
    );
  }
  if (a.kind === "Group" && b.kind === "Group") {
    return (
      a.children.length > 0 &&
      a.children.length === b.children.length &&
      a.children.every((child, index) => mixable(child, b.children[index]))
    );
  }
  if (a.kind === "Figure" && b.kind === "Figure") {
    return (
      a.figure.bones.length === b.figure.bones.length &&
      a.figure.bones.every((bone, index) => {
        const other = b.figure.bones[index];
        return (
          bone.parent === other.parent &&
          bone.art.length === other.art.length &&
          bone.art.every((item, position) => mixable(item, other.art[position]))
        );
      })
    );
  }
  return false;
}

function mixColorTransform(a: ColorTransform | null | undefined, b: ColorTransform | null | undefined, t: number): ColorTransform | undefined {
  if (!a && !b) return undefined;
  const identity: ColorTransform = { mult: [1, 1, 1, 1], offset: [0, 0, 0, 0] };
  const left = a ?? identity;
  const right = b ?? identity;
  return {
    mult: left.mult.map((value, i) => mix(value, right.mult[i], t)) as ColorTransform["mult"],
    offset: left.offset.map((value, i) => mix(value, right.offset[i], t)) as ColorTransform["offset"]
  };
}

function mixSymbolFilters(a: SymbolFilter[] = [], b: SymbolFilter[] = [], t: number): SymbolFilter[] | undefined {
  const matched = b.map(() => false);
  const neutral = (filter: SymbolFilter): SymbolFilter => ({ ...filter, blurX: 0, blurY: 0, strength: 0, distance: 0 });
  const blend = (left: SymbolFilter, right: SymbolFilter): SymbolFilter => ({
    ...left,
    blurX: mix(left.blurX, right.blurX, t), blurY: mix(left.blurY, right.blurY, t),
    quality: Math.max(1, Math.min(15, Math.round(mix(left.quality, right.quality, t)))),
    color: mixColor(left.color, right.color, t), alpha: mix(left.alpha, right.alpha, t),
    strength: mix(left.strength, right.strength, t), angle: mix(left.angle, right.angle, t),
    distance: mix(left.distance, right.distance, t)
  });
  const out = a.map((filter) => {
    const index = b.findIndex((other, i) => !matched[i] && other.kind === filter.kind);
    if (index < 0) return blend(filter, neutral(filter));
    matched[index] = true;
    return blend(filter, b[index]);
  });
  b.forEach((filter, i) => { if (!matched[i]) out.push(blend(neutral(filter), filter)); });
  return out.length ? out : undefined;
}

function mixShape(a: Shape, b: Shape, t: number): Shape {
  if (t <= 0) {
    return structuredClone(a);
  }
  if (t >= 1) {
    return structuredClone(b);
  }
  const left = shapeGradient(a), right = shapeGradient(b);
  if (left && right && Boolean(left.space) !== Boolean(right.space) && gradientsMixable(left, right)) {
    const mapped = (shape: Shape, gradient: Gradient): Shape => ({ ...shape, gradient: { ...gradient, space: gradientPlacement(gradientBox(shape), gradient) } } as Shape);
    return mixShape(mapped(a, left), mapped(b, right), t);
  }
  if (a.kind === "Instance" && b.kind === "Instance" && a.symbol === b.symbol) {
    const identity = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    return { ...a, matrix: mixPlacement(a.matrix ?? identity, b.matrix ?? identity, t), color: mixColorTransform(a.color, b.color, t), filters: mixSymbolFilters(a.filters, b.filters, t) };
  }
  if (a.kind === "Group" && b.kind === "Group" && mixable(a, b)) {
    return {
      kind: "Group",
      color: mixColorTransform(a.color, b.color, t),
      clip: a.clip,
      filters: mixSymbolFilters(a.filters, b.filters, t),
      children: a.children.map((child, index) => mixShape(child, b.children[index], t))
    };
  }
  if (a.kind === "Figure" && b.kind === "Figure" && mixable(a, b)) {
    return {
      kind: "Figure",
      figure: {
        x: mix(a.figure.x, b.figure.x, t),
        y: mix(a.figure.y, b.figure.y, t),
        rotation: mix(a.figure.rotation, b.figure.rotation, t),
        bones: a.figure.bones.map((bone, index) => {
          const other = b.figure.bones[index];
          return {
            parent: bone.parent,
            anchor: mixPoint(bone.anchor, other.anchor, t),
            length: mix(bone.length, other.length, t),
            twist: mix(bone.twist, other.twist, t),
            width: mix(bone.width, other.width, t),
            color: mixColor(bone.color, other.color, t),
            art: bone.art.map((item, position) => mixShape(item, other.art[position], t))
          };
        })
      }
    };
  }
  if (a.kind === "Rect" && b.kind === "Rect") {
    return {
      kind: "Rect",
      x: mix(a.x, b.x, t),
      y: mix(a.y, b.y, t),
      w: mix(a.w, b.w, t),
      h: mix(a.h, b.h, t),
      fill: mixColor(a.fill, b.fill, t),
      stroke: mixColor(a.stroke, b.stroke, t),
      width: mix(a.width, b.width, t),
      gradient: mixGradient(a.gradient ?? null, b.gradient ?? null, t)
    };
  }
  if (a.kind === "Ellipse" && b.kind === "Ellipse") {
    return {
      kind: "Ellipse",
      x: mix(a.x, b.x, t),
      y: mix(a.y, b.y, t),
      w: mix(a.w, b.w, t),
      h: mix(a.h, b.h, t),
      fill: mixColor(a.fill, b.fill, t),
      stroke: mixColor(a.stroke, b.stroke, t),
      width: mix(a.width, b.width, t),
      gradient: mixGradient(a.gradient ?? null, b.gradient ?? null, t)
    };
  }
  if (a.kind === "Polygon" && b.kind === "Polygon" && a.sides === b.sides) {
    return {
      kind: "Polygon",
      sides: a.sides,
      x: mix(a.x, b.x, t),
      y: mix(a.y, b.y, t),
      w: mix(a.w, b.w, t),
      h: mix(a.h, b.h, t),
      fill: mixColor(a.fill, b.fill, t),
      stroke: mixColor(a.stroke, b.stroke, t),
      width: mix(a.width, b.width, t),
      gradient: mixGradient(a.gradient ?? null, b.gradient ?? null, t)
    };
  }
  if (
    a.kind === "Stroke" &&
    b.kind === "Stroke" &&
    a.points.length === b.points.length &&
    a.points.length > 1
  ) {
    return {
      kind: "Stroke",
      points: a.points.map((point, index) => mixPoint(point, b.points[index], t)),
      color: mixColor(a.color, b.color, t),
      width: mix(a.width, b.width, t)
    };
  }
  if (
    a.kind === "Path" &&
    b.kind === "Path" &&
    a.closed === b.closed &&
    a.nodes.length === b.nodes.length &&
    a.nodes.length > 1
  ) {
    return {
      kind: "Path",
      nodes: a.nodes.map((node, index): PathNode => {
        const other = b.nodes[index];
        return {
          point: mixPoint(node.point, other.point, t),
          handle_in: mixHandle(node.handle_in, other.handle_in, node.point, other.point, t),
          handle_out: mixHandle(
            node.handle_out,
            other.handle_out,
            node.point,
            other.point,
            t
          )
        };
      }),
      closed: a.closed,
      strokeStyle: mixStrokeStyle(a.strokeStyle, b.strokeStyle, t),
      fill: mixColor(a.fill, b.fill, t),
      stroke: mixColor(a.stroke, b.stroke, t),
      width: mix(a.width, b.width, t),
      gradient: mixGradient(a.gradient ?? null, b.gradient ?? null, t)
    };
  }
  if (a.kind === "Text" && b.kind === "Text") {
    return {
      kind: "Text",
      x: mix(a.x, b.x, t),
      y: mix(a.y, b.y, t),
      text: a.text,
      size: mix(a.size, b.size, t),
      family: a.family,
      color: mixColor(a.color, b.color, t),
      spacing: mix(a.spacing ?? 0, b.spacing ?? 0, t),
      leading: mix(a.leading ?? TEXT_LEADING, b.leading ?? TEXT_LEADING, t),
      align: a.align ?? "left",
      matrix:
        a.matrix && b.matrix
          ? mixAffine(a.matrix, b.matrix, t)
          : a.matrix ?? b.matrix ?? null
    };
  }
  if (a.kind === "Bitmap" && b.kind === "Bitmap") {
    return {
      kind: "Bitmap",
      x: mix(a.x, b.x, t),
      y: mix(a.y, b.y, t),
      w: mix(a.w, b.w, t),
      h: mix(a.h, b.h, t),
      source: a.source,
      matrix:
        a.matrix && b.matrix
          ? mixAffine(a.matrix, b.matrix, t)
          : a.matrix ?? b.matrix ?? null
    };
  }
  return structuredClone(a);
}

function heldFrame(layer: Layer, frame: number): number {
  const index = heldIndex(layer, frame);
  return index < 0 ? frame : layer.keys[index].frame;
}

function localFrame(length: number, looping: LoopMode, first: number, elapsed: number): number {
  if (looping === "singleFrame") {
    return first;
  }
  if (looping === "playOnce") {
    return Math.min(first + elapsed, Math.max(0, length - 1));
  }
  if (first >= length) {
    return first;
  }
  return (first + elapsed) % length;
}

function ellipseNodes(x: number, y: number, w: number, h: number): PathNode[] {
  const step = (Math.PI * 2) / 16;
  const k = (4 / 3) * Math.tan(step / 4);
  const nodes: PathNode[] = [];
  for (let index = 0; index < 16; index += 1) {
    const angle = index * step;
    const point = {
      x: x + w / 2 + (w / 2) * Math.cos(angle),
      y: y + h / 2 + (h / 2) * Math.sin(angle)
    };
    const dx = (-w / 2) * Math.sin(angle) * k;
    const dy = (h / 2) * Math.cos(angle) * k;
    nodes.push({
      point,
      handle_in: { x: point.x - dx, y: point.y - dy },
      handle_out: { x: point.x + dx, y: point.y + dy }
    });
  }
  return nodes;
}

export function curvedEllipse(shape: Shape, rotation: number): Shape {
  if (shape.kind === "Group") {
    return {
      kind: "Group",
      blend: shape.blend,
      color: shape.color,
      clip: shape.clip?.map((child) => curvedEllipse(child, rotation)),
      filters: shape.filters,
      children: shape.children.map((child) => curvedEllipse(child, rotation))
    };
  }
  if (shape.kind === "Ellipse" && rotation % 90 !== 0) {
    return {
      kind: "Path",
      nodes: ellipseNodes(shape.x, shape.y, shape.w, shape.h),
      closed: true,
      fill: shape.fill,
      stroke: shape.stroke,
      width: shape.width,
      gradient: rotatedGradient(shape.gradient, rotation)
    };
  }
  return structuredClone(shape);
}

function mappedPaint(shape: Shape): Gradient | null {
  const gradient = shapeGradient(shape);
  return gradient ? { ...gradient, space: gradientPlacement(gradientBox(shape), gradient) } : null;
}

function bakeShape(shape: Shape, matrix: Affine): Shape | null {
  if (shape.kind === "Path" && shape.width <= 0 && shape.stroke !== "none") return bakeShape({ ...shape, stroke: "none" }, matrix);
  if (shape.kind === "Group") return { ...shape, children: shape.children.map(child => bakeShape(child, matrix)!), clip: shape.clip?.map(child => bakeShape(child, matrix)!) };
  const outlined = (shape.kind === "Rect" || shape.kind === "Ellipse" || shape.kind === "Polygon") && shape.stroke !== "none" && shape.width > 0;
  const canonical = outlined || ["Figure", "Stroke"].includes(shape.kind) || shape.kind === "Path" && !shape.strokeStyle;
  if (matrix.a === 1 && matrix.b === 0 && matrix.c === 0 && matrix.d === 1 && !canonical) return transformShape(shape, matrix, 1, 1, 0);
  if (shape.kind === "Figure") {
    const children: Shape[] = [];
    const places = figurePlaces(shape.figure);
    shape.figure.bones.forEach((bone, index) => {
      const p = places[index], cos = Math.cos(p.angle), sin = Math.sin(p.angle);
      const place = composeAffine(matrix, { a: cos, b: sin, c: -sin, d: cos, e: p.base.x, f: p.base.y });
      if (bone.width > 0) children.push(bakeShape({ kind: "Stroke", points: [{ x: 0, y: 0 }, { x: bone.length, y: 0 }], color: bone.color, width: Math.max(1, bone.width) }, place)!);
      children.push(...bone.art.map(child => bakeShape(child, place)!));
    });
    return { kind: "Group", children };
  }
  if (shape.kind === "Text" || shape.kind === "Bitmap" || shape.kind === "Instance") return { ...shape, matrix: composeAffine(matrix, shape.matrix || { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) };
  if (!outlined && matrix.b === 0 && matrix.c === 0 && matrix.a > 0 && matrix.d > 0 && (shape.kind === "Rect" || shape.kind === "Ellipse" || shape.kind === "Polygon")) return transformShape({ ...shape, gradient: mappedPaint(shape) }, matrix, matrix.a, matrix.d, 0);
  const style: StrokeStyle = { cap: "round", join: "round", miterLimit: 3, scaleMode: "normal", matrix: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, widths: [] };
  let ready: Shape = shape;
  const paint = mappedPaint(shape);
  if (shape.kind === "Stroke") {
    ready = { kind: "Path", nodes: shape.points.map(point => ({ point, handle_in: null, handle_out: null })), closed: false, fill: "none", stroke: shape.color, width: shape.width, strokeStyle: style };
  } else if (shape.kind === "Path") {
    ready = { ...shape, gradient: paint, strokeStyle: shape.strokeStyle || (shape.stroke !== "none" && shape.width > 0 ? style : undefined) };
  } else {
    let points: PathNode[];
    if (shape.kind === "Ellipse") points = ellipseNodes(shape.x, shape.y, shape.w, shape.h);
    else {
      if (shape.kind === "Rect") { style.cap = "butt"; style.join = "miter"; }
      const vertices = shape.kind === "Polygon" ? polygonVertices(shape.x, shape.y, shape.w, shape.h, shape.sides)
        : [{ x: shape.x, y: shape.y }, { x: shape.x + shape.w, y: shape.y }, { x: shape.x + shape.w, y: shape.y + shape.h }, { x: shape.x, y: shape.y + shape.h }];
      points = vertices.map(point => ({ point, handle_in: null, handle_out: null }));
    }
    ready = { kind: "Path", nodes: points, closed: true, fill: shape.fill, stroke: shape.width > 0 ? shape.stroke : "none", width: shape.width, gradient: paint, strokeStyle: style };
  }
  return transformShape(ready, matrix, 1, 1, 0);
}

function layerMatrix(place: Transform): Affine {
  return affineFrom({ x: 0, y: 0 }, place.x, place.y, place.scale, place.scale, place.rotation);
}

function colorAlpha(value: string): [string, number] {
  const digits = value.trim().replace(/^#/, "").toLowerCase();
  if (/[^0-9a-f]/.test(digits)) {
    return ["#000000", 1];
  }
  if (digits.length === 3 || digits.length === 4) {
    const nibble = (index: number) =>
      (parseInt(digits.charAt(index), 16) * 17).toString(16).padStart(2, "0");
    const alpha = digits.length === 4 ? parseInt(nibble(3), 16) / 255 : 1;
    return [`#${nibble(0)}${nibble(1)}${nibble(2)}`, alpha];
  }
  if (digits.length === 6 || digits.length === 8) {
    const alpha = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1;
    return [`#${digits.slice(0, 6)}`, alpha];
  }
  return ["#000000", 1];
}

function shadeColor(value: string, opacity: number): string {
  if (opacity >= 0.999 || !value.startsWith("#")) {
    return value;
  }
  const [hex, alpha] = colorAlpha(value);
  const byte = Math.round(alpha * Math.min(1, Math.max(0, opacity)) * 255);
  return `${hex}${byte.toString(16).padStart(2, "0")}`;
}

function tintShape(shape: Shape, opacity: number): Shape {
  const out = structuredClone(shape);
  if (opacity >= 0.999) {
    return out;
  }
  switch (out.kind) {
    case "Stroke":
    case "Text":
      out.color = shadeColor(out.color, opacity);
      break;
    case "Rect":
    case "Ellipse":
    case "Polygon":
    case "Path":
      out.fill = shadeColor(out.fill, opacity);
      out.stroke = shadeColor(out.stroke, opacity);
      for (const stop of out.gradient?.stops ?? []) {
        stop.color = shadeColor(stop.color, opacity);
      }
      break;
    case "Group":
      out.children = out.children.map((child) => tintShape(child, opacity));
      break;
    case "Figure":
      for (const bone of out.figure.bones) {
        bone.color = shadeColor(bone.color, opacity);
        bone.art = bone.art.map((item) => tintShape(item, opacity));
      }
      break;
  }
  return out;
}

function expandShapes(
  shapes: Shape[],
  elapsed: number,
  symbols: SymbolDef[],
  book: Map<string, Shape[]>
): Shape[] {
  return shapes.flatMap((shape) => expandShape(shape, elapsed, symbols, book));
}

function expandShape(
  shape: Shape,
  elapsed: number,
  symbols: SymbolDef[],
  book: Map<string, Shape[]>
): Shape[] {
  if (shape.kind === "Group") {
    return [{ ...shape, clip: shape.clip?.length ? expandShapes(shape.clip, elapsed, symbols, book) : shape.clip, children: expandShapes(shape.children, elapsed, symbols, book) }];
  }
  if (shape.kind === "Figure") {
    return [{ ...shape, figure: { ...shape.figure, bones: shape.figure.bones.map((bone) => ({ ...bone, art: expandShapes(bone.art, elapsed, symbols, book) })) } }];
  }
  if (shape.kind !== "Instance") {
    return [structuredClone(shape)];
  }
  if (!shape.visible) {
    return [{ kind: "Group", children: [] }];
  }
  const index = symbols.findIndex((item) => item.id === shape.symbol);
  if (index < 0) {
    return [structuredClone(shape)];
  }
  const local = localFrame(
    sceneLength(symbols[index]),
    shape.looping,
    shape.firstFrame,
    elapsed
  );
  const matrix = shape.matrix ?? { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const children = symbolShapes(index, local, symbols, book);
  return [
    {
      kind: "Group",
      blend: shape.blend ?? (children.some(blendsWithSiblings) ? "layer" : undefined),
      color: shape.color,
      filters: shape.filters,
      children: children.map(
        (item) => bakeShape(item, matrix) ?? item
      )
    }
  ];
}

function blendsWithSiblings(shape: Shape): boolean {
  if (shape.kind === "Group") {
    if (shape.blend) return shape.blend !== "layer";
    return !shape.clip && !shape.color && !shape.filters?.length && shape.children.some(blendsWithSiblings);
  }
  return shape.kind === "Figure" && shape.figure.bones.some((bone) => bone.art.some(blendsWithSiblings));
}

function symbolShapes(
  index: number,
  frame: number,
  symbols: SymbolDef[],
  book: Map<string, Shape[]>
): Shape[] {
  const symbol = symbols[index];
  if (!symbol) {
    return [];
  }
  const key = `${symbol.id}:${frame}`;
  const memo = book.get(key);
  if (memo) {
    return [...memo];
  }
  book.set(key, []);
  const out = symbolLayers(symbol.layers, frame, 1, symbols, book);
  book.set(key, out);
  return [...out];
}

function maskProvider(layers: Layer[], position: number): Layer | undefined {
  if (position === 0 || layers[position].guide) return undefined;
  const previous = layers.slice(0, position).reverse().find(layer => !layer.guide);
  const provider = layers.slice(0, position).reverse().find(layer => !layer.masked && !layer.guide);
  return provider && !provider.folder && (provider.maskProvider || !previous?.masked) ? provider : undefined;
}

function parentOf(layer: Layer, frame: number, roots: Layer[]): Affine | null {
  return layer.keys[heldIndex(layer, frame)]?.parentLayer ? parentMatrixForLayer(roots, layer.id, frame) : null;
}

function layerMask(layers: Layer[], position: number, frame: number, symbols: SymbolDef[], book: Map<string, Shape[]>, roots: Layer[]): EvalMask | null {
  if (!layers[position].masked) return null;
  const provider = maskProvider(layers, position);
  return maskFrom(provider, frame, symbols, book, roots) || (provider?.maskProvider ? {
    transform: { x: 0, y: 0, rotation: 0, scale: 1, opacity: 1 }, shapes: []
  } : null);
}

function symbolLayers(
  layers: Layer[],
  frame: number,
  opacity: number,
  symbols: SymbolDef[],
  book: Map<string, Shape[]>,
  roots: Layer[] = layers
): Shape[] {
  const out: Shape[] = [];
  for (let position = layers.length - 1; position >= 0; position -= 1) {
    const layer = layers[position];
    if (layer.maskProvider || layer.guide) continue;
    if (layer.folder) {
      if (layer.visible) {
        out.push(...symbolLayers(layer.children, frame, opacity * layer.opacity, symbols, book, roots));
      }
      continue;
    }
    const item = evaluateLayer(layer, frame);
    if (!item) {
      continue;
    }
    const ink = Math.min(1, Math.max(0, opacity * item.opacity));
    const elapsed = Math.max(0, frame - heldFrame(layer, frame));
    const local = layerMatrix(item.transform), parent = parentOf(layer, frame, roots);
    const place = parent ? composeAffine(parent, local) : local;
    const children = expandShapes(item.shapes, elapsed, symbols, book).map((shape) => tintShape(bakeShape(shape, place) ?? shape, ink));
    const mask = layerMask(layers, position, frame, symbols, book, roots);
    if (mask) {
      const local = layerMatrix(mask.transform);
      const matrix = mask.parentMatrix ? composeAffine(mask.parentMatrix, local) : local;
      out.push({ kind: "Group", children, clip: mask.shapes.map((shape) => bakeShape(shape, matrix) ?? shape) });
    } else {
      out.push(...children);
    }
  }
  return out;
}

function evaluateLayer(layer: Layer, frame: number): EvalLayer | null {
  if (!layer.visible || layer.guide || frame >= layer.length) {
    return null;
  }
  const index = heldIndex(layer, frame);
  if (index < 0) {
    return null;
  }
  const key = layer.keys[index];
  let transform = { ...key.transform };
  let shapes = structuredClone(key.shapes);
  if (key.tween) {
    const next = layer.keys[index + 1];
    if (next) {
      const span = next.frame - key.frame;
      if (span > 0) {
        const t = easeProgress(Math.min(1, Math.max(0, (frame - key.frame) / span)), key.easing);
        transform = lerp(transform, next.transform, t);
        const morph = frame > key.frame ? key.morph : null;
        shapes = (morph ? morph.start : key.shapes).map((shape, position) => {
          const other = (morph ? morph.end : next.shapes)[position];
          return other ? mixShape(shape, other, t) : structuredClone(shape);
        });
      }
    }
  }
  return {
    id: layer.id,
    folder: false,
    opacity: Math.min(1, Math.max(0, layer.opacity * transform.opacity)),
    blend: layer.blend,
    effects: layer.effects,
    mask: null,
    transform,
    shapes,
    children: []
  };
}

function evaluateFolder(
  folder: Layer,
  frame: number,
  symbols: SymbolDef[],
  book: Map<string, Shape[]>,
  roots: Layer[],
  includeGuides = false,
  scene?: Scene
): EvalLayer | null {
  if (!folder.visible) {
    return null;
  }
  const children = evaluateLayers(folder.children, frame, symbols, book, roots, includeGuides, scene);
  if (children.length === 0) {
    return null;
  }
  return {
    id: folder.id,
    folder: true,
    opacity: Math.min(1, Math.max(0, folder.opacity)),
    blend: folder.blend,
    effects: folder.effects,
    mask: null,
    transform: identity(),
    shapes: [],
    children
  };
}

function evaluateLayers(
  layers: Layer[],
  frame: number,
  symbols: SymbolDef[] = [],
  book: Map<string, Shape[]> = new Map(),
  roots: Layer[] = layers,
  includeGuides = false,
  scene?: Scene
): EvalLayer[] {
  const evaluated: EvalLayer[] = [];
  layers.forEach((item, position) => {
    if (item.maskProvider || item.guide && !includeGuides) return;
    const evaluatedLayer = item.folder
      ? evaluateFolder(item, frame, symbols, book, roots, includeGuides, scene)
      : evaluateLayer(includeGuides && item.guide ? { ...item, guide: false } : item, frame);
    if (!evaluatedLayer) {
      return;
    }
    if (item.guide) evaluatedLayer.guide = true;
    if (!item.folder) {
      const elapsed = Math.max(0, frame - heldFrame(item, frame));
      evaluatedLayer.shapes = expandShapes(evaluatedLayer.shapes, elapsed, symbols, book);
    }
    if (!item.folder) {
      const parent = parentOf(item, frame, roots);
      const display = scene ? stageMatrixForLayer(scene, item.id, frame, parent) : parent;
      if (display) evaluatedLayer.parentMatrix = display;
    }
    evaluatedLayer.mask = layerMask(layers, position, frame, symbols, book, roots);
    const provider = evaluatedLayer.mask && maskProvider(layers, position);
    if (provider && scene && evaluatedLayer.mask) {
      evaluatedLayer.mask.parentMatrix = stageMatrixForLayer(scene, provider.id, frame, evaluatedLayer.mask.parentMatrix ?? null);
    }
    evaluated.push(evaluatedLayer);
  });
  return evaluated;
}

export interface State {
  doc: Document;
  undo: Document[];
  redo: Document[];
  updated_at: number;
}

export const store = new Map<string, State>();
const stepNames = new WeakMap<Document, string>();
const resourceVersions = new WeakMap<Document, string>();
const soundsVersions = new WeakMap<Document, string>();

function resourceVersion(doc: Document): string {
  let version = resourceVersions.get(doc);
  if (!version) { version = id("resources"); resourceVersions.set(doc, version); }
  return version;
}

function soundsVersion(doc: Document): string {
  let version = soundsVersions.get(doc);
  if (!version) { version = id("sounds"); soundsVersions.set(doc, version); }
  return version;
}

function copyResourceVersion(before: Document, after: Document): void {
  const sameSounds = JSON.stringify(before.sounds) === JSON.stringify(after.sounds);
  const same = JSON.stringify(before.symbols) === JSON.stringify(after.symbols) && sameSounds;
  resourceVersions.set(after, same ? resourceVersion(before) : id("resources"));
  soundsVersions.set(after, sameSounds ? soundsVersion(before) : id("sounds"));
}

function state(docId: string): State {
  const found = store.get(docId);
  if (!found) {
    throw new Error("unknown document");
  }
  return found;
}

function scene(doc: Document, sceneId: string): Scene {
  const found = resolveTimeline(doc, sceneId);
  if (!found) {
    throw new Error("unknown scene");
  }
  return found;
}

function anyLayer(doc: Document, sceneId: string, layerId: string): Layer {
  const found = findLayer(scene(doc, sceneId).layers, layerId);
  if (!found) {
    throw new Error("unknown layer");
  }
  return found;
}

function layer(doc: Document, sceneId: string, layerId: string): Layer {
  const layers = scene(doc, sceneId).layers;
  const found = findLayer(layers, layerId);
  if (!found) {
    throw new Error("unknown layer");
  }
  if (found.folder) {
    throw new Error("folders cannot hold frames or shapes");
  }
  if (ancestorLocked(layers, layerId)) {
    throw new Error("layer is locked");
  }
  return found;
}

function edit(docId: string, change: (doc: Document) => void, name?: string): Document {
  const current = state(docId);
  const before = structuredClone(current.doc);
  const next = structuredClone(current.doc);
  change(next);
  validateSymbolEdit(before, next);
  if (JSON.stringify(next) === JSON.stringify(before)) {
    return current.doc;
  }
  current.undo.push(before);
  if (current.undo.length > 100) {
    current.undo.shift();
  }
  current.redo = [];
  copyResourceVersion(current.doc, next);
  current.doc = next;
  current.updated_at = Date.now();
  if (name) {
    stepNames.set(next, name);
  }
  return next;
}

function summary(): Array<Record<string, unknown>> {
  return [...store.values()]
    .map((item) => ({
      id: item.doc.id,
      name: item.doc.name,
      width: item.doc.width,
      height: item.doc.height,
      fps: item.doc.fps,
      updated_at: item.updated_at
    }))
    .sort((a, b) => (b.updated_at as number) - (a.updated_at as number));
}

export const tokens = new Map<string, string>([
  ["refresh", "mock-refresh"],
  ["access", "mock-access"],
  ["offline", "mock-offline"]
]);

const windowState = {
  maximized: false,
  visible: {} as Record<string, boolean>
};

export interface MockContext {
  store: Map<string, State>;
  state: typeof state;
  scene: typeof scene;
  layer: typeof layer;
  anyLayer: typeof anyLayer;
  findLayer: typeof findLayer;
  leafCount: typeof leafCount;
  newFolder: typeof newFolder;
  insertLayerTree: typeof insertLayerTree;
  removeLayerTree: typeof removeLayerTree;
  duplicateLayerTree: typeof duplicateLayerTree;
  reseedLayer: typeof reseedLayer;
  reseedLayers: typeof reseedLayers;
  setLayerMask: typeof setLayerMask;
  edit: typeof edit;
  stepNames: typeof stepNames;
  id: typeof id;
  newLayer: typeof newLayer;
  newScene: typeof newScene;
  keyIndex: typeof keyIndex;
  heldIndex: typeof heldIndex;
  keyAt: typeof keyAt;
  writable: typeof writable;
  evaluateLayer: typeof evaluateLayer;
  evaluateLayers: typeof evaluateLayers;
  validateSceneMasks: typeof validateSceneMasks;
  identity: typeof identity;
}

export type MockHandlers = Record<
  string,
  (args: Record<string, unknown>) => unknown
>;

export type MockExtension = (context: MockContext) => MockHandlers;

const context: MockContext = {
  store,
  state,
  scene,
  layer,
  anyLayer,
  findLayer,
  leafCount,
  newFolder,
  insertLayerTree,
  removeLayerTree,
  duplicateLayerTree,
  reseedLayer,
  reseedLayers,
  setLayerMask,
  edit,
  stepNames,
  id,
  newLayer,
  newScene,
  keyIndex,
  heldIndex,
  keyAt,
  writable,
  evaluateLayer,
  evaluateLayers,
  validateSceneMasks,
  identity
};

const modules = import.meta.glob<{
  handlers: MockExtension;
  reset?: () => void;
}>("./backend/*.ts", { eager: true });

const extensions: MockHandlers = Object.assign(
  {},
  ...Object.values(modules).map((module) => module.handlers(context))
);

export function resetBackend(): void {
  store.clear();
  counter = 0;
  tokens.clear();
  tokens.set("refresh", "mock-refresh");
  tokens.set("access", "mock-access");
  tokens.set("offline", "mock-offline");
  windowState.maximized = false;
  windowState.visible = {};
  for (const module of Object.values(modules)) {
    module.reset?.();
  }
}

mockWindows("main");

mockIPC(
  (command, args) => {
    const a = (args ?? {}) as Record<string, never>;
    switch (command) {
      case "doc_new": {
        const width = a.width as number;
        const height = a.height as number;
        const fps = a.fps as number;
        if (!width || !height || width > 8192 || height > 8192) {
          throw new Error("resolution must be between 1 and 8192");
        }
        if (!fps || fps > 120) {
          throw new Error("frame rate must be between 1 and 120");
        }
        const doc: Document = {
          id: id("d"),
          name: cleanName(a.name as string) ?? "Untitled",
          width,
          height,
          fps,
          background: a.background as string,
          scenes: [newScene("Scene 1")]
        };
        store.set(doc.id, {
          doc,
          undo: [],
          redo: [],
          updated_at: Date.now()
        });
        return structuredClone(doc);
      }
      case "doc_list":
        return summary();
      case "doc_recovery_report":
        return [];
      case "doc_get_update":
      case "doc_get": {
        const current = state(a.id as string);
        current.updated_at = Date.now();
        const document = structuredClone(current.doc);
        return command === "doc_get" ? document : { document, resourceVersion: resourceVersion(current.doc), resourcesOmitted: false,
          soundsVersion: soundsVersion(current.doc), soundsOmitted: false };
      }
      case "doc_close":
        store.delete(a.id as string);
        return null;
      case "doc_delete":
        store.delete(a.id as string);
        return null;
      case "doc_rename":
        return edit(a.id as string, (doc) => {
          const name = cleanName(a.name as string);
          if (!name) {
            throw new Error("name is empty");
          }
          doc.name = name;
        });
      case "doc_add_scene":
        return edit(a.id as string, (doc) => {
          doc.scenes.push(
            newScene(
              cleanName(a.name as string) ?? `Scene ${doc.scenes.length + 1}`
            )
          );
        });
      case "doc_rename_scene":
        return edit(a.id as string, (doc) => {
          const name = cleanName(a.name as string);
          if (!name) {
            throw new Error("name is empty");
          }
          scene(doc, a.sceneId as string).name = name;
        });
      case "doc_remove_scene":
        return edit(a.id as string, (doc) => {
          if (doc.scenes.length < 2) {
            throw new Error("a document needs at least one scene");
          }
          const target = scene(doc, a.sceneId as string);
          doc.scenes.splice(doc.scenes.indexOf(target), 1);
        });
      case "doc_duplicate_scene":
        return edit(a.id as string, (doc) => {
          const index = doc.scenes.indexOf(scene(doc, a.sceneId as string));
          const copy = structuredClone(doc.scenes[index]);
          copy.id = id("s");
          copy.name = `${copy.name} copy`;
          reseedLayers(copy.layers);
          doc.scenes.splice(index + 1, 0, copy);
        });
      case "doc_move_scene":
        return edit(a.id as string, (doc) => {
          const target = scene(doc, a.sceneId as string);
          doc.scenes.splice(doc.scenes.indexOf(target), 1);
          doc.scenes.splice(
            Math.min(a.index as number, doc.scenes.length),
            0,
            target
          );
        });
      case "doc_add_layer":
        return edit(a.id as string, (doc) => {
          const target = scene(doc, a.sceneId as string);
          insertLayerTree(
            target.layers,
            a.parentId as string | null,
            0,
            newLayer(
              cleanName(a.name as string) ?? `Layer ${leafCount(target.layers) + 1}`
            )
          );
          validateSceneMasks(target);
        });
      case "doc_add_folder":
        return edit(a.id as string, (doc) => {
          const target = scene(doc, a.sceneId as string);
          insertLayerTree(
            target.layers,
            a.parentId as string | null,
            0,
            newFolder(
              cleanName(a.name as string) ?? `Folder ${leafCount(target.layers) + 1}`
            )
          );
          validateSceneMasks(target);
        });
      case "doc_remove_folder":
        return edit(a.id as string, (doc) => {
          const target = scene(doc, a.sceneId as string);
          openFolderTree(target.layers, a.folderId as string);
          validateSceneMasks(target);
        });
      case "doc_set_layer_guide":
        return edit(a.id as string, (doc) => {
          const target = scene(doc, a.sceneId as string);
          const item = anyLayer(doc, a.sceneId as string, a.layerId as string);
          if (item.folder) throw new Error("folders cannot be guide layers");
          const guide = Boolean(a.guide);
          const previous = new Map<string, string>();
          const capture = (layers: Layer[]) => layers.forEach((layer, index) => {
            const provider = layer.masked && maskProvider(layers, index);
            if (provider) previous.set(layer.id, provider.id);
            capture(layer.children);
          });
          capture(target.layers);
          item.guide = guide;
          if (guide) { item.masked = false; item.maskProvider = false; }
          const release = (layers: Layer[]) => {
            const affected = layers.map((layer, index) => layer.masked && previous.get(layer.id) !== maskProvider(layers, index)?.id);
            layers.forEach((layer, index) => { if (affected[index]) layer.masked = false; release(layer.children); });
          };
          release(target.layers);
          validateSceneMasks(target);
        }, "layer_guide");
      case "doc_set_layer":
        return edit(a.id as string, (doc) => {
          const target = scene(doc, a.sceneId as string);
          const item = anyLayer(doc, a.sceneId as string, a.layerId as string);
          if (a.masked !== null && a.masked !== undefined) {
            setLayerMask(target.layers, a.layerId as string, a.masked as boolean);
          }
          if (a.name !== null && a.name !== undefined) {
            const name = cleanName(a.name as string);
            if (!name) {
              throw new Error("name is empty");
            }
            item.name = name;
          }
          if (a.visible !== null && a.visible !== undefined) {
            item.visible = a.visible as boolean;
          }
          if (a.locked !== null && a.locked !== undefined) {
            item.locked = a.locked as boolean;
          }
          if (a.opacity !== null && a.opacity !== undefined) {
            item.opacity = Math.min(
              1,
              Math.max(0, a.opacity as number)
            );
          }
          if (a.blend !== null && a.blend !== undefined) {
            const value = a.blend as Blend;
            if (!blends.includes(value)) {
              throw new Error(`unknown blend mode ${value}`);
            }
            item.blend = value;
          }
          if (a.effects !== null && a.effects !== undefined) {
            item.effects = sanitizeEffects(a.effects as Effect[]);
          }
          validateSceneMasks(target);
        });
      case "doc_remove_layer":
        return edit(a.id as string, (doc) => {
          const target = scene(doc, a.sceneId as string);
          if (leafCount(target.layers) < 2) {
            throw new Error("a scene needs at least one layer");
          }
          const item = anyLayer(doc, a.sceneId as string, a.layerId as string);
          if (leafCount(target.layers) - subtreeLeafCount(item) < 1) {
            throw new Error("a scene needs at least one layer");
          }
          removeLayerTree(target.layers, a.layerId as string);
          validateSceneMasks(target);
        });
      case "doc_move_layer":
        return edit(a.id as string, (doc) => {
          const target = scene(doc, a.sceneId as string);
          const item = anyLayer(doc, a.sceneId as string, a.layerId as string);
          const height = subtreeHeight(item);
          const parentId = a.parentId as string | null;
          if (parentId !== null && parentId !== undefined) {
            const depth = layerDepth(target.layers, parentId, 1);
            if (depth === null) {
              throw new Error("unknown folder");
            }
            const folder = findLayer(target.layers, parentId);
            if (!folder || !folder.folder) {
              throw new Error("target is not a folder");
            }
            if (parentId === item.id || containsLayer(item.children, parentId)) {
              throw new Error("a folder cannot contain itself");
            }
            if (depth + height > maxFolderDepth) {
              throw new Error("folders cannot nest deeper than 16 levels");
            }
          }
          insertLayerTree(
            target.layers,
            parentId,
            a.index as number,
            removeLayerTree(target.layers, a.layerId as string)
          );
          validateSceneMasks(target);
        });
      case "doc_insert_frame":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const at = Math.min(a.frame as number, target.length);
          target.keys.forEach((key) => {
            if (key.frame > at) {
              key.frame += 1;
            }
          });
          target.length += 1;
        });
      case "doc_keyframe":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const index = keyAt(target, a.frame as number);
          if (a.blank) {
            target.keys[index] = emptyKey(a.frame as number);
          }
        });
      case "doc_remove_frame":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const frame = a.frame as number;
          const index = keyIndex(target, frame);
          if (index >= 0) {
            target.keys.splice(index, 1);
          }
          target.keys.forEach((key) => {
            if (key.frame > frame) {
              key.frame -= 1;
            }
          });
          target.length = Math.max(1, target.length - 1);
          if (target.keys.length === 0) {
            target.keys.push(emptyKey(0));
          }
        });
      case "doc_set_tween":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const key = target.keys[keyAt(target, a.frame as number)];
          key.tween = a.tween as boolean;
          if (a.easing !== null && a.easing !== undefined) {
            key.easing = clampEasing(a.easing as Easing);
          }
        });
      case "doc_set_label":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          target.keys[keyAt(target, a.frame as number)].label =
            a.label === null || a.label === undefined
              ? null
              : cleanName(a.label as string);
        });
      case "doc_draw_update":
      case "doc_draw": {
        validateShape(a.shape as Shape);
        const before = state(a.id as string).doc;
        const baseVersion = resourceVersion(before);
        const document = edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          target.keys[keyAt(target, a.frame as number)].shapes.push(
            structuredClone(a.shape)
          );
        });
        if (command === "doc_draw") return document;
        const version = resourceVersion(document);
        const resourcesOmitted = a.resourceVersion === version;
        const audioVersion = soundsVersion(document);
        const soundsOmitted = resourcesOmitted || a.soundsVersion === audioVersion;
        const oldSymbols = before.symbols ?? [];
        const newSymbols = document.symbols ?? [];
        const symbolUpdate = a.symbolUpdates && !resourcesOmitted && a.resourceVersion === baseVersion
          && oldSymbols.length === newSymbols.length && oldSymbols.every((symbol, index) => symbol.id === newSymbols[index].id)
          ? { baseVersion, symbols: newSymbols.filter((symbol, index) => JSON.stringify(symbol) !== JSON.stringify(oldSymbols[index])) }
          : undefined;
        return { document: { ...document, symbols: resourcesOmitted || symbolUpdate ? [] : document.symbols, sounds: soundsOmitted ? [] : document.sounds },
          resourceVersion: version, resourcesOmitted, soundsVersion: audioVersion, soundsOmitted, symbolUpdate };
      }
      case "doc_set_keyframes": {
        const run = a.run as Shape[][];
        for (const shapes of run) {
          for (const shape of shapes) {
            validateShape(shape);
          }
        }
        return edit(
          a.id as string,
          (doc) => {
            const target = layer(doc, a.sceneId as string, a.layerId as string);
            writable(target);
            const start = a.frame as number;
            run.forEach((shapes, offset) => {
              target.keys[keyAt(target, start + offset)].shapes =
                structuredClone(shapes);
            });
          },
          "place_image_sequence"
        );
      }
      case "doc_set_frames": {
        const run = a.run as FrameRun[];
        for (const step of run) {
          if (step.span < 1) {
            throw new Error("a frame must last at least one frame");
          }
          for (const shape of step.shapes) {
            validateShape(shape);
          }
        }
        return edit(
          a.id as string,
          (doc) => {
            const target = layer(doc, a.sceneId as string, a.layerId as string);
            writable(target);
            let at = a.frame as number;
            for (const step of run) {
              target.keys[keyAt(target, at)].shapes = structuredClone(step.shapes);
              target.length = Math.max(target.length, at + step.span);
              at += step.span;
            }
          },
          "place_animation"
        );
      }
      case "doc_erase": {
        const path = a.path as Point[];
        const radius = a.radius as number;
        if (path.length === 0) {
          throw new Error("eraser path is empty");
        }
        if (path.length > 5000) {
          throw new Error("eraser path is too long");
        }
        if (radius < 0.5) {
          throw new Error("eraser size is too small");
        }
        const samples = densify(path, radius / 2);
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const key = target.keys[keyAt(target, a.frame as number)];
          const kept: Shape[] = [];
          for (const shape of key.shapes) {
            if (shape.kind === "Group") {
              kept.push(shape);
            } else if (shape.kind === "Stroke") {
              const reach = radius + shape.width / 2;
              let run: Point[] = [];
              for (const point of shape.points) {
                if (samples.some((sample) => within(point, sample, reach))) {
                  if (run.length > 1) {
                    kept.push({ ...shape, points: run });
                  }
                  run = [];
                } else {
                  run.push(point);
                }
              }
              if (run.length > 1) {
                kept.push({ ...shape, points: run });
              }
            } else if (!samples.some((sample) => shapeHit(shape, sample, radius))) {
              kept.push(shape);
            }
          }
          key.shapes = kept;
        });
      }
      case "doc_paint_shape":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const key = target.keys[keyAt(target, a.frame as number)];
          const index = a.index as number;
          if (index >= key.shapes.length) {
            throw new Error("unknown shape");
          }
          const shape = key.shapes[index];
          key.shapes[index] =
            shape.kind === "Stroke" || shape.kind === "Text"
              ? { ...shape, color: a.color as string }
              : paintFill(shape, a.color as string);
        });
      case "doc_replace_shape": {
        const shape = a.shape as Shape;
        validateShape(shape);
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const key = target.keys[keyAt(target, a.frame as number)];
          const index = a.index as number;
          if (index >= key.shapes.length) {
            throw new Error("unknown shape");
          }
          key.shapes[index] = structuredClone(shape);
        });
      }
      case "doc_delete_shape":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const key = target.keys[keyAt(target, a.frame as number)];
          const index = a.index as number;
          if (index >= key.shapes.length) {
            throw new Error("unknown shape");
          }
          key.shapes.splice(index, 1);
        });
      case "doc_add_figure": {
        const figure: Shape = {
          kind: "Figure",
          figure: humanoidFigure(a.x as number, a.y as number, a.height as number)
        };
        validateShape(figure);
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          target.keys[keyAt(target, a.frame as number)].shapes.push(figure);
        });
      }
      case "doc_pose_figure":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const key = target.keys[keyAt(target, a.frame as number)];
          const shape = key.shapes[a.index as number];
          if (!shape) {
            throw new Error("unknown shape");
          }
          swingFigure(figureOf(shape), a.bone as number, a.target as Point);
          validateShape(shape);
        });
      case "doc_reach_figure":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const key = target.keys[keyAt(target, a.frame as number)];
          const shape = key.shapes[a.index as number];
          if (!shape) {
            throw new Error("unknown shape");
          }
          reachFigure(figureOf(shape), a.bone as number, a.target as Point);
          validateShape(shape);
        });
      case "doc_attach_art": {
        const wanted = a.shapes as number[];
        if (wanted.length === 0) {
          throw new Error("no shapes selected");
        }
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const key = target.keys[keyAt(target, a.frame as number)];
          const index = a.index as number;
          const taken = [...new Set(wanted)].sort((x, y) => x - y);
          for (const item of taken) {
            if (item === index || item >= key.shapes.length) {
              throw new Error("unknown shape");
            }
          }
          const holder = key.shapes[index];
          if (!holder) {
            throw new Error("unknown shape");
          }
          figureOf(holder);
          const moved: Shape[] = [];
          for (const item of [...taken].reverse()) {
            moved.push(key.shapes.splice(item, 1)[0]);
          }
          moved.reverse();
          const shift = taken.filter((item) => item < index).length;
          const shape = key.shapes[index - shift];
          placeArt(figureOf(shape), a.bone as number, moved);
          validateShape(shape);
        });
      }
      case "doc_detach_art":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const key = target.keys[keyAt(target, a.frame as number)];
          const index = a.index as number;
          const shape = key.shapes[index];
          if (!shape) {
            throw new Error("unknown shape");
          }
          const figure = figureOf(shape);
          const world = detachArt(figure, a.bone as number);
          if (world.length === 0) {
            throw new Error("that bone carries no artwork");
          }
          world.forEach((item) => validateShape(item));
          figure.bones[a.bone as number].art = [];
          key.shapes.push(...world);
        });
      case "doc_transform_shapes": {
        const indices = a.indices as number[];
        if (indices.length === 0) {
          throw new Error("no shapes selected");
        }
        const sx = a.sx as number;
        const sy = a.sy as number;
        const dx = a.dx as number;
        const dy = a.dy as number;
        const rotation = a.rotation as number;
        const pivot = a.pivot as Point;
        if (!Number.isFinite(sx) || sx <= 0 || !Number.isFinite(sy) || sy <= 0) {
          throw new Error("scale must be positive");
        }
        if (
          !Number.isFinite(dx) ||
          !Number.isFinite(dy) ||
          !Number.isFinite(rotation) ||
          !Number.isFinite(pivot.x) ||
          !Number.isFinite(pivot.y)
        ) {
          throw new Error("transform values must be finite");
        }
        const matrix = affineFrom(pivot, dx, dy, sx, sy, rotation);
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const frame = a.frame as number;
          const snapshot = evaluateLayer({ ...target, visible: true }, frame);
          if (!snapshot) throw new Error("frame is out of range");
          const source = snapshot.shapes;
          const fresh = keyIndex(target, frame) < 0;
          const updated: Array<[number, Shape]> = [];
          for (const shapeIndex of indices) {
            const shape = source[shapeIndex];
            if (!shape) {
              throw new Error("unknown shape");
            }
            const next = transformShape(preparedTransform(shape, rotation), matrix, sx, sy, rotation);
            validateShape(next);
            updated.push([shapeIndex, next]);
          }
          const key = target.keys[keyAt(target, frame)];
          if (fresh) { key.shapes = structuredClone(snapshot.shapes); key.transform = snapshot.transform; }
          for (const [shapeIndex, next] of updated) {
            key.shapes[shapeIndex] = next;
          }
        });
      }
      case "doc_align_shapes": {
        const mode = parseAlignMode(a.mode);
        const reference = parseAlignReference(a.reference);
        const indices = a.indices as number[];
        if (indices.length === 0) {
          throw new Error("no shapes selected");
        }
        const sorted = [...new Set(indices)].sort((x, y) => x - y);
        return edit(a.id as string, (doc) => {
          const editingSymbol = (a.sceneId as string).startsWith("symbol:");
          const stage: Bounds = { x: editingSymbol ? -doc.width / 2 : 0, y: editingSymbol ? -doc.height / 2 : 0, w: doc.width, h: doc.height };
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const frame = a.frame as number;
          const held = heldIndex(target, frame);
          const snapshot = evaluateLayer({ ...target, visible: true }, frame);
          if (!snapshot) throw new Error("frame is out of range");
          const source = snapshot.shapes;
          const fresh = keyIndex(target, frame) < 0;
          const elapsed = frame - (target.keys[held]?.frame ?? frame);
          for (const shapeIndex of sorted) {
            if (shapeIndex >= source.length) {
              throw new Error("unknown shape");
            }
          }
          const bounds = source.map((shape) => {
            const visible = shape.kind === "Instance" ? { ...shape, visible: true } : shape;
            const resolved = expandShape(visible, elapsed, doc.symbols ?? [], new Map())[0];
            return mapBounds(shapeBounds(resolved), snapshot.transform);
          });
          const offsets = alignOffsets(stage, bounds, sorted, mode, reference);
          if (offsets.length === 0) {
            return;
          }
          const pivot: Point = { x: 0, y: 0 };
          const updated: Array<[number, Shape]> = [];
          for (const [shapeIndex, worldX, worldY] of offsets) {
            const angle = -snapshot.transform.rotation * Math.PI / 180;
            const dx = (worldX * Math.cos(angle) - worldY * Math.sin(angle)) / snapshot.transform.scale;
            const dy = (worldX * Math.sin(angle) + worldY * Math.cos(angle)) / snapshot.transform.scale;
            const matrix = affineFrom(pivot, dx, dy, 1, 1, 0);
            const next = transformShape(source[shapeIndex], matrix, 1, 1, 0);
            validateShape(next);
            updated.push([shapeIndex, next]);
          }
          const key = target.keys[keyAt(target, frame)];
          if (fresh) { key.shapes = structuredClone(snapshot.shapes); key.transform = snapshot.transform; }
          for (const [shapeIndex, next] of updated) {
            key.shapes[shapeIndex] = next;
          }
        });
      }
      case "doc_group_shapes": {
        const indices = a.indices as number[];
        const sorted = [...new Set(indices)].sort((x, y) => x - y);
        if (sorted.length < 2) {
          throw new Error("select at least two shapes");
        }
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const frame = a.frame as number;
          const held = heldIndex(target, frame);
          const source = held >= 0 ? structuredClone(target.keys[held].shapes) : [];
          for (const shapeIndex of sorted) {
            if (shapeIndex >= source.length) {
              throw new Error("unknown shape");
            }
          }
          const group: Shape = {
            kind: "Group",
            children: sorted.map((shapeIndex) => source[shapeIndex])
          };
          validateShape(group);
          const key = target.keys[keyAt(target, frame)];
          for (const shapeIndex of [...sorted].reverse()) {
            key.shapes.splice(shapeIndex, 1);
          }
          key.shapes.splice(sorted[0], 0, group);
        });
      }
      case "doc_shape_bool": {
        const op = a.op as BoolOp;
        const indices = a.indices as number[];
        const sorted = [...new Set(indices)].sort((x, y) => x - y);
        if (sorted.length < 2) {
          throw new Error("select at least two shapes");
        }
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const frame = a.frame as number;
          const held = heldIndex(target, frame);
          const source = held >= 0 ? structuredClone(target.keys[held].shapes) : [];
          for (const shapeIndex of sorted) {
            if (shapeIndex >= source.length) {
              throw new Error("unknown shape");
            }
          }
          const merged = combineShapes(source, sorted, op);
          for (const shape of merged) {
            validateShape(shape);
          }
          const at = sorted[0];
          const key = target.keys[keyAt(target, frame)];
          for (const shapeIndex of [...sorted].reverse()) {
            key.shapes.splice(shapeIndex, 1);
          }
          for (let offset = 0; offset < merged.length; offset += 1) {
            key.shapes.splice(at + offset, 0, merged[offset]);
          }
        });
      }
      case "doc_ungroup_shape":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const frame = a.frame as number;
          const held = heldIndex(target, frame);
          const source = held >= 0 ? structuredClone(target.keys[held].shapes) : [];
          const index = a.index as number;
          const shape = source[index];
          if (!shape) {
            throw new Error("unknown shape");
          }
          if (shape.kind !== "Group") {
            throw new Error("shape is not a group");
          }
          for (const child of shape.children) {
            validateShape(child);
          }
          const key = target.keys[keyAt(target, frame)];
          key.shapes.splice(index, 1, ...shape.children);
        });
      case "doc_reorder_shapes": {
        const indices = a.indices as number[];
        if (indices.length === 0) {
          throw new Error("no shapes selected");
        }
        const sorted = [...new Set(indices)].sort((x, y) => x - y);
        const toFront = a.toFront as boolean;
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const frame = a.frame as number;
          const held = heldIndex(target, frame);
          const len = held >= 0 ? target.keys[held].shapes.length : 0;
          for (const shapeIndex of sorted) {
            if (shapeIndex >= len) {
              throw new Error("unknown shape");
            }
          }
          const key = target.keys[keyAt(target, frame)];
          const moved: Shape[] = [];
          for (const shapeIndex of [...sorted].reverse()) {
            moved.push(key.shapes.splice(shapeIndex, 1)[0]);
          }
          moved.reverse();
          if (toFront) {
            key.shapes.push(...moved);
          } else {
            key.shapes.unshift(...moved);
          }
        });
      }
      case "doc_delete_shapes": {
        const indices = a.indices as number[];
        if (indices.length === 0) {
          throw new Error("no shapes selected");
        }
        const sorted = [...new Set(indices)].sort((x, y) => x - y);
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          const frame = a.frame as number;
          const held = heldIndex(target, frame);
          const len = held >= 0 ? target.keys[held].shapes.length : 0;
          for (const shapeIndex of sorted) {
            if (shapeIndex >= len) {
              throw new Error("unknown shape");
            }
          }
          const key = target.keys[keyAt(target, frame)];
          for (const shapeIndex of [...sorted].reverse()) {
            key.shapes.splice(shapeIndex, 1);
          }
        });
      }
      case "doc_set_transform":
        return edit(a.id as string, (doc) => {
          const target = layer(doc, a.sceneId as string, a.layerId as string);
          writable(target);
          target.keys[keyAt(target, a.frame as number)].transform = sanitize(
            a.transform as Transform
          );
        });
      case "doc_undo": {
        const current = state(a.id as string);
        const previous = current.undo.pop();
        if (!previous) {
          throw new Error("nothing to undo");
        }
        current.redo.push(current.doc);
        copyResourceVersion(current.doc, previous);
        current.doc = previous;
        current.updated_at = Date.now();
        return structuredClone(previous);
      }
      case "doc_redo": {
        const current = state(a.id as string);
        const next = current.redo.pop();
        if (!next) {
          throw new Error("nothing to redo");
        }
        current.undo.push(current.doc);
        copyResourceVersion(current.doc, next);
        current.doc = next;
        current.updated_at = Date.now();
        return structuredClone(next);
      }
      case "doc_measure_shapes": {
        const doc = state(a.id as string).doc;
        const target = anyLayer(doc, a.sceneId as string, a.layerId as string);
        const frame = a.frame as number;
        const snapshot = evaluateLayer({ ...target, visible: true }, frame);
        if (!snapshot) throw new Error("frame is out of range");
        const held = heldIndex(target, frame);
        const elapsed = frame - (target.keys[held]?.frame ?? frame);
        return (a.indices as number[]).flatMap((index) => {
          const shape = snapshot.shapes[index];
          if (!shape) return [];
          const visible = shape.kind === "Instance" ? { ...shape, visible: true } : shape;
          return [shapeBounds(expandShape(visible, elapsed, doc.symbols ?? [], new Map())[0])];
        });
      }
      case "doc_evaluate": {
        const current = state(a.id as string);
        const start = a.startFrame as number;
        const end = a.endFrame as number;
        if (end < start || end - start > 600) {
          throw new Error("frame range is invalid");
        }
        const target = scene(current.doc, a.sceneId as string);
        const symbols = current.doc.symbols ?? [];
        const frames: EvalFrame[] = [];
        for (let frame = start; frame <= end; frame += 1) {
          frames.push({
            frame,
            layers: evaluateLayers(target.layers, frame, symbols, new Map(), target.layers, Boolean(a.includeGuides), target.camera ? target : undefined)
          });
        }
        return frames;
      }
      case "token_load":
        return tokens.get(a.kind as string) ?? null;
      case "token_save":
        tokens.set(a.kind as string, a.value as string);
        return null;
      case "token_clear":
        tokens.clear();
        return null;
      case "auth_refresh":
        return {
          access_token: "mock-access",
          refresh_token: "mock-refresh",
          offline_token: "mock-offline"
        };
      case "auth_logout":
        tokens.clear();
        return null;
      case "app_version":
        return "0.1.2";
      case "check_for_update":
        return null;
      case "install_update":
        return null;
      case "open_url":
        return null;
      case "plugin:window|is_maximized":
        return windowState.maximized;
      case "plugin:window|maximize":
        windowState.maximized = true;
        return null;
      case "plugin:window|unmaximize":
        windowState.maximized = false;
        return null;
      case "plugin:window|minimize":
        return null;
      case "plugin:window|close":
        return null;
      case "plugin:window|show":
        windowState.visible[a.label as string] = true;
        return null;
      case "plugin:window|hide":
        windowState.visible[a.label as string] = false;
        return null;
      case "plugin:window|set_focus":
        return null;
      case "plugin:window|is_visible":
        return windowState.visible[a.label as string] ?? true;
      case "plugin:window|inner_size":
        return { width: 1280, height: 800 };
      case "plugin:window|scale_factor":
        return 1;
      default: {
        const handler = extensions[command];
        if (!handler) {
          throw new Error(`unmocked command ${command}`);
        }
        return handler(a as Record<string, unknown>);
      }
    }
  },
  { shouldMockEvents: true }
);

Object.assign(window, { __stickmateMock: { store, tokens } });

const delegate = (
  window as unknown as {
    __TAURI_INTERNALS__: {
      invoke: (command: string, args: unknown) => Promise<unknown>;
    };
  }
).__TAURI_INTERNALS__.invoke;

export function installBackend(label = "main"): void {
  mockWindows(label);
  mockIPC(delegate, { shouldMockEvents: true });
}
