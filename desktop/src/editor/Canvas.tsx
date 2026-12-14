import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { Frame, ZoomIn, ZoomOut } from "lucide-react";
import { toast } from "sonner";
import { useI18n } from "@/i18n";
import {
  affineFrom,
  applyAffine,
  composeAffine,
  cssEffects,
  figurePlaces,
  gradientBox,
  gradientGeometry,
  heldKey,
  findLayer,
  identityTransform,
  inverseAffine,
  isLeafBone,
  leafLayers,
  polygonVertices,
  reachFigure,
  shapeBounds,
  shapeGradient,
  swingFigure,
  TEXT_LEADING,
  textLayout,
  textLinePositions,
  unionBounds
} from "@/lib/document";
import type {
  Affine,
  Blend,
  Bounds,
  Effect,
  EvalFrame,
  EvalLayer,
  Figure,
  Gradient,
  PathNode,
  Point,
  Shape,
  Transform
} from "@/lib/document";
import { symbolFilterPadding } from "@/lib/symbol-filters";
import { bakeShape, defaultStrokeStyle, editableStroke, insertWidthMarker, nativeStroke, replaceWidthMarker, strokeData, strokeFrame, strokeNearest, strokePlacement, strokeWidthAt } from "@/lib/stroke";
import SymbolFilterDefs from "./SymbolFilterDefs";
import StrokeWidthHandles from "./StrokeWidthHandles";
import { usePrefs } from "@/lib/prefs";
import { collectTargets, mapBounds, snapDelta, snapPoint } from "@/lib/snapping";
import type { SnapLines, SnapTargets } from "@/lib/snapping";
import { useWorkspace } from "./workspace";
import type { Tool, TabState } from "./workspace";

type PathShape = Extract<Shape, { kind: "Path" }>;

const SNAP_TOLERANCE_PX = 6;
const SNAP_DRAW_TOOLS: Tool[] = ["rect", "ellipse", "line", "polygon"];
const NO_SNAP_LINES: SnapLines = { x: null, y: null };

interface Drag {
  mode:
    | "draw"
    | "pan"
    | "erase"
    | "pen"
    | "anchor"
    | "handle"
    | "width"
    | "width-position"
    | "marquee"
    | "selmove"
    | "scale"
    | "rotate"
    | "pivot"
    | "pose";
  start: Point;
  clientStart: Point;
  panStart: Point;
  origin: Transform;
  nodeIndex?: number;
  handle?: "in" | "out";
  path?: PathShape;
  widthIndex?: number;
  widthSide?: "left" | "right";
  originalShape?: Shape;
  pointerId?: number;
  lastClient?: Point;
  indices?: number[];
  pivot?: Point;
  axis?: "x" | "y";
  scaleAxis?: "x" | "y";
  angle?: number;
  shape?: number;
  bone?: number;
  figure?: Figure;
}

interface SelPreview {
  indices: number[];
  pivot: Point;
  dx: number;
  dy: number;
  sx: number;
  sy: number;
  rotation: number;
}

const PICK_TOOLS: Tool[] = ["select", "node", "width", "fill", "eyedropper", "text", "figure"];

function pathData(nodes: PathNode[], closed: boolean): string {
  const first = nodes[0];
  if (!first) {
    return "";
  }
  let d = `M ${first.point.x} ${first.point.y}`;
  const segments = closed ? nodes.length : nodes.length - 1;
  for (let index = 0; index < segments; index += 1) {
    const a = nodes[index];
    const b = nodes[(index + 1) % nodes.length];
    const p1 = a.handle_out ?? a.point;
    const p2 = b.handle_in ?? b.point;
    d += ` C ${p1.x} ${p1.y} ${p2.x} ${p2.y} ${b.point.x} ${b.point.y}`;
  }
  return closed ? `${d} Z` : d;
}

function smooth(points: Point[], amount: number): Point[] {
  const passes = Math.round(amount / 25);
  if (passes < 1 || points.length < 3) {
    return points;
  }
  let current = points;
  for (let pass = 0; pass < passes; pass++) {
    const next: Point[] = [current[0]];
    for (let index = 1; index < current.length - 1; index++) {
      const a = current[index - 1];
      const b = current[index];
      const c = current[index + 1];
      next.push({ x: (a.x + b.x * 2 + c.x) / 4, y: (a.y + b.y * 2 + c.y) / 4 });
    }
    next.push(current[current.length - 1]);
    current = next;
  }
  return current;
}

function makeShape(tool: Tool, from: Point, to: Point, tab: TabState): Shape {
  if (tool === "pencil" || tool === "brush" || tool === "line") {
    return {
      kind: "Stroke",
      points: tool === "line" ? [from, to] : [from],
      color: tab.stroke,
      width: tool === "brush" && !tab.brushWeight ? 1 : tab.strokeWidth
    };
  }
  const box = {
    x: Math.min(from.x, to.x),
    y: Math.min(from.y, to.y),
    w: Math.abs(to.x - from.x),
    h: Math.abs(to.y - from.y),
    fill: tab.fill,
    stroke: tab.stroke,
    width: tab.strokeWidth
  };
  if (tool === "polygon") {
    return { kind: "Polygon", ...box, sides: tab.sides };
  }
  return tool === "rect" ? { kind: "Rect", ...box } : { kind: "Ellipse", ...box };
}

function finishDraft(shape: Shape, tab: TabState): Shape {
  if (shape.kind !== "Stroke") {
    return shape;
  }
  let points = shape.points;
  if (points.length === 1) {
    const point = points[0];
    points = [point, { x: point.x + 0.01, y: point.y }];
  }
  if (tab.tool === "brush") {
    points = smooth(points, tab.smoothing);
  }
  return { ...shape, points };
}

function isWorthwhile(shape: Shape): boolean {
  if (shape.kind === "Stroke") {
    if (shape.points.length < 2) {
      return false;
    }
    const first = shape.points[0];
    const last = shape.points[shape.points.length - 1];
    return shape.points.length > 2 || Math.hypot(last.x - first.x, last.y - first.y) > 0.5;
  }
  if (shape.kind === "Text") {
    return true;
  }
  if (shape.kind === "Path") {
    return shape.nodes.length >= 2;
  }
  if (shape.kind === "Group") {
    return shape.children.length > 0;
  }
  if (shape.kind === "Figure") {
    return shape.figure.bones.length > 0;
  }
  if (shape.kind === "Instance") {
    return shape.visible;
  }
  return shape.w > 0.5 && shape.h > 0.5;
}

function sampleColor(shape: Shape): { stroke: string; fill: string } {
  if (shape.kind === "Stroke" || shape.kind === "Text") {
    return { stroke: shape.color, fill: shape.color };
  }
  if (shape.kind === "Group") {
    const first = shape.children[0];
    return first ? sampleColor(first) : { stroke: "#000000", fill: "#000000" };
  }
  if (shape.kind === "Figure") {
    const color = shape.figure.bones[0]?.color ?? "#000000";
    return { stroke: color, fill: color };
  }
  if (shape.kind === "Bitmap" || shape.kind === "Instance") {
    return { stroke: "#000000", fill: "#000000" };
  }
  return { stroke: shape.stroke, fill: shape.fill };
}

const RULER_STEPS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
const RULER_SIZE = 20;

function rulerStep(scale: number): number {
  return RULER_STEPS.find((value) => value * scale >= 40) ?? 2000;
}

function gridPositions(size: number, length: number): number[] {
  const out: number[] = [];
  if (!(size > 0)) {
    return out;
  }
  for (let value = size; value < length; value += size) {
    out.push(value);
  }
  return out;
}

function RulerStrip({
  dimension,
  scale,
  vertical,
  background,
  left,
  top,
  origin = 0
}: {
  dimension: number;
  scale: number;
  vertical: boolean;
  background: string;
  left: number;
  top: number;
  origin?: number;
}) {
  const step = rulerStep(scale);
  const pixels = dimension * scale;
  const ticks = gridPositions(step, dimension + Math.abs(origin)).map((value) => value + Math.floor(origin / step) * step)
    .filter((value) => value >= origin && value <= origin + dimension).map((value) => ({
      at: (value - origin) * scale, label: String(value), major: Math.round(value / step) % 5 === 0
    }));
  return (
    <svg
      data-ruler={vertical ? "left" : "top"}
      width={vertical ? RULER_SIZE : pixels}
      height={vertical ? pixels : RULER_SIZE}
      className="absolute select-none"
      style={{ left, top, pointerEvents: "none" }}
    >
      <rect
        width={vertical ? RULER_SIZE : pixels}
        height={vertical ? pixels : RULER_SIZE}
        fill={background}
      />
      {ticks.map((tick) => (
        <g key={tick.label + String(tick.at)}>
          <line
            x1={vertical ? (tick.major ? 8 : 14) : tick.at}
            y1={vertical ? tick.at : tick.major ? 8 : 14}
            x2={vertical ? RULER_SIZE : tick.at}
            y2={vertical ? tick.at : RULER_SIZE}
            stroke="#94a3b8"
            strokeWidth={1}
          />
          {tick.major &&
            (vertical ? (
              <text x={1} y={tick.at - 2} fontSize={9} fill="#94a3b8">
                {tick.label}
              </text>
            ) : (
              <text x={tick.at + 2} y={9} fontSize={9} fill="#94a3b8">
                {tick.label}
              </text>
            ))}
        </g>
      ))}
    </svg>
  );
}

function GradientDefs({
  id,
  gradient,
  box
}: {
  id: string;
  gradient: Gradient;
  box: Bounds;
}) {
  const [x1, y1, x2, y2, r] = gradientGeometry(box, gradient);
  const matrix = gradient.space?.matrix;
  const placement = matrix ? `matrix(${matrix.a} ${matrix.b} ${matrix.c} ${matrix.d} ${matrix.e} ${matrix.f})` : undefined;
  const stops = gradient.stops.map((stop, index) => (
    <stop key={index} offset={stop.offset} stopColor={stop.color} />
  ));
  return (
    <defs>
      {gradient.kind === "linear" ? (
        <linearGradient
          id={id}
          gradientUnits="userSpaceOnUse"
          gradientTransform={placement}
          spreadMethod={gradient.space?.spread}
          x1={x1}
          y1={y1}
          x2={x2}
          y2={y2}
        >
          {stops}
        </linearGradient>
      ) : (
        <radialGradient id={id} gradientUnits="userSpaceOnUse" cx={x1} cy={y1} r={r} fx={gradient.space ? gradient.space.focal : x1} fy={y1} gradientTransform={placement} spreadMethod={gradient.space?.spread}>
          {stops}
        </radialGradient>
      )}
    </defs>
  );
}

const IDENTITY_FILTER_FRAME: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

