import "@/export/runtime.js";
import type { Affine, Bounds, Gradient, PathNode, Point, Shape, StrokeStyle, WidthMarker } from "./document";

type PathShape = Extract<Shape, { kind: "Path" }>;

export interface StrokeFrame { point: Point; left: Point }

const runtime = (globalThis as unknown as {
  StickMate: {
    strokeOutline(shape: Extract<Shape, { kind: "Path" }>): Point[][];
    nativeStroke(shape: PathShape): { nodes: PathNode[]; matrix: Affine | null } | null;
    strokePlacement(shape: PathShape, matrix?: Affine | null): { shape: PathShape; matrix: Affine | null };
    bakeShape(shape: Shape, matrix: Affine): Shape;
    mixStrokeStyle(a: StrokeStyle | null | undefined, b: StrokeStyle | null | undefined, t: number): StrokeStyle | null | undefined;
    strokeWidthAt(markers: WidthMarker[], position: number, left: boolean): number;
    strokeFrame(shape: PathShape, position: number): StrokeFrame | null;
    strokeNearest(shape: PathShape, point: Point): { position: number; distance: number } | null;
    polygonVertices(x: number, y: number, w: number, h: number, sides: number): Point[];
    gradientGeometry(box: Bounds, gradient: Gradient): number[];
  };
}).StickMate;

export const strokeOutline = runtime.strokeOutline;
export const nativeStroke = runtime.nativeStroke;
export const strokePlacement = runtime.strokePlacement;
export const bakeShape = runtime.bakeShape;
export const mixStrokeStyle = runtime.mixStrokeStyle;
export const strokeWidthAt = runtime.strokeWidthAt;
export const strokeFrame = runtime.strokeFrame;
export const strokeNearest = runtime.strokeNearest;

export function defaultStrokeStyle(): StrokeStyle {
  return { cap: "round", join: "round", miterLimit: 3, scaleMode: "none", matrix: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, widths: [] };
}

const pathCache = new WeakMap<Shape, PathShape>();

export function editableStroke(shape: Shape | undefined): PathShape | null {
  if (shape?.kind === "Path") return shape.stroke !== "none" && shape.width > 0 ? shape : null;
  if (!shape || !["Stroke", "Rect", "Ellipse", "Polygon"].includes(shape.kind)) return null;
  const cached = pathCache.get(shape);
  if (cached) return cached;
  let path: PathShape;
  if (shape.kind === "Stroke") {
    if (shape.points.length < 2 || shape.color === "none" || shape.width <= 0) return null;
    path = { kind: "Path", nodes: shape.points.map(point => ({ point, handle_in: null, handle_out: null })), closed: false, fill: "none", stroke: shape.color, width: shape.width, gradient: null };
  } else if (shape.kind === "Rect" || shape.kind === "Ellipse" || shape.kind === "Polygon") {
    if (shape.stroke === "none" || shape.width <= 0) return null;
    const { x, y, w, h } = shape;
    const points = shape.kind === "Polygon" ? runtime.polygonVertices(x, y, w, h, shape.sides) : [{x,y},{x:x+w,y},{x:x+w,y:y+h},{x,y:y+h}];
    let nodes = points.map(point => ({ point, handle_in: null as Point | null, handle_out: null as Point | null }));
    if (shape.kind === "Ellipse") {
      const cx=x+w/2, cy=y+h/2, rx=w/2, ry=h/2, k=4*(Math.sqrt(2)-1)/3;
      nodes = [[cx,y,rx*k,0],[x+w,cy,0,ry*k],[cx,y+h,-rx*k,0],[x,cy,0,-ry*k]].map(([x,y,dx,dy]) => ({ point:{x,y},handle_in:{x:x-dx,y:y-dy},handle_out:{x:x+dx,y:y+dy} }));
    }
    path = { kind: "Path", nodes, closed: true, fill: shape.fill, stroke: shape.stroke, width: shape.width, gradient: shape.gradient };
    if (shape.gradient && !shape.gradient.space) {
      const gradient = shape.gradient;
      const [x1,y1,x2,y2,radius] = runtime.gradientGeometry({x,y,w,h},gradient);
      const a = gradient.kind === "radial" ? Math.max(radius,.001) : (x2-x1)/2;
      const b = gradient.kind === "radial" ? 0 : (y2-y1)/2;
      path.gradient = { ...gradient, space: { matrix: {a,b,c:-b,d:a,e:(x1+x2)/2,f:(y1+y2)/2},spread:"pad",focal:0 } };
    }
    if (shape.kind === "Rect") path.strokeStyle = { ...defaultStrokeStyle(), cap: "butt", join: "miter" };
  } else return null;
  pathCache.set(shape, path);
  return path;
}

export function insertWidthMarker(shape: PathShape, position: number): { path: PathShape; index: number } | null {
  const style = shape.strokeStyle ?? defaultStrokeStyle();
  const initial = style.widths.length ? style.widths : [0, 1].map(position => ({ position, left: .5, right: .5, corner: true }));
  const existing = initial.findIndex(marker => Math.abs(marker.position - position) < 1e-6);
  if (existing >= 0) return { path: style.widths.length ? shape : { ...shape, strokeStyle: { ...style, widths: initial } }, index: existing };
  if (initial.length >= 128) return null;
  const marker = { position: Math.max(0, Math.min(1, position)), left: strokeWidthAt(style.widths, position, true), right: strokeWidthAt(style.widths, position, false), corner: false };
  const widths = [...initial, marker].sort((a, b) => a.position - b.position);
  return { path: { ...shape, strokeStyle: { ...style, widths } }, index: widths.indexOf(marker) };
}

export function replaceWidthMarker(shape: PathShape, index: number, marker: WidthMarker): PathShape {
  const style = shape.strokeStyle ?? defaultStrokeStyle();
  const first = style.widths[0], last = style.widths[style.widths.length - 1];
  const linked = shape.closed && first && last && first.position === 0 && last.position === 1 && first.left === last.left && first.right === last.right && marker.position === style.widths[index]?.position;
  const other = linked ? index === 0 ? style.widths.length - 1 : index === style.widths.length - 1 ? 0 : -1 : -1;
  return { ...shape, strokeStyle: { ...style, widths: style.widths.map((current, i) => i === index ? marker : i === other ? { ...current, left: marker.left, right: marker.right } : current) } };
}

const dataCache = new WeakMap<Shape, string>();

export function strokeData(shape: Extract<Shape, { kind: "Path" }>): string {
  const cached = dataCache.get(shape);
  if (cached !== undefined) return cached;
  const data = strokeOutline(shape).map(points => points.map((p, i) => `${i ? "L" : "M"}${p.x} ${p.y}`).join("") + "Z").join("");
  dataCache.set(shape, data);
  return data;
}