function effectBounds(shape: Shape, includeFilters = true): Bounds {
  if (shape.kind === "Group") {
    const boxes = shape.children.map((child) => effectBounds(child));
    if (!boxes.length) return shapeBounds(shape);
    const x = Math.min(...boxes.map((box) => box.x));
    const y = Math.min(...boxes.map((box) => box.y));
    const padding = symbolFilterPadding(includeFilters ? shape.filters ?? [] : []);
    return { x: x - padding.x, y: y - padding.y,
      w: Math.max(...boxes.map((box) => box.x + box.w)) - x + padding.x * 2,
      h: Math.max(...boxes.map((box) => box.y + box.h)) - y + padding.y * 2 };
  }
  const bounds = shapeBounds(shape);
  const padding = shape.kind === "Rect" || shape.kind === "Ellipse" || shape.kind === "Polygon" ? shape.width / 2 : 0;
  return { x: bounds.x - padding, y: bounds.y - padding, w: bounds.w + padding * 2, h: bounds.h + padding * 2 };
}

function svgPaintBounds(content: SVGGElement, transformedStrokes = false): Bounds {
  const bounds = content.getBBox();
  const strokes = Array.from(content.querySelectorAll<SVGGraphicsElement>("[stroke-width]")).filter((item) => item.getAttribute("stroke") !== "none");
  const padding = strokes.reduce(
    (largest, item) => Math.max(largest, Number(item.getAttribute("stroke-width")) / 2), 0);
  let left = bounds.x - padding;
  let top = bounds.y - padding;
  let right = bounds.x + bounds.width + padding;
  let bottom = bounds.y + bounds.height + padding;
  const parent = transformedStrokes && strokes.length ? content.getCTM?.() : null;
  if (parent && Math.abs(parent.a * parent.d - parent.b * parent.c) >= 1e-12) {
    const inverse = parent.inverse();
    for (const stroke of strokes) {
      const width = Number(stroke.getAttribute("stroke-width"));
      const matrix = stroke.getCTM?.();
      if (!matrix || width <= 0) continue;
      const frame = inverse.multiply(matrix);
      const box = stroke.getBBox();
      for (const x of [box.x - width / 2, box.x + box.width + width / 2]) {
        for (const y of [box.y - width / 2, box.y + box.height + width / 2]) {
          const px = frame.a * x + frame.c * y + frame.e;
          const py = frame.b * x + frame.d * y + frame.f;
          if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
          left = Math.min(left, px); top = Math.min(top, py);
          right = Math.max(right, px); bottom = Math.max(bottom, py);
        }
      }
    }
  }
  for (const filter of Array.from(content.querySelectorAll("filter[data-symbol-filter]"))) {
    const x = Number(filter.getAttribute("x"));
    const y = Number(filter.getAttribute("y"));
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + Number(filter.getAttribute("width")));
    bottom = Math.max(bottom, y + Number(filter.getAttribute("height")));
  }
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function ShapeNode({
  shape,
  uid,
  interactive,
  cursor,
  selected,
  onDown,
  onEdit,
  strokeMatrix,
  outlineOnly = false
}: {
  shape: Shape;
  uid: string;
  interactive: boolean;
  cursor: string;
  selected: boolean;
  onDown: (event: ReactPointerEvent) => void;
  onEdit?: () => void;
  strokeMatrix?: Affine;
  outlineOnly?: boolean;
}) {
  const colorId = useId();
  const groupContainer = useRef<SVGGElement>(null);
  const colorContent = useRef<SVGGElement>(null);
  const clipContent = useRef<SVGGElement>(null);
  const [colorBounds, setColorBounds] = useState<Bounds | null>(null);
  const [clipBounds, setClipBounds] = useState<Bounds | null>(null);
  const [filterFrame, setFilterFrame] = useState<Affine>(IDENTITY_FILTER_FRAME);
  const [filterScale, setFilterScale] = useState(1);
  useLayoutEffect(() => {
    const content = colorContent.current;
    if (shape.kind !== "Group" || (!shape.color && !shape.filters?.some((filter) => filter.enabled !== false)) ||
      !content || typeof content.getBBox !== "function") return;
    let next: Bounds;
    try {
      const root = content.ownerSVGElement?.getScreenCTM();
      const parent = groupContainer.current?.getScreenCTM();
      if (root && parent) {
        const scale = Math.hypot(root.a, root.b) * (window.devicePixelRatio || 1);
        if (Number.isFinite(scale) && scale > 0) {
          setFilterScale((previous) => Math.abs(previous - scale) < 1e-6 ? previous : scale);
        }
        const matrix = root.inverse().multiply(parent);
        const next = { a: matrix.a, b: matrix.b, c: matrix.c, d: matrix.d, e: matrix.e, f: matrix.f };
        if (Object.values(next).every(Number.isFinite) && Math.abs(next.a * next.d - next.b * next.c) > 1e-12) {
          setFilterFrame((previous) => (Object.keys(next) as Array<keyof Affine>).every(
            (key) => Math.abs(previous[key] - next[key]) < 1e-9) ? previous : next);
        }
      }
      next = svgPaintBounds(content);
    } catch {
      return;
    }
    setColorBounds((previous) => previous && (Object.keys(next) as Array<keyof Bounds>).every(
      (key) => Math.abs(previous[key] - next[key]) < 1e-6) ? previous : next);
  });
  useLayoutEffect(() => {
    const content = clipContent.current;
    if (shape.kind !== "Group" || !shape.clip || !content || typeof content.getBBox !== "function") return;
    const measure = () => {
      let next: Bounds;
      try { next = svgPaintBounds(content, true); } catch { return; }
      setClipBounds(previous => previous && (Object.keys(next) as Array<keyof Bounds>).every(
        key => Math.abs(previous[key] - next[key]) < 1e-6) ? previous : next);
    };
    measure();
    const fonts = content.ownerDocument.fonts;
    fonts?.addEventListener("loadingdone", measure);
    return () => { fonts?.removeEventListener("loadingdone", measure); };
  });
  const box = selected || (interactive && (shape.kind === "Group" || shape.kind === "Figure"))
    ? shapeBounds(shape) : { x: 0, y: 0, w: 0, h: 0 };
  const gradient = shapeGradient(shape);
  const gradientId = `stickmate-${uid}`;
  const defs = gradient ? (
    <GradientDefs id={gradientId} gradient={gradient} box={gradientBox(shape)} />
  ) : null;
  const fillOf = (fill: string) => (gradient ? `url(#${gradientId})` : fill);
  const down = (event: ReactPointerEvent) => {
    if (!interactive) {
      return;
    }
    event.stopPropagation();
    onDown(event);
  };
  const outline = selected ? (
    <rect
      x={box.x}
      y={box.y}
      width={box.w}
      height={box.h}
      fill="none"
      stroke="#3b82f6"
      strokeWidth={1}
      strokeDasharray="4 3"
      vectorEffect="non-scaling-stroke"
      pointerEvents="none"
    />
  ) : null;

  if (shape.kind === "Stroke") {
    const points = shape.points.map((point) => `${point.x},${point.y}`).join(" ");
    return (
      <g onPointerDown={down} style={{ cursor: interactive ? cursor : undefined }}>
        {interactive && (
          <polyline
            points={points}
            fill="none"
            stroke="transparent"
            strokeWidth={Math.max(shape.width, 12)}
          />
        )}
        <polyline
          points={points}
          fill="none"
          stroke={shape.color}
          strokeWidth={shape.width}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {outline}
      </g>
    );
  }

  if (shape.kind === "Text") {
    const m = shape.matrix;
    const transform = m ? `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})` : undefined;
    const layout = textLayout(shape);
    return (
      <g onPointerDown={down} style={{ cursor: interactive ? cursor : undefined }}>
        {interactive && (
          <rect x={shape.x} y={shape.y} width={layout.block} height={layout.height} fill="transparent" transform={transform} />
        )}
        <text
          transform={transform}
          x={shape.x}
          y={shape.y}
          dominantBaseline="hanging"
          fontFamily={shape.family}
          fontSize={shape.size}
          fill={shape.color}
          letterSpacing={layout.spacing}
          style={{ whiteSpace: "pre" }}
        >
          {textLinePositions(shape).map((line, index) => (
            <tspan key={index} x={line.x} y={line.y}>
              {line.text}
            </tspan>
          ))}
        </text>
        {outline}
      </g>
    );
  }

  if (shape.kind === "Bitmap") {
    const m = shape.matrix;
    const transform = m ? `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})` : undefined;
    return (
      <g onPointerDown={down} style={{ cursor: interactive ? cursor : undefined }}>
        {interactive && (
          <rect
            x={shape.x}
            y={shape.y}
            width={shape.w}
            height={shape.h}
            fill="transparent"
            transform={transform}
          />
        )}
        <image
          href={shape.source}
          x={shape.x}
          y={shape.y}
          width={shape.w}
          height={shape.h}
          transform={transform}
          preserveAspectRatio="none"
        />
        {outline}
      </g>
    );
  }

  if (shape.kind === "Polygon") {
    const points = polygonVertices(shape.x, shape.y, shape.w, shape.h, shape.sides)
      .map((point) => `${point.x},${point.y}`)
      .join(" ");
    return (
      <g onPointerDown={down} style={{ cursor: interactive ? cursor : undefined }}>
        {defs}
        {interactive && (
          <polygon points={points} fill="transparent" stroke="transparent" strokeWidth={12} />
        )}
        <polygon
          points={points}
          fill={fillOf(shape.fill)}
          stroke={shape.stroke}
          strokeWidth={shape.width}
          strokeLinejoin="round"
        />
        {outline}
      </g>
    );
  }

  if (shape.kind === "Path") {
    const d = pathData(shape.nodes, shape.closed);
    const styled = shape.strokeStyle && shape.stroke !== "none" && shape.width > 0;
    const placed = styled && shape.strokeStyle!.scaleMode === "none" ? strokePlacement(shape, strokeMatrix) : null;
    const strokeShape = placed?.shape ?? shape;
    const native = styled && !outlineOnly ? nativeStroke(strokeShape) : null;
    const strokeTransform = native?.matrix && placed?.matrix ? composeAffine(placed.matrix, native.matrix) : placed?.matrix ?? native?.matrix;
    return (
      <g onPointerDown={down} style={{ cursor: interactive ? cursor : undefined }}>
        {defs}
        {interactive && (
          <path
            d={d}
            fill={shape.closed ? "transparent" : "none"}
            stroke="transparent"
            strokeWidth={Math.max(shape.width, 12)}
          />
        )}
        <path
          d={d}
          fill={shape.closed ? fillOf(shape.fill) : "none"}
          stroke={styled ? "none" : shape.stroke}
          strokeWidth={shape.width}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {styled && (native ? <path data-native-stroke={shape.strokeStyle!.scaleMode} d={pathData(native.nodes, shape.closed)} fill="none" stroke={shape.stroke}
          strokeWidth={shape.width} strokeLinecap={shape.strokeStyle!.cap} strokeLinejoin={shape.strokeStyle!.join}
          strokeMiterlimit={shape.strokeStyle!.miterLimit}
          transform={strokeTransform ? `matrix(${[strokeTransform.a,strokeTransform.b,strokeTransform.c,strokeTransform.d,strokeTransform.e,strokeTransform.f].join(" ")})` : undefined} />
          : <path d={strokeData(strokeShape)} fill={shape.stroke} fillRule="nonzero"
            transform={placed?.matrix ? `matrix(${[placed.matrix.a,placed.matrix.b,placed.matrix.c,placed.matrix.d,placed.matrix.e,placed.matrix.f].join(" ")})` : undefined} />)}
        {outline}
      </g>
    );
  }

  if (shape.kind === "Group") {
    if (!shape.children.length) return null;
    const color = shape.color;
    const filters = shape.filters ?? [];
    const styled = color || filters.some((filter) => filter.enabled !== false);
    const filterBox = styled ? colorBounds ?? effectBounds(shape, false) : box;
    const determinant = filterFrame.a * filterFrame.d - filterFrame.b * filterFrame.c;
    const inverse: Affine = {
      a: filterFrame.d / determinant, b: -filterFrame.b / determinant,
      c: -filterFrame.c / determinant, d: filterFrame.a / determinant,
      e: (filterFrame.c * filterFrame.f - filterFrame.d * filterFrame.e) / determinant,
      f: (filterFrame.b * filterFrame.e - filterFrame.a * filterFrame.f) / determinant
    };
    const children = shape.children.map((child, index) => (
      <ShapeNode key={index} shape={child} uid={`${uid}-${index}`}
        interactive={false} cursor={cursor} selected={false} onDown={() => undefined} outlineOnly={outlineOnly || !!styled} strokeMatrix={strokeMatrix} />
    ));
    const clipId = `${colorId}-mask`;
    const clipBox = shape.clip ? clipBounds ?? effectBounds({ kind: "Group", children: shape.clip }) : null;
    const content = <>{styled && <SymbolFilterDefs id={colorId} color={color} filters={filters} bounds={filterBox} stageScale={filterScale} />}
      {styled ? <g ref={colorContent} data-color-content filter={`url(#${colorId})`}
        transform={`matrix(${[inverse.a, inverse.b, inverse.c, inverse.d, inverse.e, inverse.f].join(" ")})`}>
        <g data-color-content transform={`matrix(${[filterFrame.a, filterFrame.b, filterFrame.c, filterFrame.d, filterFrame.e, filterFrame.f].join(" ")})`}>{children}</g>
      </g> : children}</>;
    const blend = shape.blend;
    const blendStyle: CSSProperties = blend === "layer" ? { isolation: "isolate" } : {
      mixBlendMode: blend === "add" ? "plus-lighter" : blend === "hardlight" ? "hard-light"
        : blend === "invert" ? "difference" : blend
    };
    const art = shape.clip ? <>
      <defs><mask id={clipId} maskUnits="userSpaceOnUse" maskContentUnits="userSpaceOnUse" style={{ maskType: "alpha" }}
        x={clipBox!.x - 1} y={clipBox!.y - 1} width={clipBox!.w + 2} height={clipBox!.h + 2}>
        <g ref={clipContent}>{shape.clip.map((child, index) => <ShapeNode key={index} shape={child} uid={`${uid}-mask-${index}`}
          interactive={false} cursor={cursor} selected={false} onDown={() => undefined} outlineOnly strokeMatrix={strokeMatrix} />)}</g>
      </mask></defs>
      <g mask={`url(#${clipId})`}>{content}</g>
    </> : content;
    return (
      <g
        data-group
        ref={groupContainer}
        onPointerDown={down}
        onDoubleClick={interactive && onEdit ? (event) => { event.stopPropagation(); onEdit(); } : undefined}
        style={{ cursor: interactive ? cursor : undefined }}
      >
        {interactive && (
          <rect
            x={box.x}
            y={box.y}
            width={box.w}
            height={box.h}
            fill="transparent"
            stroke="transparent"
            strokeWidth={12}
          />
        )}
        {blend ? <g data-symbol-blend={blend} style={blendStyle}>
          {blend === "invert" ? <g style={{ filter: "brightness(0) invert(1)" }}>{art}</g> : art}
        </g> : art}
        {outline}
      </g>
    );
  }

  if (shape.kind === "Figure") {
    const places = figurePlaces(shape.figure);
    return (
      <g data-figure onPointerDown={down} style={{ cursor: interactive ? cursor : undefined }}>
        {interactive && (
          <rect
            x={box.x}
            y={box.y}
            width={box.w}
            height={box.h}
            fill="transparent"
            stroke="transparent"
            strokeWidth={12}
          />
        )}
        {shape.figure.bones.map((bone, index) => {
          const place = places[index];
          if (!place) {
            return null;
          }
          const degrees = (place.angle * 180) / Math.PI;
          return (
            <g
              data-bone
              key={index}
              transform={`translate(${place.base.x} ${place.base.y}) rotate(${degrees})`}
            >
              {bone.length > 0 && (
                <line
                  x1={0}
                  y1={0}
                  x2={bone.length}
                  y2={0}
                  stroke={bone.color}
                  strokeWidth={Math.max(bone.width, 1)}
                  strokeLinecap="round"
                />
              )}
              {bone.art.map((child, childIndex) => (
                <ShapeNode
                  key={childIndex}
                  shape={child}
                  strokeMatrix={strokeMatrix ? composeAffine(strokeMatrix, affineFrom({ x: 0, y: 0 }, place.base.x, place.base.y, 1, 1, degrees)) : undefined}
                  uid={`${uid}-${index}-${childIndex}`}
                  outlineOnly={outlineOnly}
                  interactive={false}
                  cursor={cursor}
                  selected={false}
                  onDown={() => undefined}
                />
              ))}
            </g>
          );
        })}
        {outline}
      </g>
    );
  }

  if (shape.kind === "Instance") {
    return null;
  }

  const geometry =
    shape.kind === "Rect"
      ? {
          element: "rect" as const,
          props: { x: shape.x, y: shape.y, width: shape.w, height: shape.h }
        }
      : {
          element: "ellipse" as const,
          props: {
            cx: shape.x + shape.w / 2,
            cy: shape.y + shape.h / 2,
            rx: shape.w / 2,
            ry: shape.h / 2
          }
        };
  const Element = geometry.element;

  return (
    <g onPointerDown={down} style={{ cursor: interactive ? cursor : undefined }}>
      {defs}
      {interactive && (
        <Element
          {...geometry.props}
          fill="transparent"
          stroke="transparent"
          strokeWidth={12}
        />
      )}
      <Element
        {...geometry.props}
        fill={fillOf(shape.fill)}
        stroke={shape.stroke}
        strokeWidth={shape.width}
      />
      {outline}
    </g>
  );
}

function layerStyle(blend: Blend, effects: Effect[]): CSSProperties {
  const style: CSSProperties = {};
  if (blend !== "normal") {
    style.mixBlendMode = blend;
  }
  const filter = cssEffects(effects);
  if (filter) {
    style.filter = filter;
  }
  return style;
}

function layerSvgTransform(transform: Transform, parent?: Affine | null): string {
  const inherited = parent ? `matrix(${parent.a} ${parent.b} ${parent.c} ${parent.d} ${parent.e} ${parent.f}) ` : "";
  return `${inherited}translate(${transform.x} ${transform.y}) rotate(${transform.rotation}) scale(${transform.scale})`;
}

function layerShapeMatrix(transform: Transform, parent?: Affine | null): Affine {
  const local = affineFrom({ x: 0, y: 0 }, transform.x, transform.y, transform.scale, transform.scale, transform.rotation);
  return parent ? composeAffine(parent, local) : local;
}

export function LayerContent({
  evaluated,
  transform,
  interactive,
  cursor,
  selected,
  onDown,
  onEdit,
  children
}: {
  evaluated: EvalLayer;
  transform: Transform;
  interactive: boolean;
  cursor: string;
  selected: number[];
  onDown: (index: number, event: ReactPointerEvent) => void;
  onEdit?: (index: number) => void;
  children?: ReactNode;
}) {
  const clipId = evaluated.mask ? `clip-${evaluated.id}` : undefined;
  const strokeMatrix = layerShapeMatrix(transform, evaluated.parentMatrix);
  const body = (
    <g
      opacity={evaluated.opacity}
      data-guide={evaluated.guide || undefined}
      pointerEvents={evaluated.guide && !interactive ? "none" : undefined}
      style={layerStyle(evaluated.blend, evaluated.effects)}
      transform={layerSvgTransform(transform, evaluated.parentMatrix)}
    >
      {evaluated.shapes.map((shape, index) => (
        <ShapeNode
          key={index}
          shape={shape}
          strokeMatrix={strokeMatrix}
          uid={`${evaluated.id}-${index}`}
          interactive={interactive}
          cursor={cursor}
          selected={interactive && selected.includes(index)}
          onDown={(event) => onDown(index, event)}
          onEdit={() => onEdit?.(index)}
        />
      ))}
      {children}
    </g>
  );
  if (!evaluated.mask || !clipId) {
    return body;
  }
  const maskMatrix = layerShapeMatrix(evaluated.mask.transform, evaluated.mask.parentMatrix);
  const maskBounds = effectBounds(bakeShape({ kind: "Group", children: evaluated.mask.shapes }, maskMatrix));
  return (
    <g mask={`url(#${clipId})`}>
      {body}
      <defs>
        <mask id={clipId} data-layer-mask maskUnits="userSpaceOnUse" maskContentUnits="userSpaceOnUse" style={{ maskType: "alpha" }}
          x={maskBounds.x - 1} y={maskBounds.y - 1} width={maskBounds.w + 2} height={maskBounds.h + 2}>
          <g
            transform={layerSvgTransform(evaluated.mask.transform, evaluated.mask.parentMatrix)}
          >
            {evaluated.mask.shapes.map((shape, index) => (
              <ShapeNode
                key={index}
                shape={shape}
                strokeMatrix={maskMatrix}
                uid={`${clipId}-${index}`}
                outlineOnly
                interactive={false}
                cursor={cursor}
                selected={false}
                onDown={() => {}}
              />
            ))}
          </g>
        </mask>
      </defs>
    </g>
  );
}

export default function Canvas() {
  const { doc, layer, tab, frame, frames, pendingInk, transform, parentMatrix, selectedBounds, actions, setTab } = useWorkspace();
  const { t } = useI18n();
  const prefs = usePrefs();
  const view = prefs.prefs.view;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const inkPointer = useRef<number | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const widthPreviewRef = useRef<PathShape | null>(null);
  const pendingWidthRef = useRef<{ index: number; path: PathShape } | null>(null);
  const eraseRef = useRef<Point[]>([]);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const [host, setHost] = useState({ width: 0, height: 0 });
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 });
  const [draft, setDraft] = useState<Shape | null>(null);
  const [marquee, setMarquee] = useState<Bounds | null>(null);
  const [selPreview, setSelPreview] = useState<SelPreview | null>(null);
  const [hover, setHover] = useState<Point | null>(null);
  const [snapLines, setSnapLines] = useState<SnapLines>(NO_SNAP_LINES);
  const [penNodes, setPenNodes] = useState<PathNode[]>([]);
  const [penHover, setPenHover] = useState<Point | null>(null);
  const [nodePreview, setNodePreview] = useState<PathShape | null>(null);
  const [widthSelection, setWidthSelection] = useState<number | null>(null);
  const [posePreview, setPosePreview] = useState<{ index: number; figure: Figure } | null>(null);
  const penRef = useRef<PathNode[]>([]);
  const commitRef = useRef<(closed: boolean) => void>(() => undefined);

  useEffect(() => {
    const element = hostRef.current;
    if (!element) {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0].contentRect;
      setHost({ width: rect.width, height: rect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = hostRef.current;
    if (!element) {
      return;
    }
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.ctrlKey) {
        actionsRef.current.zoomBy(event.deltaY < 0 ? 1.1 : 0.9);
        return;
      }
      setPan((prev) => ({ x: prev.x - event.deltaX, y: prev.y - event.deltaY }));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    penRef.current = [];
    setPenNodes([]);
    setPenHover(null);
    setNodePreview(null);
    setWidthSelection(null);
    widthPreviewRef.current = null;
    pendingWidthRef.current = null;
    setPosePreview(null);
    setMarquee(null);
    setSelPreview(null);
    setSnapLines(NO_SNAP_LINES);
    dragRef.current = null;
    inkPointer.current = null;
    setDraft(null);
  }, [doc?.id, tab?.sceneId, tab?.layerId, tab?.frame]);

  useEffect(() => { setPan({ x: 0, y: 0 }); }, [doc?.id, tab?.sceneId]);

  useEffect(() => () => commitRef.current(false), [tab?.tool]);

  useEffect(() => {
    if (dragRef.current?.mode === "width" || dragRef.current?.mode === "width-position") dragRef.current = null;
    setNodePreview(null);
    setWidthSelection(null);
    widthPreviewRef.current = null;
    pendingWidthRef.current = null;
  }, [tab?.tool]);

  useLayoutEffect(() => {
    const pending = pendingWidthRef.current;
    if (!pending || !layer) return;
    const evaluated = frames.find(item => item.frame === frame);
    const shape = findLayer(evaluated?.layers ?? [], layer.id)?.shapes[pending.index];
    const expected = pending.path.strokeStyle?.widths ?? [];
    if (shape?.kind === "Path" && shape.strokeStyle?.widths.length === expected.length && expected.every((marker, i) => {
      const actual = shape.strokeStyle!.widths[i];
      return actual.position === marker.position && actual.left === marker.left && actual.right === marker.right && actual.corner === marker.corner;
    })) {
      pendingWidthRef.current = null;
      if (!dragRef.current) { widthPreviewRef.current = null; setNodePreview(null); }
    }
  }, [frames, frame, layer]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
        return;
      }
      if (event.key === "Escape" && (dragRef.current?.mode === "width" || dragRef.current?.mode === "width-position")) {
        event.preventDefault();
        dragRef.current = null; widthPreviewRef.current = null; setNodePreview(null);
        return;
      }
      if (event.key === "Enter" || event.key === "Escape") {
        commitRef.current(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!doc || !layer || !tab) {
    return (
      <div
        ref={hostRef}
        className="min-h-0 flex-1"
        style={{ backgroundColor: view.backdrop }}
      />
    );
  }

  const fit =
    host.width > 0 && host.height > 0
      ? Math.min((host.width - 48) / doc.width, (host.height - 48) / doc.height)
      : 1;
  const scale = Math.max(0.02, fit * tab.zoom);
  const symbolEditing = tab.sceneId.startsWith("symbol:");
  const originX = symbolEditing ? -doc.width / 2 : 0;
  const originY = symbolEditing ? -doc.height / 2 : 0;
  const current = frames.find((item) => item.frame === frame) ?? frames.reduce<EvalFrame | undefined>((closest, item) =>
    !closest || Math.abs(item.frame - frame) < Math.abs(closest.frame - frame) ? item : closest, undefined);
  const onion = tab.onion && !tab.playing ? frames.filter((item) => item.frame !== frame && Math.abs(item.frame - frame) <= tab.onionRange && (item.frame < frame || tab.futureOnion)) : [];
  const erasing = tab.tool === "eraser";
  const cursor = erasing
    ? "none"
    : tab.tool === "select"
      ? "default"
      : "crosshair";
  const shapeCursor =
    tab.tool === "select" ? "move" : tab.tool === "text" ? "text" : "crosshair";

  const toDoc = (clientX: number, clientY: number): Point => {
    const svg = svgRef.current;
    const matrix = svg?.getScreenCTM?.();
    if (matrix) {
      const point = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
      return { x: point.x, y: point.y };
    }
    const rect = svg?.getBoundingClientRect();
    if (!rect) {
      return { x: 0, y: 0 };
    }
    return { x: originX + (clientX - rect.left) / scale, y: originY + (clientY - rect.top) / scale };
  };

  const toShape = (point: Point): Point => {
    const inverse = parentMatrix && inverseAffine(parentMatrix);
    if (inverse) point = applyAffine(inverse, point);
    const dx = (point.x - transform.x) / transform.scale;
    const dy = (point.y - transform.y) / transform.scale;
    const angle = (-transform.rotation * Math.PI) / 180;
    return {
      x: dx * Math.cos(angle) - dy * Math.sin(angle),
      y: dx * Math.sin(angle) + dy * Math.cos(angle)
    };
  };

  const snapTolerance = SNAP_TOLERANCE_PX / scale;

  const fromShape = (point: Point): Point => {
    const angle = (transform.rotation * Math.PI) / 180;
    const cos = Math.cos(angle) * transform.scale;
    const sin = Math.sin(angle) * transform.scale;
    const position = {
      x: transform.x + point.x * cos - point.y * sin,
      y: transform.y + point.x * sin + point.y * cos
    };
    return parentMatrix ? applyAffine(parentMatrix, position) : position;
  };

  const offsetToDoc = (offset: Point): Point => {
    const angle = (transform.rotation * Math.PI) / 180;
    const cos = Math.cos(angle) * transform.scale;
    const sin = Math.sin(angle) * transform.scale;
    const moved = { x: offset.x * cos - offset.y * sin, y: offset.x * sin + offset.y * cos };
    return parentMatrix ? { x: parentMatrix.a * moved.x + parentMatrix.c * moved.y, y: parentMatrix.b * moved.x + parentMatrix.d * moved.y } : moved;
  };

  const offsetToShape = (offset: Point): Point => {
    const inverse = parentMatrix && inverseAffine(parentMatrix);
    if (inverse) offset = { x: inverse.a * offset.x + inverse.c * offset.y, y: inverse.b * offset.x + inverse.d * offset.y };
    const angle = (-transform.rotation * Math.PI) / 180;
    const cos = Math.cos(angle) / transform.scale;
    const sin = Math.sin(angle) / transform.scale;
    return { x: offset.x * cos - offset.y * sin, y: offset.x * sin + offset.y * cos };
  };

  const snapTargetsFor = (moving: number[]): SnapTargets => {
    const boxes: Bounds[] = [];
    for (const item of leafLayers(current?.layers ?? [])) {
      item.shapes.forEach((shape, index) => {
        if (item.id === layer.id && moving.includes(index)) {
          return;
        }
        boxes.push(mapBounds(shapeBounds(shape), item.transform, item.parentMatrix));
      });
    }
    return collectTargets(
      { width: doc.width, height: doc.height, x: originX, y: originY },
      { enabled: view.grid, size: view.gridSize },
      boxes
    );
  };

  const snapAt = (point: Point, moving: number[]): Point => {
    const snapped = snapPoint(point, snapTargetsFor(moving), snapTolerance);
    setSnapLines({ x: snapped.x, y: snapped.y });
    return snapped.point;
  };

  const snapDrawPoint = (point: Point): Point => (view.snap ? snapAt(point, []) : point);

  const snapHandlePoint = (point: Point, moving: number[]): Point => {
    if (!view.snap) {
      return point;
    }
    return toShape(snapAt(fromShape(point), moving));
  };

  const commitPen = (closed: boolean) => {
    const nodes = penRef.current;
    penRef.current = [];
    setPenNodes([]);
    setPenHover(null);
    if (nodes.length >= 2) {
      actions.draw({
        kind: "Path",
        nodes,
        closed,
        fill: tab.fill,
        stroke: tab.stroke,
        width: tab.strokeWidth
      });
    }
  };
  commitRef.current = commitPen;

  const activeShapes =
    findLayer(current?.layers ?? [], layer.id)?.shapes ?? [];
  const selectedShape =
    tab.selected.length === 1 ? activeShapes[tab.selected[0]] : undefined;
  const selectionBounds = selectedBounds ?? unionBounds(activeShapes, tab.selected);
  const pivotPoint: Point =
    tab.pivot ??
    (selectionBounds
      ? { x: selectionBounds.x + selectionBounds.w / 2, y: selectionBounds.y + selectionBounds.h / 2 }
      : { x: 0, y: 0 });
  const nodePath: PathShape | null =
    tab.tool === "node" && selectedShape?.kind === "Path"
      ? nodePreview ?? selectedShape
      : null;
  const activeNode =
    nodePath && tab.selectedNode !== null
      ? nodePath.nodes[tab.selectedNode] ?? null
      : null;
  const widthPath = tab.tool === "width" ? nodePreview ?? editableStroke(selectedShape) : null;
  const widthMarkers = widthPath?.strokeStyle?.widths.length ? widthPath.strokeStyle.widths : [0, .5, 1].map(position => ({ position, left: .5, right: .5, corner: false }));
  const rigIndex =
    tab.tool === "figure"
      ? tab.selected.find((index) => activeShapes[index]?.kind === "Figure") ?? null
      : null;
  const rigShape = rigIndex === null ? undefined : activeShapes[rigIndex];
  const rig =
    posePreview && posePreview.index === rigIndex
      ? posePreview.figure
      : rigShape?.kind === "Figure"
        ? rigShape.figure
        : null;

  const JOINT_TOLERANCE_PX = 7;

  function nearestJoint(figure: Figure, local: Point): number | null {
    const tolerance = JOINT_TOLERANCE_PX / scale;
    let best: number | null = null;
    let bestDistance = tolerance;
    const places = figurePlaces(figure);
    for (let index = 0; index < places.length; index += 1) {
      const distance = Math.hypot(local.x - places[index].tip.x, local.y - places[index].tip.y);
      if (distance <= bestDistance) {
        bestDistance = distance;
        best = index;
      }
    }
    return best;
  }

  const startPose = (index: number, bone: number, figure: Figure, event: ReactPointerEvent) => {
    dragRef.current = {
      mode: "pose",
      start: { x: 0, y: 0 },
      clientStart: { x: event.clientX, y: event.clientY },
      panStart: pan,
      origin: transform,
      shape: index,
      bone,
      figure
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  };

  const onJointDown = (
    index: number,
    bone: number,
    figure: Figure,
    event: ReactPointerEvent
  ) => {
    event.stopPropagation();
    if (layer.locked) {
      toast.error(t("editor.layerLocked"));
      return;
    }
    setTab({
      selected: tab.selected.includes(index)
        ? tab.selected
        : [...tab.selected, index].sort((a, b) => a - b),
      selectedBone: bone,
      pivot: null,
      selectedNode: null
    });
    startPose(index, bone, figure, event);
  };

  const onAnchorDown = (index: number, event: ReactPointerEvent) => {
    event.stopPropagation();
    if (!nodePath) {
      return;
    }
    setTab({ selectedNode: index });
    if (layer.locked) {
      toast.error(t("editor.layerLocked"));
      return;
    }
    dragRef.current = {
      mode: "anchor",
      start: toShape(toDoc(event.clientX, event.clientY)),
      clientStart: { x: event.clientX, y: event.clientY },
      panStart: pan,
      origin: transform,
      nodeIndex: index,
      path: nodePath
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  };

  const onHandleDown = (side: "in" | "out", event: ReactPointerEvent) => {
    event.stopPropagation();
    if (!nodePath || tab.selectedNode === null) {
      return;
    }
    if (layer.locked) {
      toast.error(t("editor.layerLocked"));
      return;
    }
    dragRef.current = {
      mode: "handle",
      start: toShape(toDoc(event.clientX, event.clientY)),
      clientStart: { x: event.clientX, y: event.clientY },
      panStart: pan,
      origin: transform,
      nodeIndex: tab.selectedNode,
      handle: side,
      path: nodePath
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  };

  const startSelMove = (point: Point, indices: number[], event: ReactPointerEvent) => {
    dragRef.current = {
      mode: "selmove",
      start: point,
      clientStart: { x: event.clientX, y: event.clientY },
      panStart: pan,
      origin: transform,
      indices,
      pivot: pivotPoint
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  };

  const commitWidth = (index: number, path: PathShape) => {
    const pending = { index, path };
    pendingWidthRef.current = pending;
    widthPreviewRef.current = path;
    setNodePreview(path);
    void actions.replaceShape(index, path).then(ok => {
      if (!ok && pendingWidthRef.current === pending) {
        pendingWidthRef.current = null; widthPreviewRef.current = null; setNodePreview(null);
      }
    });
  };

  const startWidth = (index: number, shape: Shape, event: ReactPointerEvent, position?: number, side?: "left" | "right" | "center") => {
    event.stopPropagation();
    if (event.button !== 0 || pendingWidthRef.current) return;
    actions.select(index);
    if (layer.locked) { toast.error(t("editor.layerLocked")); return; }
    const path = editableStroke(shape);
    if (!path) return;
    const point = toShape(toDoc(event.clientX, event.clientY));
    const nearest = position === undefined ? strokeNearest(path, point) : { position };
    if (!nearest) return;
    if ("distance" in nearest) {
      const frame = strokeFrame(path, nearest.position);
      const style = path.strokeStyle ?? defaultStrokeStyle();
      const reach = path.width * Math.max(strokeWidthAt(style.widths, nearest.position, true), strokeWidthAt(style.widths, nearest.position, false));
      const join = style.join === "miter" ? style.miterLimit : style.cap === "square" ? Math.SQRT2 : 1;
      if (!frame || nearest.distance > reach * Math.hypot(frame.left.x, frame.left.y) * join + 8 / Math.max(.001, scale * Math.abs(transform.scale))) return;
    }
    const inserted = insertWidthMarker(path, nearest.position);
    if (!inserted) { toast.error(t("editor.widthMarkerLimit")); return; }
    setTab({ playing: false });
    (event.currentTarget as SVGElement).focus?.();
    setWidthSelection(inserted.index);
    setNodePreview(inserted.path);
    widthPreviewRef.current = inserted.path;
    dragRef.current = {
      mode: side === "center" ? "width-position" : "width", path: inserted.path, originalShape: shape,
      widthIndex: inserted.index, widthSide: side === "center" ? undefined : side, shape: index,
      pointerId: event.pointerId,
      lastClient: { x: event.clientX, y: event.clientY },
      start: point, clientStart: { x: event.clientX, y: event.clientY }, panStart: pan, origin: transform
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  };

  const onWidthKey = (index: number, side: "left" | "right" | "center", event: ReactKeyboardEvent) => {
    if (!widthPath || tab.selected.length !== 1) return;
    if (!["Delete", "Backspace", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === "Escape") { dragRef.current = null; if (!pendingWidthRef.current) { widthPreviewRef.current = null; setNodePreview(null); } return; }
    if (pendingWidthRef.current) return;
    if (dragRef.current?.mode === "width" || dragRef.current?.mode === "width-position") {
      if (event.key === "Delete" || event.key === "Backspace") { dragRef.current = null; widthPreviewRef.current = null; setNodePreview(null); }
      return;
    }
    if (layer.locked) { toast.error(t("editor.layerLocked")); return; }
    const inserted = insertWidthMarker(widthPath, widthMarkers[index].position);
    if (!inserted) return;
    const style = inserted.path.strokeStyle ?? defaultStrokeStyle();
    const widths = style.widths.map(marker => ({ ...marker }));
    if (event.key === "Delete" || event.key === "Backspace") {
      if (!widthPath.strokeStyle?.widths.length) return;
      widths.splice(inserted.index, 1); setWidthSelection(null);
    } else {
      const marker = widths[inserted.index];
      const direction = event.key === "ArrowUp" || event.key === "ArrowRight" ? 1 : -1;
      if (side === "center") marker.position = Math.max(inserted.index ? widths[inserted.index - 1].position + .000001 : 0, Math.min(inserted.index + 1 < widths.length ? widths[inserted.index + 1].position - .000001 : 1, marker.position + direction * .01));
      else {
        const value = Math.max(0, Math.min(32, marker[side] + direction * .05));
        marker[side] = value;
        if (!event.altKey) marker[side === "left" ? "right" : "left"] = value;
      }
      setWidthSelection(inserted.index);
    }
    const removing = event.key === "Delete" || event.key === "Backspace";
    commitWidth(tab.selected[0], removing ? { ...inserted.path, strokeStyle: { ...style, widths } } : replaceWidthMarker(inserted.path, inserted.index, widths[inserted.index]));
  };

  const onShapeDown = (index: number, shape: Shape, event: ReactPointerEvent) => {
    if (tab.tool === "width") { startWidth(index, shape, event); return; }
    if (tab.tool === "node") {
      actions.select(index);
      if (layer.locked) {
        toast.error(t("editor.layerLocked"));
      }
      return;
    }
    if (tab.tool === "select") {
      if (event.shiftKey) {
        actions.toggleSelect(index);
        return;
      }
      const indices = tab.selected.includes(index) ? tab.selected : [index];
      if (!tab.selected.includes(index)) {
        actions.select(index);
      }
      if (layer.locked) {
        toast.error(t("editor.layerLocked"));
        return;
      }
      startSelMove(toShape(toDoc(event.clientX, event.clientY)), indices, event);
      return;
    }
    if (layer.locked && tab.tool !== "eyedropper") {
      toast.error(t("editor.layerLocked"));
      return;
    }
    if (tab.tool === "figure") {
      const local = toShape(toDoc(event.clientX, event.clientY));
      if (shape.kind !== "Figure") {
        actions.toggleSelect(index);
        return;
      }
      const bone = nearestJoint(shape.figure, local);
      setTab({
        selected: [index],
        selectedBone: bone ?? 0,
        pivot: null,
        selectedNode: null
      });
      if (bone !== null) {
        startPose(index, bone, shape.figure, event);
      }
      return;
    }
    if (tab.tool === "fill") {
      actions.paintShape(index, tab.fill);
      return;
    }
    if (tab.tool === "eyedropper" && shape.kind !== "Bitmap") {
      setTab(sampleColor(shape));
      return;
    }
    if (shape.kind === "Text") {
      actions.select(index);
    }
  };

  const onBoxDown = (event: ReactPointerEvent) => {
    event.stopPropagation();
    const point = toShape(toDoc(event.clientX, event.clientY));
    if (event.shiftKey) {
      for (let index = activeShapes.length - 1; index >= 0; index -= 1) {
        const shape = activeShapes[index];
        if (!shape) {
          continue;
        }
        const box = shapeBounds(shape);
        if (
          point.x >= box.x &&
          point.x <= box.x + box.w &&
          point.y >= box.y &&
          point.y <= box.y + box.h
        ) {
          actions.toggleSelect(index);
          return;
        }
      }
      return;
    }
    if (layer.locked) {
      toast.error(t("editor.layerLocked"));
      return;
    }
    startSelMove(point, tab.selected, event);
  };

  const onCornerDown = (event: ReactPointerEvent) => {
    event.stopPropagation();
    if (layer.locked) {
      toast.error(t("editor.layerLocked"));
      return;
    }
    dragRef.current = {
      mode: "scale",
      start: toShape(toDoc(event.clientX, event.clientY)),
      clientStart: { x: event.clientX, y: event.clientY },
      panStart: pan,
      origin: transform,
      indices: tab.selected,
      pivot: pivotPoint
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  };

  const onEdgeDown = (edge: "n" | "e" | "s" | "w", event: ReactPointerEvent) => {
    event.stopPropagation();
    if (layer.locked) {
      toast.error(t("editor.layerLocked"));
      return;
    }
    if (!selectionBounds) {
      return;
    }
    const box = selectionBounds;
    const anchors = {
      n: { x: box.x + box.w / 2, y: box.y + box.h },
      s: { x: box.x + box.w / 2, y: box.y },
      e: { x: box.x, y: box.y + box.h / 2 },
      w: { x: box.x + box.w, y: box.y + box.h / 2 }
    };
    dragRef.current = {
      mode: "scale",
      start: toShape(toDoc(event.clientX, event.clientY)),
      clientStart: { x: event.clientX, y: event.clientY },
      panStart: pan,
      origin: transform,
      indices: tab.selected,
      pivot: anchors[edge],
      axis: edge === "n" || edge === "s" ? "y" : "x"
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  };

  const onRotateDown = (event: ReactPointerEvent) => {
    event.stopPropagation();
    if (layer.locked) {
      toast.error(t("editor.layerLocked"));
      return;
    }
    const point = toShape(toDoc(event.clientX, event.clientY));
    dragRef.current = {
      mode: "rotate",
      start: point,
      clientStart: { x: event.clientX, y: event.clientY },
      panStart: pan,
      origin: transform,
      indices: tab.selected,
      pivot: pivotPoint,
      angle: Math.atan2(point.y - pivotPoint.y, point.x - pivotPoint.x)
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  };

  const onPivotDown = (event: ReactPointerEvent) => {
    event.stopPropagation();
    dragRef.current = {
      mode: "pivot",
      start: toShape(toDoc(event.clientX, event.clientY)),
      clientStart: { x: event.clientX, y: event.clientY },
      panStart: pan,
      origin: transform,
      indices: tab.selected,
      pivot: pivotPoint
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  };

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (inkPointer.current !== null) return;
    if (event.button === 1) {
      dragRef.current = {
        mode: "pan",
        start: { x: 0, y: 0 },
        clientStart: { x: event.clientX, y: event.clientY },
        panStart: pan,
        origin: identityTransform
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }
    if (event.button !== 0) {
      return;
    }
    if (tab.tool === "select") {
      const point = toShape(toDoc(event.clientX, event.clientY));
      dragRef.current = {
        mode: "marquee",
        start: point,
        clientStart: { x: event.clientX, y: event.clientY },
        panStart: pan,
        origin: identityTransform
      };
      setMarquee({ x: point.x, y: point.y, w: 0, h: 0 });
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }
    if (tab.tool === "node" || tab.tool === "width") {
      actions.select(null);
      setNodePreview(null);
      setWidthSelection(null);
      widthPreviewRef.current = null;
      pendingWidthRef.current = null;
      return;
    }
    if (tab.tool === "fill" || tab.tool === "eyedropper") {
      return;
    }
    if (layer.locked) {
      toast.error(t("editor.layerLocked"));
      return;
    }
    setTab({ playing: false });
    const point = toDoc(event.clientX, event.clientY);
    if (tab.tool === "figure") {
      const local = toShape(point);
      actions.drawFigure(local.x, local.y);
      return;
    }
    if (tab.tool === "text") {
      const count = heldKey(layer, tab.frame)?.shapes.length ?? 0;
      actions.draw({
        kind: "Text",
        x: point.x,
        y: point.y,
        text: t("editor.textDefault"),
        size: tab.fontSize,
        family: tab.fontFamily,
        color: tab.stroke,
        spacing: 0,
        leading: TEXT_LEADING,
        align: "left"
      });
      actions.select(count);
      return;
    }
    if (tab.tool === "pen") {
      const placed = toShape(snapDrawPoint(point));
      const nodes = penRef.current;
      const first = nodes[0];
      if (
        nodes.length >= 3 &&
        first &&
        Math.hypot(placed.x - first.point.x, placed.y - first.point.y) <= 5
      ) {
        commitPen(true);
        return;
      }
      inkPointer.current = event.pointerId;
      const next = [...nodes, { point: placed, handle_in: null, handle_out: null }];
      penRef.current = next;
      setPenNodes(next);
      dragRef.current = {
        mode: "pen",
        start: placed,
        clientStart: point,
        panStart: pan,
        origin: identityTransform
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }
    if (erasing) {
      eraseRef.current = [point];
      dragRef.current = {
        mode: "erase",
        start: point,
        clientStart: point,
        panStart: pan,
        origin: identityTransform
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }
    inkPointer.current = event.pointerId;
    const start = toShape(SNAP_DRAW_TOOLS.includes(tab.tool) ? snapDrawPoint(point) : point);
    dragRef.current = {
      mode: "draw",
      start,
      clientStart: point,
      panStart: pan,
      origin: identityTransform
    };
    setDraft(makeShape(tab.tool, start, start, tab));
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (inkPointer.current !== null && inkPointer.current !== event.pointerId) return;
    const point = toDoc(event.clientX, event.clientY);
    if (erasing) {
      setHover(point);
    }
    if (tab.tool === "pen" && penRef.current.length > 0) {
      setPenHover(toShape(point));
    }
    const drag = dragRef.current;
    if (!drag) {
      return;
    }
    if ((drag.mode === "width" || drag.mode === "width-position") && drag.path && drag.widthIndex !== undefined) {
      if (drag.pointerId !== event.pointerId) return;
      drag.lastClient = { x: event.clientX, y: event.clientY };
      const path = drag.path;
      const style = path.strokeStyle ?? defaultStrokeStyle();
      const marker = style.widths[drag.widthIndex];
      if (!marker) return;
      const local = toShape(point);
      let updated = { ...marker };
      if (drag.mode === "width-position") {
        const nearest = strokeNearest(path, local);
        if (!nearest) return;
        updated.position = Math.max(drag.widthIndex ? style.widths[drag.widthIndex - 1].position + .000001 : 0, Math.min(drag.widthIndex + 1 < style.widths.length ? style.widths[drag.widthIndex + 1].position - .000001 : 1, nearest.position));
      } else {
        const frame = strokeFrame(path, marker.position);
        if (!frame) return;
        const projected = ((local.x - frame.point.x) * frame.left.x + (local.y - frame.point.y) * frame.left.y) / (frame.left.x * frame.left.x + frame.left.y * frame.left.y);
        const side = drag.widthSide ?? (projected >= 0 ? "left" : "right");
        const value = Math.max(0, Math.min(32, (side === "left" ? projected : -projected) / path.width));
        updated = { ...updated, [side]: value };
        if (!event.altKey) updated[side === "left" ? "right" : "left"] = value;
      }
      const preview = replaceWidthMarker(path, drag.widthIndex, updated);
      widthPreviewRef.current = preview;
      setNodePreview(preview);
      return;
    }
    if (drag.mode === "pan") {
      setPan({
        x: drag.panStart.x + event.clientX - drag.clientStart.x,
        y: drag.panStart.y + event.clientY - drag.clientStart.y
      });
      return;
    }
    if (drag.mode === "erase") {
      eraseRef.current = [...eraseRef.current, point];
      return;
    }
    if (drag.mode === "marquee") {
      const local = toShape(point);
      setMarquee({
        x: Math.min(drag.start.x, local.x),
        y: Math.min(drag.start.y, local.y),
        w: Math.abs(local.x - drag.start.x),
        h: Math.abs(local.y - drag.start.y)
      });
      return;
    }
    if (drag.mode === "pivot") {
      setTab({ pivot: toShape(point) });
      return;
    }
    if (drag.mode === "selmove" || drag.mode === "scale" || drag.mode === "rotate") {
      const pivot = drag.pivot ?? pivotPoint;
      const indices = drag.indices ?? tab.selected;
      const local =
        drag.mode === "scale" ? snapHandlePoint(toShape(point), indices) : toShape(point);
      if (drag.mode === "selmove") {
        let dx = local.x - drag.start.x;
        let dy = local.y - drag.start.y;
        if (view.snap) {
          const box = unionBounds(activeShapes, indices);
          if (box) {
            const snapped = snapDelta(
              mapBounds(box, transform, parentMatrix),
              offsetToDoc({ x: dx, y: dy }),
              snapTargetsFor(indices),
              snapTolerance
            );
            setSnapLines({ x: snapped.x, y: snapped.y });
            const shifted = offsetToShape({ x: snapped.dx, y: snapped.dy });
            dx = shifted.x;
            dy = shifted.y;
          }
        }
        setSelPreview(
          dx === 0 && dy === 0 ? null : { indices, pivot, dx, dy, sx: 1, sy: 1, rotation: 0 }
        );
        return;
      }
      if (drag.mode === "scale") {
        const axis = drag.axis;
        const startX = drag.start.x - pivot.x;
        const startY = drag.start.y - pivot.y;
        let sx =
          axis !== "y" && Math.abs(startX) > 0.001
            ? Math.max(0.01, (local.x - pivot.x) / startX)
            : 1;
        let sy =
          axis !== "x" && Math.abs(startY) > 0.001
            ? Math.max(0.01, (local.y - pivot.y) / startY)
            : 1;
        if (event.shiftKey && !axis) {
          const locked = Math.abs(sx - 1) >= Math.abs(sy - 1) ? sx : sy;
          sx = locked;
          sy = locked;
        }
        setSelPreview({ indices, pivot, dx: 0, dy: 0, sx, sy, rotation: 0 });
        return;
      }
      const angle =
        ((Math.atan2(local.y - pivot.y, local.x - pivot.x) - (drag.angle ?? 0)) * 180) /
        Math.PI;
      setSelPreview({ indices, pivot, dx: 0, dy: 0, sx: 1, sy: 1, rotation: angle });
      return;
    }
    if (drag.mode === "pose" && drag.figure) {
      const bone = drag.bone ?? 0;
      const target = toShape(point);
      const posed = isLeafBone(drag.figure, bone)
        ? reachFigure(drag.figure, bone, target)
        : swingFigure(drag.figure, bone, target);
      setPosePreview(posed ? { index: drag.shape ?? 0, figure: posed } : null);
      return;
    }
    if (drag.mode === "pen") {
      const local = toShape(point);
      if (Math.hypot(local.x - drag.start.x, local.y - drag.start.y) > 2) {
        const nodes = penRef.current;
        const index = nodes.length - 1;
        const node = nodes[index];
        if (node) {
          const next = nodes.map((item, position) =>
            position === index
              ? {
                  ...item,
                  handle_out: local,
                  handle_in: {
                    x: 2 * item.point.x - local.x,
                    y: 2 * item.point.y - local.y
                  }
                }
              : item
          );
          penRef.current = next;
          setPenNodes(next);
        }
      }
      return;
    }
    const { path, nodeIndex } = drag;
    if ((drag.mode === "anchor" || drag.mode === "handle") && path && nodeIndex !== undefined) {
      const local = toShape(point);
      if (drag.mode === "anchor") {
        const dx = local.x - drag.start.x;
        const dy = local.y - drag.start.y;
        const nodes = path.nodes.map((node, index) =>
          index === nodeIndex
            ? {
                point: { x: node.point.x + dx, y: node.point.y + dy },
                handle_in: node.handle_in
                  ? { x: node.handle_in.x + dx, y: node.handle_in.y + dy }
                  : null,
                handle_out: node.handle_out
                  ? { x: node.handle_out.x + dx, y: node.handle_out.y + dy }
                  : null
              }
            : node
        );
        setNodePreview({ ...path, nodes });
        return;
      }
      const node = path.nodes[nodeIndex];
      const mirror = { x: 2 * node.point.x - local.x, y: 2 * node.point.y - local.y };
      const updated: PathNode =
        drag.handle === "in"
          ? { ...node, handle_in: local, handle_out: event.altKey ? node.handle_out : mirror }
          : { ...node, handle_out: local, handle_in: event.altKey ? node.handle_in : mirror };
      setNodePreview({
        ...path,
        nodes: path.nodes.map((item, index) => (index === nodeIndex ? updated : item))
      });
      return;
    }
    const end = toShape(SNAP_DRAW_TOOLS.includes(tab.tool) ? snapDrawPoint(point) : point);
    setDraft((prev) => {
      if ((tab.tool === "pencil" || tab.tool === "brush") && prev && prev.kind === "Stroke") {
        const last = prev.points[prev.points.length - 1];
        const follow = 1 / (1 + tab.stabilization / 12);
        const sample = tab.tool === "brush" && tab.stabilize
          ? { x: last.x + (end.x - last.x) * follow, y: last.y + (end.y - last.y) * follow }
          : end;
        return { ...prev, points: [...prev.points, sample] };
      }
      return makeShape(tab.tool, drag.start, end, tab);
    });
  };

  const onPointerUp = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (inkPointer.current !== null && inkPointer.current !== event.pointerId) return;
    if ((dragRef.current?.mode === "width" || dragRef.current?.mode === "width-position") && dragRef.current.pointerId !== event.pointerId) return;
    if ((dragRef.current?.mode === "width" || dragRef.current?.mode === "width-position") && event.type === "pointerup" &&
      Math.hypot(event.clientX - (dragRef.current.lastClient ?? dragRef.current.clientStart).x, event.clientY - (dragRef.current.lastClient ?? dragRef.current.clientStart).y) > .001) onPointerMove(event);
    inkPointer.current = null;
    const drag = dragRef.current;
    dragRef.current = null;
    setSnapLines(NO_SNAP_LINES);
    if (!drag) {
      return;
    }
    if (drag.mode === "width" || drag.mode === "width-position") {
      const next = widthPreviewRef.current;
      if (next && drag.shape !== undefined && JSON.stringify(next) !== JSON.stringify(drag.originalShape)) commitWidth(drag.shape, next);
      else { widthPreviewRef.current = null; setNodePreview(null); }
      return;
    }
    if (drag.mode === "erase") {
      const path = eraseRef.current;
      eraseRef.current = [];
      actions.erase(path);
      return;
    }
    if (drag.mode === "draw" && draft) {
      const stroke = tab.tool === "brush" && tab.stabilize && draft.kind === "Stroke" &&
        event.type === "pointerup" && draft.points.length > 1
        ? { ...draft, points: [...draft.points, toShape(toDoc(event.clientX, event.clientY))] }
        : draft;
      const shape = finishDraft(stroke, tab);
      setDraft(null);
      if (isWorthwhile(shape)) {
        actions.draw(shape);
      }
      return;
    }
    if (drag.mode === "marquee") {
      const rect = marquee;
      setMarquee(null);
      if (!rect) {
        return;
      }
      if (rect.w === 0 && rect.h === 0) {
        actions.selectMany([]);
        return;
      }
      const hits: number[] = [];
      activeShapes.forEach((shape, index) => {
        const box = shapeBounds(shape);
        if (
          box.x < rect.x + rect.w &&
          box.x + box.w > rect.x &&
          box.y < rect.y + rect.h &&
          box.y + box.h > rect.y
        ) {
          hits.push(index);
        }
      });
      actions.selectMany(hits);
      return;
    }
    if (drag.mode === "pivot") {
      return;
    }
    if (drag.mode === "pose") {
      const preview = posePreview;
      setPosePreview(null);
      if (preview && preview.index === drag.shape && drag.bone !== undefined) {
        const place = figurePlaces(preview.figure)[drag.bone];
        if (place) {
          if (drag.figure && isLeafBone(drag.figure, drag.bone)) {
            actions.reachFigure(preview.index, drag.bone, place.tip);
          } else {
            actions.poseFigure(preview.index, drag.bone, place.tip);
          }
        }
      }
      return;
    }
    if (
      (drag.mode === "selmove" || drag.mode === "scale" || drag.mode === "rotate") &&
      selPreview
    ) {
      const next = selPreview;
      setSelPreview(null);
      actions.transformShapes(next.pivot, next.dx, next.dy, next.sx, next.sy, next.rotation);
      return;
    }
    if (
      (drag.mode === "anchor" || drag.mode === "handle") &&
      nodePreview &&
      tab.selected.length === 1
    ) {
      const next = nodePreview;
      setNodePreview(null);
      actions.replaceShape(tab.selected[0], next);
    }
  };

  const renderLayers = (evaluated: EvalLayer[], faded: boolean) =>
    [...evaluated].reverse().map((item) => {
      if (item.folder) {
        return (
          <g key={item.id} data-folder="true" opacity={faded ? view.onionOpacity : 1}>
            <LayerContent
              evaluated={item}
              transform={item.transform}
              interactive={false}
              cursor={shapeCursor}
              selected={[]}
              onDown={() => undefined}
            >
              {renderLayers(item.children, faded)}
            </LayerContent>
          </g>
        );
      }
      const isActive = item.id === layer.id;
      const strokeMatrix = layerShapeMatrix(item.transform, item.parentMatrix);
      const previewing = isActive && !faded && selPreview !== null;
      const pathed =
        isActive && !faded && nodePreview && tab.selected.length === 1
          ? {
              ...item,
              shapes: item.shapes.map((shape, index) =>
                index === tab.selected[0] ? nodePreview : shape
              )
            }
          : item;
      const content =
        isActive && !faded && posePreview
          ? {
              ...pathed,
              shapes: pathed.shapes.map((shape, index) =>
                index === posePreview.index && shape.kind === "Figure"
                  ? { kind: "Figure" as const, figure: posePreview.figure }
                  : shape
              )
            }
          : pathed;
      const shownShapes = previewing
        ? content.shapes.filter((_, index) => !selPreview.indices.includes(index))
        : content.shapes;
      const matrix = selPreview
        ? affineFrom(
            selPreview.pivot,
            selPreview.dx,
            selPreview.dy,
            selPreview.sx,
            selPreview.sy,
            selPreview.rotation
          )
        : null;
      return (
        <g key={item.id} opacity={faded ? view.onionOpacity : 1}>
          <LayerContent
            evaluated={{ ...content, shapes: shownShapes }}
            transform={item.transform}
            interactive={!faded && isActive && PICK_TOOLS.includes(tab.tool) && !previewing}
            cursor={shapeCursor}
            selected={tab.selected}
            onDown={(index, event) =>
              onShapeDown(index, item.shapes[index], event)
            }
            onEdit={(index) => {
              const source = heldKey(layer, frame)?.shapes[index];
              if (tab.tool === "select" && source?.kind === "Instance") actions.editSymbol(source.symbol);
            }}
          >
            {!faded && pendingInk.filter((entry) => entry.docId === doc.id &&
              entry.sceneId === tab.sceneId && entry.layerId === item.id && entry.frame === frame
            ).map((entry, index) => (
              <ShapeNode key={index} shape={entry.shape} uid={`ink-${index}`}
                interactive={false} cursor={shapeCursor} selected={false} onDown={() => undefined} strokeMatrix={strokeMatrix} />
            ))}
            {isActive && !faded && shown && (
              <ShapeNode shape={shown} uid="draft" interactive={false} cursor={shapeCursor}
                selected={false} onDown={() => undefined} strokeMatrix={strokeMatrix} />
            )}
            {isActive && !faded && tab.tool === "pen" && penNodes.length > 0 && (
              <g pointerEvents="none">
                <ShapeNode
                  shape={{
                    kind: "Path",
                    nodes: penNodes,
                    closed: false,
                    fill: tab.fill,
                    stroke: tab.stroke,
                    width: tab.strokeWidth
                  }}
                  uid="pen"
                  strokeMatrix={strokeMatrix}
                  interactive={false}
                  cursor="crosshair"
                  selected={false}
                  onDown={() => undefined}
                />
                {penNodes.map((node, index) => (
                  <rect
                    key={index}
                    x={node.point.x - 3}
                    y={node.point.y - 3}
                    width={6}
                    height={6}
                    fill="#3b82f6"
                  />
                ))}
                {penHover && (
                  <line
                    data-pen-preview
                    x1={penNodes[penNodes.length - 1].point.x}
                    y1={penNodes[penNodes.length - 1].point.y}
                    x2={penHover.x}
                    y2={penHover.y}
                    stroke="#3b82f6"
                    strokeWidth={1}
                    strokeDasharray="4 3"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
              </g>
            )}
          </LayerContent>
          {previewing && matrix && (
            <g
              transform={layerSvgTransform(item.transform, item.parentMatrix)}
            >
              <g
                transform={`matrix(${matrix.a} ${matrix.b} ${matrix.c} ${matrix.d} ${matrix.e} ${matrix.f})`}
              >
                {selPreview.indices.map((index) => {
                  const shape = item.shapes[index];
                  return shape ? (
                    <ShapeNode
                      key={index}
                      shape={shape}
                      strokeMatrix={composeAffine(strokeMatrix, matrix)}
                      uid={`sel-${index}`}
                      interactive={false}
                      cursor={shapeCursor}
                      selected={false}
                      onDown={() => undefined}
                    />
                  ) : null;
                })}
              </g>
            </g>
          )}
        </g>
      );
    });

  const shown = draft ? finishDraft(draft, tab) : null;

  const stageLeft = (host.width - doc.width * scale) / 2 + pan.x;
  const stageTop = (host.height - doc.height * scale) / 2 + pan.y;

  return (
    <div
      ref={hostRef}
      className="relative min-h-0 flex-1 overflow-hidden"
      style={{ backgroundColor: view.backdrop }}
    >
      {view.rulers && (
        <>
          <RulerStrip
            dimension={doc.width}
            origin={originX}
            scale={scale}
            vertical={false}
            background={view.backdrop}
            left={stageLeft}
            top={stageTop - RULER_SIZE}
          />
          <RulerStrip
            dimension={doc.height}
            origin={originY}
            scale={scale}
            vertical
            background={view.backdrop}
            left={stageLeft - RULER_SIZE}
            top={stageTop}
          />
        </>
      )}
      <div
        className="absolute inset-0 flex items-center justify-center"
        style={{ transform: `translate(${pan.x}px, ${pan.y}px)` }}
      >
        <svg
          ref={svgRef}
          width={doc.width * scale}
          height={doc.height * scale}
          viewBox={`${originX} ${originY} ${doc.width} ${doc.height}`}
          className="border border-border"
          style={{ cursor, touchAction: "none", overflow: symbolEditing ? "visible" : undefined }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onLostPointerCapture={(event) => {
            if ((dragRef.current?.mode === "width" || dragRef.current?.mode === "width-position") && dragRef.current.pointerId === event.pointerId) {
              dragRef.current = null; widthPreviewRef.current = null; setNodePreview(null);
            } else if (inkPointer.current === event.pointerId) {
              inkPointer.current = null;
              dragRef.current = null;
              setDraft(null);
            }
          }}
          onPointerCancel={(event) => {
            if (dragRef.current?.mode === "width" || dragRef.current?.mode === "width-position") {
              if (dragRef.current.pointerId === event.pointerId) { dragRef.current = null; widthPreviewRef.current = null; setNodePreview(null); }
            } else if (inkPointer.current === event.pointerId) {
              inkPointer.current = null;
              dragRef.current = null;
              setDraft(null);
            } else if (inkPointer.current === null) {
              onPointerUp(event);
            }
          }}
          onPointerLeave={() => {
            setHover(null);
            setPenHover(null);
          }}
          onDoubleClick={() => {
            if (tab.tool === "pen") {
              commitPen(false);
            }
          }}
        >
          {(view.grid || view.checkerboard) && (
            <defs>
              {view.checkerboard && (
                <pattern
                  id="stickmate-transparency"
                  width={16}
                  height={16}
                  patternUnits="userSpaceOnUse"
                >
                  <rect width={16} height={16} fill="#ffffff" />
                  <rect width={8} height={8} fill="#cbd5e1" />
                  <rect x={8} y={8} width={8} height={8} fill="#cbd5e1" />
                </pattern>
              )}
              {view.grid && (
                <pattern
                  id="stickmate-grid"
                  width={view.gridSize}
                  height={view.gridSize}
                  patternUnits="userSpaceOnUse"
                >
                  <path
                    d={`M ${view.gridSize} 0 L 0 0 0 ${view.gridSize}`}
                    fill="none"
                    stroke="#64748b"
                    strokeOpacity={0.45}
                    strokeWidth={1}
                  />
                </pattern>
              )}
            </defs>
          )}
          <rect
            data-stage
            x={originX}
            y={originY}
            width={doc.width}
            height={doc.height}
            fill={view.checkerboard ? "url(#stickmate-transparency)" : doc.background}
          />
          {view.grid && (
            <rect
              data-view-grid
              x={originX}
              y={originY}
              width={doc.width}
              height={doc.height}
              fill="url(#stickmate-grid)"
              pointerEvents="none"
            />
          )}
          {symbolEditing && <path data-symbol-origin d="M -8 0 H 8 M 0 -8 V 8" fill="none" stroke="#64748b" strokeWidth={1 / scale} pointerEvents="none" />}
          {onion.map((item) => (
            <g key={item.frame} data-onion-mode={view.onionMode} data-onion-direction={item.frame < frame ? "past" : "future"} pointerEvents="none">
              {renderLayers(item.layers, true)}
            </g>
          ))}
          {current && renderLayers(current.layers, false)}
          {rig && rigIndex !== null && (
            <g
              transform={layerSvgTransform(transform, parentMatrix)}
            >
              {figurePlaces(rig).map((place, index) => (
                <circle
                  key={index}
                  data-figure-joint={index}
                  cx={place.tip.x}
                  cy={place.tip.y}
                  r={JOINT_TOLERANCE_PX}
                  fill={index === tab.selectedBone ? "#3b82f6" : "#ffffff"}
                  fillOpacity={index === tab.selectedBone ? 1 : 0.7}
                  stroke="#3b82f6"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                  style={{ cursor: "grab" }}
                  onPointerDown={(event) => onJointDown(rigIndex, index, rig, event)}
                />
              ))}
            </g>
          )}
          {tab.tool === "select" && selectionBounds && !selPreview && (
            <g
              transform={layerSvgTransform(transform, parentMatrix)}
            >
              <rect
                data-selection-box
                x={selectionBounds.x}
                y={selectionBounds.y}
                width={selectionBounds.w}
                height={selectionBounds.h}
                fill="transparent"
                stroke="#3b82f6"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
                style={{ cursor: "move" }}
                onPointerDown={onBoxDown}
              />
              {(["nw", "ne", "sw", "se"] as const).map((corner) => {
                const cx =
                  corner === "nw" || corner === "sw"
                    ? selectionBounds.x
                    : selectionBounds.x + selectionBounds.w;
                const cy =
                  corner === "nw" || corner === "ne"
                    ? selectionBounds.y
                    : selectionBounds.y + selectionBounds.h;
                return (
                  <rect
                    key={corner}
                    data-corner={corner}
                    x={cx - 4}
                    y={cy - 4}
                    width={8}
                    height={8}
                    fill="#ffffff"
                    stroke="#3b82f6"
                    strokeWidth={1}
                    vectorEffect="non-scaling-stroke"
                    style={{
                      cursor: corner === "nw" || corner === "se" ? "nwse-resize" : "nesw-resize"
                    }}
                    onPointerDown={onCornerDown}
                  />
                );
              })}
              {(["n", "s", "e", "w"] as const).map((edge) => {
                const horizontal = edge === "n" || edge === "s";
                const y = edge === "n" ? selectionBounds.y : selectionBounds.y + selectionBounds.h;
                const x = edge === "w" ? selectionBounds.x : selectionBounds.x + selectionBounds.w;
                const cx = horizontal ? selectionBounds.x + selectionBounds.w / 2 : x;
                const cy = horizontal ? y : selectionBounds.y + selectionBounds.h / 2;
                const cursor = horizontal ? "ns-resize" : "ew-resize";
                return (
                  <g key={edge}>
                    <line
                      x1={horizontal ? selectionBounds.x : x}
                      y1={horizontal ? y : selectionBounds.y}
                      x2={horizontal ? selectionBounds.x + selectionBounds.w : x}
                      y2={horizontal ? y : selectionBounds.y + selectionBounds.h}
                      stroke="transparent"
                      strokeWidth={8}
                      style={{ cursor }}
                      onPointerDown={(event) => onEdgeDown(edge, event)}
                    />
                    <rect
                      data-edge={edge}
                      x={cx - 4}
                      y={cy - 4}
                      width={8}
                      height={8}
                      fill="#ffffff"
                      stroke="#3b82f6"
                      strokeWidth={1}
                      vectorEffect="non-scaling-stroke"
                      style={{ cursor }}
                      onPointerDown={(event) => onEdgeDown(edge, event)}
                    />
                  </g>
                );
              })}
              <line
                x1={selectionBounds.x + selectionBounds.w / 2}
                y1={selectionBounds.y}
                x2={selectionBounds.x + selectionBounds.w / 2}
                y2={selectionBounds.y - 24}
                stroke="#3b82f6"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
                pointerEvents="none"
              />
              <circle
                data-rotate-handle
                cx={selectionBounds.x + selectionBounds.w / 2}
                cy={selectionBounds.y - 24}
                r={5}
                fill="#ffffff"
                stroke="#3b82f6"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
                style={{ cursor: "grab" }}
                onPointerDown={onRotateDown}
              />
              <circle
                data-pivot-handle
                cx={pivotPoint.x}
                cy={pivotPoint.y}
                r={5}
                fill="#3b82f6"
                stroke="#ffffff"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
                style={{ cursor: "move" }}
                onPointerDown={onPivotDown}
              />
            </g>
          )}
          {marquee && (
            <g
              transform={layerSvgTransform(transform, parentMatrix)}
            >
              <rect
                data-marquee
                x={marquee.x}
                y={marquee.y}
                width={marquee.w}
                height={marquee.h}
                fill="#3b82f6"
                fillOpacity={0.1}
                stroke="#3b82f6"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
                pointerEvents="none"
              />
            </g>
          )}
          {view.snap && (snapLines.x !== null || snapLines.y !== null) && (
            <g data-snap-lines pointerEvents="none">
              {snapLines.x !== null && (
                <line
                  data-snap-line="x"
                  x1={snapLines.x}
                  y1={originY}
                  x2={snapLines.x}
                  y2={originY + doc.height}
                  stroke="#f43f5e"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {snapLines.y !== null && (
                <line
                  data-snap-line="y"
                  x1={originX}
                  y1={snapLines.y}
                  x2={originX + doc.width}
                  y2={snapLines.y}
                  stroke="#f43f5e"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </g>
          )}
          {widthPath && (
            <g transform={layerSvgTransform(transform, parentMatrix)}>
              <path d={pathData(widthPath.nodes, widthPath.closed)} stroke="#3b82f6" fill="none" strokeWidth={1} strokeDasharray="3 3" vectorEffect="non-scaling-stroke" pointerEvents="none" />
              <StrokeWidthHandles shape={widthPath} selected={widthSelection} radius={4 / Math.max(.001, scale * Math.abs(transform.scale))}
                focusSide={dragRef.current?.mode === "width" ? dragRef.current.widthSide ?? "left" : dragRef.current?.mode === "width-position" ? "center" : null}
                onDown={(position, side, event) => { if (selectedShape && tab.selected.length === 1) startWidth(tab.selected[0], widthPath, event, position, side); }}
                onKey={onWidthKey} onFocus={setWidthSelection} />
            </g>
          )}
          {nodePath && (
            <g
              transform={layerSvgTransform(transform, parentMatrix)}
            >
              {nodePath.nodes.map((node, index) => (
                <rect
                  key={index}
                  data-anchor={index}
                  x={node.point.x - 4}
                  y={node.point.y - 4}
                  width={8}
                  height={8}
                  fill={tab.selectedNode === index ? "#3b82f6" : "#ffffff"}
                  stroke="#3b82f6"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                  style={{ cursor: "move" }}
                  onPointerDown={(event) => onAnchorDown(index, event)}
                />
              ))}
              {activeNode &&
                (["in", "out"] as const).map((side) => {
                  const handle = side === "in" ? activeNode.handle_in : activeNode.handle_out;
                  if (!handle) {
                    return null;
                  }
                  return (
                    <g key={side}>
                      <line
                        x1={activeNode.point.x}
                        y1={activeNode.point.y}
                        x2={handle.x}
                        y2={handle.y}
                        stroke="#3b82f6"
                        strokeWidth={1}
                        vectorEffect="non-scaling-stroke"
                        pointerEvents="none"
                      />
                      <circle
                        data-handle={side}
                        cx={handle.x}
                        cy={handle.y}
                        r={4}
                        fill="#ffffff"
                        stroke="#3b82f6"
                        strokeWidth={1}
                        vectorEffect="non-scaling-stroke"
                        style={{ cursor: "move" }}
                        onPointerDown={(event) => onHandleDown(side, event)}
                      />
                    </g>
                  );
                })}
            </g>
          )}
          {erasing && hover && (
            <circle
              cx={hover.x}
              cy={hover.y}
              r={tab.eraserWidth / 2}
              fill="none"
              stroke="#3b82f6"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
              pointerEvents="none"
            />
          )}
          {view.safeAreas && (
            <g data-view-safe pointerEvents="none">
              {[
                { ratio: 0.9, color: "#f59e0b" },
                { ratio: 0.8, color: "#22c55e" }
              ].map((ring) => (
                <rect
                  key={ring.ratio}
                  x={originX + (doc.width * (1 - ring.ratio)) / 2}
                  y={originY + (doc.height * (1 - ring.ratio)) / 2}
                  width={doc.width * ring.ratio}
                  height={doc.height * ring.ratio}
                  fill="none"
                  stroke={ring.color}
                  strokeWidth={1}
                  strokeDasharray="6 4"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
            </g>
          )}
        </svg>
      </div>
      {tab.tool === "width" && <div className="pointer-events-none absolute left-2 top-2 max-w-sm border border-border bg-background px-2 py-1 text-xs text-muted-foreground">{t("editor.widthHint")}</div>}
      <div className="pointer-events-none absolute bottom-2 left-2 flex items-center gap-2 border border-border bg-background px-2 py-1 text-xs text-muted-foreground">
        <span>
          {doc.width} × {doc.height}
        </span>
        <span>{Math.round(scale * 100)}%</span>
      </div>
      <div className="absolute bottom-2 right-2 flex items-center border border-border bg-background">
        <button
          type="button"
          title={t("command.zoomOut")}
          className="flex h-7 w-7 items-center justify-center hover:bg-accent"
          onClick={() => actions.zoomBy(0.8)}
        >
          <ZoomOut className="h-4 w-4" />
        </button>
        <button
          type="button"
          title={t("command.zoomFit")}
          className="flex h-7 w-7 items-center justify-center border-x border-border hover:bg-accent"
          onClick={() => {
            actions.zoomFit();
            setPan({ x: 0, y: 0 });
          }}
        >
          <Frame className="h-4 w-4" />
        </button>
        <button
          type="button"
          title={t("command.zoomIn")}
          className="flex h-7 w-7 items-center justify-center hover:bg-accent"
          onClick={() => actions.zoomBy(1.25)}
        >
          <ZoomIn className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
