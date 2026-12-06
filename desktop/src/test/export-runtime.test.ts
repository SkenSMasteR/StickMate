import { runInThisContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Affine, ColorTransform, Document, Keyframe, Layer, Scene, Shape, SymbolDef } from "@/lib/document";
import { defaultSymbolFilter } from "@/lib/document";
import source from "@/export/runtime.js?raw";

runInThisContext(source);

interface Player {
  mount(canvas: HTMLCanvasElement): void;
  play(): void;
  pause(): void;
  seek(frame: number): void;
  setLoop(value: boolean): void;
  readonly frame: number;
  readonly frameCount: number;
  readonly fps: number;
  readonly playing: boolean;
}

const StickMate = (globalThis as unknown as { StickMate: { load(project: unknown): Player } })
  .StickMate;

type Payload = Document & {
  loop: boolean;
  scale: number;
  startFrame: number;
  endFrame: number | null;
};

const rect: Shape = {
  kind: "Rect",
  x: 10,
  y: 20,
  w: 30,
  h: 40,
  fill: "#3b82f6",
  stroke: "#000000",
  width: 2
};

function key(frame: number, shapes: Shape[] = [rect], patch: Partial<Keyframe> = {}): Keyframe {
  return {
    frame,
    shapes,
    transform: { x: 0, y: 0, rotation: 0, scale: 1, opacity: 1 },
    tween: false,
    label: null,
    ...patch
  };
}

function layer(id: string, patch: Partial<Layer> = {}): Layer {
  return {
    id,
    name: id,
    visible: true,
    locked: false,
    opacity: 1,
    blend: "normal",
    effects: [],
    masked: false,
    length: 4,
    keys: [key(0)],
    folder: false,
    children: [],
    ...patch
  };
}

function scene(id: string, layers: Layer[]): Scene {
  return { id, name: id, layers };
}

function project(patch: Partial<Payload> = {}): Payload {
  return {
    id: "d0",
    name: "Runtime test",
    width: 200,
    height: 100,
    fps: 10,
    background: "#ffffff",
    scenes: [scene("s0", [layer("l0")])],
    loop: true,
    scale: 1,
    startFrame: 0,
    endFrame: null,
    ...patch
  };
}

const dot: Shape = {
  kind: "Rect",
  x: 0,
  y: 0,
  w: 4,
  h: 4,
  fill: "#ff0000",
  stroke: "#000000",
  width: 0
};

const dash: Shape = {
  kind: "Rect",
  x: 20,
  y: 0,
  w: 4,
  h: 4,
  fill: "#00ff00",
  stroke: "#000000",
  width: 0
};

const ball: Shape = {
  kind: "Ellipse",
  x: 0,
  y: 0,
  w: 10,
  h: 10,
  fill: "#3b82f6",
  stroke: "#000000",
  width: 0
};

function sym(id: string, layers: Layer[]): SymbolDef {
  return { id, name: id, kind: "graphic", layers };
}

function place(id: string, patch: Partial<Extract<Shape, { kind: "Instance" }>> = {}): Shape {
  return {
    kind: "Instance",
    symbol: id,
    name: id,
    visible: true,
    firstFrame: 0,
    looping: "loop",
    ...patch
  };
}

function moved(e: number, f: number): Affine {
  return { a: 1, b: 0, c: 0, d: 1, e, f };
}

function turned(degrees: number): Affine {
  const angle = (degrees * Math.PI) / 180;
  return {
    a: Math.cos(angle),
    b: Math.sin(angle),
    c: -Math.sin(angle),
    d: Math.cos(angle),
    e: 0,
    f: 0
  };
}

function boxes(player: Player, frame: number): number[][] {
  log = [];
  player.seek(frame);
  return log
    .filter((call) => call[1] === "rect")
    .map((call) => call.slice(2) as number[]);
}

function painted(player: Player, frame: number): string[] {
  log = [];
  player.seek(frame);
  return log
    .filter((call) => call[1] === "set:fillStyle")
    .map((call) => String(call[2]));
}

let log: unknown[][] = [];
let ids = new Map<HTMLCanvasElement, number>();
let filterPixelSource: ((width: number, height: number) => Uint8ClampedArray) | null = null;
let currentTransform: Affine | null = null;

function recorder(index: number, canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const target: Record<string, unknown> = {};
  target.canvas = canvas;
  target.getTransform = () => currentTransform ?? { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  target.createPattern = () => ({ setTransform: (matrix: Affine) => log.push([index, "patternTransform", matrix]) });
  target.measureText = (text: string) => ({
    width: text.length * 20, actualBoundingBoxLeft: 1, actualBoundingBoxRight: text.length * 20,
    actualBoundingBoxAscent: 2, actualBoundingBoxDescent: 20
  });
  for (const name of ["createLinearGradient", "createRadialGradient"]) {
    target[name] = (...coords: number[]) => {
      log.push([index, name, ...coords]);
      return { addColorStop: (offset: number, color: string) => log.push([index, "addColorStop", offset, color]) };
    };
  }
  target.getImageData = (_x: number, _y: number, width: number, height: number) => filterPixelSource
    ? { data: filterPixelSource(width, height), width, height }
    : { data: new Uint8ClampedArray([100, 50, 25, 128]), width: 1, height: 1 };
  target.putImageData = (pixels: ImageData) => log.push([index, "pixels", ...pixels.data]);
  const methods = [
    "setTransform",
    "clearRect",
    "fillRect",
    "translate",
    "rotate",
    "scale",
    "drawImage",
    "beginPath",
    "moveTo",
    "lineTo",
    "bezierCurveTo",
    "closePath",
    "rect",
    "ellipse",
    "fill",
    "stroke",
    "fillText",
    "save",
    "transform",
    "restore"
  ];
  for (const name of methods) {
    target[name] = (...args: unknown[]) => {
      log.push([
        index,
        name,
        ...args.map((arg) => (arg instanceof HTMLCanvasElement ? ids.get(arg) : arg))
      ]);
    };
  }
  for (const name of [
    "fillStyle",
    "strokeStyle",
    "lineWidth",
    "lineCap",
    "lineJoin",
    "globalAlpha",
    "globalCompositeOperation",
    "filter",
    "font",
    "textBaseline"
  ]) {
    let value: unknown = name === "globalAlpha" ? 1 : null;
    Object.defineProperty(target, name, {
      get: () => value,
      set: (next: unknown) => {
        value = next;
        log.push([index, `set:${name}`, next]);
      }
    });
  }
  return target as unknown as CanvasRenderingContext2D;
}

function mountPlayer(payload: Payload): { player: Player; canvas: HTMLCanvasElement } {
  const canvas = document.createElement("canvas");
  const player = StickMate.load(payload);
  player.mount(canvas);
  return { player, canvas };
}

beforeEach(() => {
  log = [];
  ids = new Map();
  filterPixelSource = null;
  currentTransform = null;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
    kind: string
  ) {
    if (kind !== "2d") {
      return null;
    }
    let index = ids.get(this);
    if (index === undefined) {
      index = ids.size;
      ids.set(this, index);
    }
    return recorder(index, this);
  } as unknown as () => CanvasRenderingContext2D);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("export runtime", () => {
  test("visible guide artwork stays out of playback without interrupting a published mask", () => {
    const guide = layer("reference", { guide: true, keys: [key(0, [{ ...rect, x: 200 }])] });
    const mask = layer("mask", { maskProvider: true });
    const art = layer("art", { masked: true, keys: [key(0, [{ ...rect, x: 15 }])] });
    const { player } = mountPlayer(project({ scenes: [scene("s", [mask, guide, art])] }));
    log = [];
    player.seek(0);
    expect(log.filter(call => call[1] === "rect").map(call => call.slice(2))).toEqual([[15, 20, 30, 40], [10, 20, 30, 40]]);
  });
  test.each([1, 2])("non-scaling layer strokes retain export zoom %s", (scale) => {
    const shape: Shape = { kind: "Path", nodes: [10, 50].map(x => ({ point: { x, y: 10 }, handle_in: null, handle_out: null })),
      closed: false, fill: "none", stroke: "#000000", width: 4,
      strokeStyle: { cap: "butt", join: "round", miterLimit: 3, scaleMode: "none", matrix: moved(0, 0), widths: [] } };
    currentTransform = { a: 3 * scale, b: 0, c: 0, d: 3 * scale, e: 20 * scale, f: 20 * scale };
    const { player } = mountPlayer(project({ scale, scenes: [scene("s", [layer("art", {
      keys: [key(0, [shape], { transform: { x: 20, y: 20, rotation: 0, scale: 3, opacity: 1 } })]
    })])] }));
    log = [];
    player.seek(0);
    expect(log).toContainEqual([0, "transform", 1 / 3, -0, -0, 1 / 3, -20 / 3, -20 / 3]);
    expect(log).toContainEqual([0, "moveTo", 50, 50]);
    expect(log).toContainEqual([0, "set:lineWidth", 4]);
  });
  test("default gradient placement tweens into an edited fill transform", () => {
    const start = { ...rect, gradient: { kind: "radial" as const, stops: [{ offset: 0, color: "#ff0000" }, { offset: 1, color: "#0000ff" }] } };
    const end = { ...start, gradient: { ...start.gradient, space: { matrix: { a: 50, b: 0, c: 0, d: 25, e: 75, f: 40 }, spread: "pad" as const, focal: 0.6 } } };
    const { player } = mountPlayer(project({ scenes: [scene("s", [layer("art", { keys: [key(0, [start], { tween: true }), key(2, [end])] })])] }));
    log = [];
    player.seek(1);
    expect(log.filter(call => call[1] === "createRadialGradient").map(call => call.slice(2))).toEqual([[0.3, 0, 0, 0, 0, 1]]);
    expect(log.some(call => call[1] === "transform" && JSON.stringify(call.slice(2)) === JSON.stringify([37.5, 0, 0, 25, 50, 40]))).toBe(true);
  });
  test("a gradient tween can pass through a collapsed matrix", () => {
    const paint = (height: number): Shape => ({ ...rect, gradient: { kind: "linear", angle: 0, stops: [{ offset: 0, color: "#ff0000" }, { offset: 1, color: "#0000ff" }], space: { matrix: { a: 20, b: 0, c: 0, d: height, e: 25, f: 40 }, spread: "pad", focal: 0 } } });
    const { player } = mountPlayer(project({ scenes: [scene("s", [layer("art", { keys: [key(0, [paint(30)], { tween: true }), key(2, [paint(-30)])] })])] }));
    log = [];
    expect(() => player.seek(1)).not.toThrow();
    expect(log.some(call => call[1] === "set:fillStyle" && call[2] === "transparent")).toBe(true);
  });
  test("mapped fills transform independently of the shape outline", () => {
    const gradient = { kind: "radial" as const, stops: [{ offset: 0, color: "#ffffff80" }, { offset: 1, color: "#0000ff" }], space: { matrix: { a: 20, b: 3, c: -4, d: 30, e: 25, f: 40 }, spread: "pad" as const, focal: 0.635 } };
    const { player } = mountPlayer(project({ scenes: [scene("s", [layer("art", { keys: [key(0, [{ ...rect, gradient }, rect])] })])] }));
    log = [];
    player.seek(0);
    expect(log.filter(call => call[1] === "createRadialGradient").map(call => call.slice(2))).toEqual([[0.635, 0, 0, 0, 0, 1]]);
    expect(log.filter(call => call[1] === "rect").map(call => call.slice(2))).toEqual([[10, 20, 30, 40], [10, 20, 30, 40]]);
    expect(log.some(call => call[1] === "transform" && JSON.stringify(call.slice(2)) === JSON.stringify([20, 3, -4, 30, 25, 40]))).toBe(true);
  });
  test("mapped shape tweens drive playback while keyframes keep their artwork", () => {
    const path = (points: number[][]): Extract<Shape, { kind: "Path" }> => ({ kind: "Path", nodes: points.map(([x, y]) => ({ point: { x, y }, handle_in: null, handle_out: null })), closed: false, fill: "none", stroke: "#000000", width: 4 });
    const start = { ...path([[0, 0], [20, 0]]), stroke: "#00000000" };
    const end = path([[0, 20], [10, 30], [20, 20]]);
    const mapped = { ...path([[0, 0], [10, 0], [20, 0]]), stroke: "#00000000" };
    const { player } = mountPlayer(project({ scenes: [scene("s0", [layer("l0", { length: 11, keys: [
      key(0, [start], { tween: true, morph: { start: [mapped], end: [end], source_start: [start], source_end: [end], source: null } }), key(10, [end])
    ] })])] }));
    log = [];
    player.seek(5);
    expect(log.filter(call => call[1] === "bezierCurveTo").map(call => call.slice(-2))).toEqual([[10, 15], [20, 10]]);
    expect(log.filter(call => call[1] === "set:strokeStyle").map(call => call[2])).toContain("#00000080");
    log = [];
    player.seek(0);
    expect(log.filter(call => call[1] === "bezierCurveTo").map(call => call.slice(-2))).toEqual([[20, 0]]);
    log = [];
    player.seek(10);
    expect(log.filter(call => call[1] === "bezierCurveTo").map(call => call.slice(-2))).toEqual([[10, 30], [20, 20]]);
  });
  test("shared symbol masks use isolated surfaces and blank mask frames hide artwork", () => {
    const mask = layer("mask", { maskProvider: true, length: 2,
      keys: [key(0, [{ ...dot, fill: "#000000" }]), key(1, [])] });
    const front = layer("front", { masked: true, keys: [key(0, [dot])] });
    const back = layer("back", { masked: true, keys: [key(0, [dash])] });
    const { player } = mountPlayer(project({ symbols: [sym("masked", [mask, front, back])],
      scenes: [scene("s", [layer("art", { keys: [key(0, [place("masked")])] })])] }));
    expect(boxes(player, 0)).toHaveLength(4);
    const rectangles = log.filter((call) => call[1] === "rect");
    expect(rectangles.every((call) => Number(call[0]) > 2)).toBe(true);
    expect(boxes(player, 1)).toEqual([]);
    expect(boxes(player, 2)).toEqual([]);
    player.pause();
  });

  test("directional blur preserves premultiplied colors at transparent edges", () => {
    filterPixelSource = (width, height) => {
      expect([width, height]).toEqual([3, 5]);
      const pixels = new Uint8ClampedArray(width * height * 4);
      for (let y = 1; y <= 3; y += 1) {
        for (let x = 0; x < width; x += 1) pixels.set([100, 50, 24, 128], (y * width + x) * 4);
      }
      return pixels;
    };
    const shape: Shape = {
      kind: "Group", filters: [{ ...defaultSymbolFilter("blur"), blurX: 0, blurY: 3 }],
      children: [{ ...dot, x: 10, y: 10, w: 3, h: 3 }]
    };
    const { player } = mountPlayer(project({ scenes: [scene("s", [layer("filtered", { keys: [key(0, [shape])] })])] }));
    const pixels = log.find((call) => call[1] === "pixels")!.slice(2) as number[];
    expect(pixels.slice(0, 4)).toEqual([97, 49, 24, 42]);
    expect([0, 1, 2, 3, 4].map((y) => pixels[y * 12 + 3])).toEqual([42, 85, 128, 85, 42]);
    player.pause();
  });

  test("glow knockout removes the source while retaining its blurred halo", () => {
    filterPixelSource = (width, height) => {
      expect([width, height]).toEqual([3, 3]);
      const pixels = new Uint8ClampedArray(width * height * 4);
      pixels.set([255, 255, 255, 255], 16);
      return pixels;
    };
    const shape: Shape = {
      kind: "Group", filters: [{ ...defaultSymbolFilter("glow"), blurX: 3, blurY: 3, color: "#ff0000", knockout: true }],
      children: [{ ...dot, x: 10, y: 10, w: 1, h: 1 }]
    };
    const { player } = mountPlayer(project({ scenes: [scene("s", [layer("filtered", { keys: [key(0, [shape])] })])] }));
    const pixels = log.find((call) => call[1] === "pixels")!.slice(2) as number[];
    expect(pixels.slice(0, 4)).toEqual([255, 0, 0, 28]);
    expect(pixels.slice(16, 20)).toEqual([0, 0, 0, 0]);
    player.pause();
  });

  test("filter quality applies repeated blur passes", () => {
    filterPixelSource = (width, height) => {
      expect([width, height]).toEqual([7, 7]);
      const pixels = new Uint8ClampedArray(width * height * 4);
      pixels.set([255, 255, 255, 255], (3 * width + 3) * 4);
      return pixels;
    };
    const shape: Shape = {
      kind: "Group", filters: [{ ...defaultSymbolFilter("blur"), blurX: 3, blurY: 3, quality: 3 }],
      children: [{ ...dot, x: 10, y: 10, w: 1, h: 1 }]
    };
    const { player } = mountPlayer(project({ scenes: [scene("s", [layer("filtered", { keys: [key(0, [shape])] })])] }));
    const pixels = log.find((call) => call[1] === "pixels")!.slice(2) as number[];
    expect(pixels[(3 * 7 + 3) * 4 + 3]).toBe(16);
    player.pause();
  });

  test("drop shadows can hide the object without hiding the offset shadow", () => {
    filterPixelSource = (width, height) => {
      expect([width, height]).toEqual([5, 1]);
      const pixels = new Uint8ClampedArray(width * height * 4);
      pixels.set([255, 255, 255, 255], 8);
      return pixels;
    };
    const shape: Shape = {
      kind: "Group", filters: [{ ...defaultSymbolFilter("drop-shadow"), blurX: 0, blurY: 0, angle: 0, distance: 2, hideObject: true, color: "#ff0000" }],
      children: [{ ...dot, x: 10, y: 10, w: 1, h: 1 }]
    };
    const { player } = mountPlayer(project({ scenes: [scene("s", [layer("filtered", { keys: [key(0, [shape])] })])] }));
    const pixels = log.find((call) => call[1] === "pixels")!.slice(2) as number[];
    expect(pixels.slice(8, 12)).toEqual([0, 0, 0, 0]);
    expect(pixels.slice(16, 20)).toEqual([255, 0, 0, 255]);
    player.pause();
  });

  test("symbol color is applied before its filter chain", () => {
    filterPixelSource = (width, height) => {
      expect([width, height]).toEqual([1, 1]);
      return new Uint8ClampedArray([255, 255, 255, 255]);
    };
    const shape: Shape = {
      kind: "Group", color: { mult: [1, 1, 1, 0.5], offset: [0, 0, 0, 0] },
      filters: [{ ...defaultSymbolFilter("glow"), blurX: 0, blurY: 0, strength: 2, color: "#ff0000" }],
      children: [{ ...dot, x: 10, y: 10, w: 1, h: 1 }]
    };
    const { player } = mountPlayer(project({ scenes: [scene("s", [layer("filtered", { keys: [key(0, [shape])] })])] }));
    expect(log.find((call) => call[1] === "pixels")!.slice(2)).toEqual([255, 128, 128, 255]);
    player.pause();
  });

  test("renders solid symbol colors without reading back pixels", () => {
    const shape: Shape = {
      kind: "Group", children: [dot, dash],
      color: { mult: [0, 0, 0, 1], offset: [255, 255, 255, 0] }
    };
    const { player } = mountPlayer(project({ scenes: [scene("s", [layer("colored", { keys: [key(0, [shape])] })])] }));
    expect(log.some((call) => call[1] === "pixels")).toBe(false);
    expect(log.some((call) => call[1] === "set:fillStyle" && call[2] === "rgb(255,255,255)")).toBe(true);
    player.pause();
  });

  test("uses measured glyph bounds for symbol color surfaces", () => {
    const text: Shape = { kind: "Text", x: 10, y: 10, text: "WWW", size: 20, family: "Arial", color: "#ff0000" };
    const shape: Shape = { kind: "Group", children: [text], color: { mult: [1, 1, 1, 0.5], offset: [0, 0, 0, 0] } };
    const { player } = mountPlayer(project({ scenes: [scene("s", [layer("colored", { keys: [key(0, [shape])] })])] }));
    const textDraw = log.find((call) => call[1] === "fillText" && call[2] === "WWW")!;
    const surface = [...ids].find(([, index]) => index === textDraw[0])![0];
    expect([surface.width, surface.height]).toEqual([61, 22]);
    expect(log.some((call) => call[1] === "drawImage" && call[2] === textDraw[0] && call[3] === 9 && call[4] === 8)).toBe(true);
    player.pause();
  });

  test("applies symbol color to isolated pixels after drawing its overlapping children", () => {
    const color: ColorTransform = { mult: [0.5, 1, 0, 0.5], offset: [20, -10, 255, 0] };
    const payload = project({
      symbols: [sym("colored", [layer("art", { keys: [key(0, [dot, dash])] })])],
      scenes: [scene("s", [layer("placed", { keys: [key(0, [place("colored", { color })])] })])]
    });
    const { player } = mountPlayer(payload);
    log = [];
    player.seek(0);
    const output = log.filter((call) => call[1] === "pixels");
    expect(output).toHaveLength(1);
    expect(output[0].slice(2)).toEqual([70, 40, 255, 64]);
    const draws = log.filter((call) => call[0] === output[0][0] && call[1] === "rect");
    expect(draws).toHaveLength(2);
    const lastDraw = log.map((call) => call[0] === output[0][0] && call[1] === "rect").lastIndexOf(true);
    expect(lastDraw).toBeLessThan(log.indexOf(output[0]));
    player.pause();
  });

  test("exposes a global api and a module export without dynamic code", () => {
    expect(typeof StickMate.load).toBe("function");
    expect(source).not.toMatch(/\beval\s*\(|new\s+Function|innerHTML/);
    const wrapped = runInThisContext(
      `(function (module) { ${source}\nreturn module.exports; })`
    ) as (module: { exports: unknown }) => { load: unknown };
    const exported = wrapped({ exports: {} });
    expect(typeof exported.load).toBe("function");
  });

  test("seek is deterministic and clamped", () => {
    const { player } = mountPlayer(project());
    log = [];
    player.seek(2);
    const first = [...log];
    player.seek(0);
    log = [];
    player.seek(2);
    expect(log).toEqual(first);
    expect(player.frame).toBe(2);
    player.seek(-5);
    expect(player.frame).toBe(0);
    player.seek(999);
    expect(player.frame).toBe(3);
    expect(player.frameCount).toBe(4);
    expect(player.fps).toBe(10);
  });

  test("playback advances at the document fps and pause stops it", () => {
    vi.useFakeTimers();
    const { player } = mountPlayer(project());
    player.play();
    expect(player.playing).toBe(true);
    vi.advanceTimersByTime(350);
    expect(player.frame).toBe(3);
    player.pause();
    vi.advanceTimersByTime(1000);
    expect(player.frame).toBe(3);
    expect(player.playing).toBe(false);
  });

  test("loop wraps to zero and non loop stops on the last frame", () => {
    vi.useFakeTimers();
    const { player } = mountPlayer(project());
    player.seek(3);
    player.play();
    vi.advanceTimersByTime(100);
    expect(player.frame).toBe(0);
    player.pause();
    player.setLoop(false);
    player.seek(3);
    player.play();
    vi.advanceTimersByTime(100);
    expect(player.frame).toBe(3);
    expect(player.playing).toBe(false);
    player.setLoop(true);
    player.play();
    vi.advanceTimersByTime(100);
    expect(player.frame).toBe(0);
  });

  test("frameCount concatenates scenes and honors an explicit frame range", () => {
    const multi = project({
      scenes: [
        scene("s0", [layer("l0")]),
        scene("s1", [layer("l1", { length: 3 })])
      ]
    });
    const { player } = mountPlayer(multi);
    expect(player.frameCount).toBe(7);
    const ranged = project({
      scenes: [
        scene("s0", [
          layer("l0", {
            length: 11,
            keys: [
              key(0, [rect], {
                tween: true,
                transform: { x: 0, y: 0, rotation: 0, scale: 1, opacity: 1 }
              }),
              key(10, [rect], {
                transform: { x: 100, y: 0, rotation: 0, scale: 1, opacity: 1 }
              })
            ]
          })
        ])
      ],
      startFrame: 2,
      endFrame: 5
    });
    log = [];
    const rangedPlayer = StickMate.load(ranged);
    rangedPlayer.mount(document.createElement("canvas"));
    expect(rangedPlayer.frameCount).toBe(4);
    expect(log.some((call) => call[1] === "translate" && call[2] === 20)).toBe(true);
  });

  test("ordinary layers paint directly without copying an intermediate canvas", () => {
    const { player } = mountPlayer(project());
    log = [];
    player.seek(0);
    expect(log).toContainEqual([0, "rect", 10, 20, 30, 40]);
    expect(log.filter(call => call[1] === "drawImage")).toEqual([]);
    expect(log.filter(call => call[1] === "save")).toHaveLength(1);
    expect(log.filter(call => call[1] === "restore")).toHaveLength(1);
  });

  test.each<{ name: string; patch: Partial<Layer> }>([
    { name: "partial opacity", patch: { opacity: 0.5 } },
    { name: "blend modes", patch: { blend: "multiply" } },
    { name: "effects", patch: { effects: [{ kind: "blur", radius: 2 }] } }
  ])("$name retain isolated layer compositing", ({ patch }) => {
    mountPlayer(project({ scenes: [scene("s0", [layer("art", patch)])] }));
    expect(log).toContainEqual([1, "rect", 10, 20, 30, 40]);
    expect(log.filter(call => call[0] === 0 && call[1] === "drawImage")).toHaveLength(1);
    expect(log.filter(call => call[0] === 0 && call[1] === "rect")).toEqual([]);
  });

  test("direct child layers still composite inside a translucent folder", () => {
    mountPlayer(project({ scenes: [scene("s0", [layer("folder", { folder: true, opacity: 0.5, keys: [],
      children: [layer("front"), layer("back")] })])] }));
    const composite = log.find(call => call[0] === 0 && call[1] === "drawImage")!;
    const holder = composite[2] as number;
    expect(holder).toBeGreaterThan(2);
    expect(log.filter(call => call[0] === holder && call[1] === "rect")).toHaveLength(2);
    expect(log.filter(call => call[1] === "drawImage")).toHaveLength(1);
    expect(log).toContainEqual([0, "set:globalAlpha", 0.5]);
  });

  test("masked layers retain separate artwork and mask surfaces", () => {
    mountPlayer(project({ scenes: [scene("s0", [layer("mask", { maskProvider: true }),
      layer("art", { masked: true })])] }));
    expect(log).toContainEqual([1, "rect", 10, 20, 30, 40]);
    expect(log).toContainEqual([2, "rect", 10, 20, 30, 40]);
    expect(log).toContainEqual([2, "set:globalCompositeOperation", "source-in"]);
    expect(log.filter(call => call[0] === 0 && call[1] === "drawImage")).toHaveLength(1);
  });

  test("hidden layers and frames past the layer length are skipped", () => {
    const payload = project({
      scenes: [
        scene("s0", [
          layer("l0"),
          layer("hidden", { visible: false }),
          layer("short", { length: 2 })
        ])
      ]
    });
    const { player } = mountPlayer(payload);
    log = [];
    player.seek(0);
    expect(log.filter((call) => call[1] === "rect")).toHaveLength(2);
    log = [];
    player.seek(3);
    expect(log.filter((call) => call[1] === "rect")).toHaveLength(1);
  });

  test("locked layers still render and opacity multiplies", () => {
    const payload = project({
      scenes: [
        scene("s0", [
          layer("l0", {
            locked: true,
            opacity: 0.5,
            keys: [
              key(0, [rect], {
                transform: { x: 0, y: 0, rotation: 0, scale: 1, opacity: 0.8 }
              })
            ]
          })
        ])
      ]
    });
    const { player } = mountPlayer(payload);
    expect(log).toContainEqual([0, "set:globalAlpha", 0.4]);
    expect(player.frameCount).toBe(4);
  });

  test("transparent background skips the fill and scale sizes the canvas", () => {
    log = [];
    const clear = mountPlayer(project({ background: "" }));
    expect(log.some((call) => call[1] === "fillRect")).toBe(false);
    expect(clear.canvas.width).toBe(200);
    log = [];
    ids = new Map();
    const scaled = mountPlayer(
      project({ width: 400, height: 200, scale: 2 })
    );
    expect(scaled.canvas.width).toBe(400);
    expect(scaled.canvas.height).toBe(200);
    expect(log).toContainEqual([0, "setTransform", 2, 0, 0, 2, 0, 0]);
  });

  test("tween interpolates transforms and held frames repeat the last key", () => {
    const payload = project({
      scenes: [
        scene("s0", [
          layer("l0", {
            length: 21,
            keys: [
              key(0, [rect], {
                tween: true,
                transform: { x: 0, y: 0, rotation: 0, scale: 1, opacity: 1 }
              }),
              key(10, [rect], {
                transform: { x: 100, y: 50, rotation: 90, scale: 2, opacity: 1 }
              }),
              key(15, [rect])
            ]
          })
        ])
      ]
    });
    const { player } = mountPlayer(payload);
    log = [];
    player.seek(5);
    expect(log).toContainEqual([0, "translate", 50, 25]);
    expect(log).toContainEqual([0, "rotate", Math.PI / 4]);
    expect(log).toContainEqual([0, "scale", 1.5, 1.5]);
    log = [];
    player.seek(12);
    expect(log).toContainEqual([0, "translate", 100, 50]);
    log = [];
    player.seek(18);
    expect(log).toContainEqual([0, "translate", 0, 0]);
  });

  test("text draws with the hanging baseline and never touches markup", () => {
    const text: Shape = {
      kind: "Text",
      x: 5,
      y: 6,
      text: "<b>hi</b>",
      size: 24,
      family: "Segoe UI",
      color: "#111111"
    };
    const { player } = mountPlayer(
      project({ scenes: [scene("s0", [layer("l0", { keys: [key(0, [text])] })])] })
    );
    player.seek(0);
    expect(log).toContainEqual([0, "set:font", "24px Segoe UI"]);
    expect(log).toContainEqual([0, "set:textBaseline", "hanging"]);
    expect(log).toContainEqual([0, "fillText", "<b>hi</b>", 5, 6]);
  });

  test("play before mount is a no-op", () => {
    const player = StickMate.load(project());
    player.play();
    expect(player.playing).toBe(false);
  });

  test("looping placements play their symbol across frames", () => {
    const { player } = mountPlayer(
      project({
        symbols: [sym("walk", [layer("w", { length: 2, keys: [key(0, [dot]), key(1, [dash])] })])],
        scenes: [scene("s0", [layer("l0", { keys: [key(0, [place("walk")])] })])]
      })
    );
    expect(boxes(player, 0)).toEqual([[0, 0, 4, 4]]);
    expect(boxes(player, 1)).toEqual([[20, 0, 4, 4]]);
    expect(boxes(player, 2)).toEqual([[0, 0, 4, 4]]);
    expect(boxes(player, 3)).toEqual([[20, 0, 4, 4]]);
  });

  test("play once freezes on the last frame and single frame pins its start", () => {
    const symbols = [sym("walk", [layer("w", { length: 2, keys: [key(0, [dot]), key(1, [dash])] })])];
    const once = mountPlayer(
      project({
        symbols,
        scenes: [scene("s0", [layer("l0", { keys: [key(0, [place("walk", { looping: "playOnce" })])] })])]
      })
    ).player;
    expect(boxes(once, 0)).toEqual([[0, 0, 4, 4]]);
    expect(boxes(once, 3)).toEqual([[20, 0, 4, 4]]);
    const pinned = mountPlayer(
      project({
        symbols,
        scenes: [
          scene("s0", [
            layer("l0", {
              keys: [key(0, [place("walk", { looping: "singleFrame", firstFrame: 1 })])]
            })
          ])
        ]
      })
    ).player;
    expect(boxes(pinned, 0)).toEqual([[20, 0, 4, 4]]);
    expect(boxes(pinned, 3)).toEqual([[20, 0, 4, 4]]);
  });

  test("placement matrices and symbol transforms bake into the geometry", () => {
    const { player } = mountPlayer(
      project({
        symbols: [sym("walk", [layer("w", { length: 2, keys: [key(0, [dot])] })])],
        scenes: [
          scene("s0", [
            layer("l0", {
              keys: [
                key(0, [
                  place("walk", { matrix: moved(10, 4) }),
                  place("walk", { matrix: { a: 2, b: 0, c: 0, d: 2, e: 6, f: 6 } })
                ])
              ]
            })
          ])
        ]
      })
    );
    expect(boxes(player, 0)).toEqual([
      [10, 4, 4, 4],
      [6, 6, 8, 8]
    ]);
  });

  test("symbol layers keep their own transform and folder opacity", () => {
    const shifted = key(0, [dot], { transform: { x: 5, y: 0, rotation: 0, scale: 1, opacity: 1 } });
    const { player } = mountPlayer(
      project({
        symbols: [
          sym("soft", [
            layer("f", { folder: true, opacity: 0.5, children: [layer("a", { keys: [shifted] })] })
          ])
        ],
        scenes: [scene("s0", [layer("l0", { keys: [key(0, [place("soft")])] })])]
      })
    );
    expect(boxes(player, 0)).toEqual([[5, 0, 4, 4]]);
    expect(painted(player, 0)).toContain("#ff000080");
  });

  test("a turned placement of round artwork stays turned", () => {
    log = [];
    const { player } = mountPlayer(
      project({
        symbols: [sym("ball", [layer("a", { keys: [key(0, [ball])] })])],
        scenes: [scene("s0", [layer("l0", { keys: [key(0, [place("ball", { matrix: turned(30) })])] })])]
      })
    );
    log = [];
    player.seek(0);
    expect(log.filter((call) => call[1] === "bezierCurveTo")).toHaveLength(16);
    expect(log.filter((call) => call[1] === "ellipse")).toHaveLength(0);
  });

  test("hidden and unknown placements paint nothing", () => {
    const { player } = mountPlayer(
      project({
        symbols: [sym("walk", [layer("w", { keys: [key(0, [dot])] })])],
        scenes: [
          scene("s0", [
            layer("l0", {
              keys: [
                key(0, [place("walk", { visible: false }), place("ghost"), place("missing")])
              ]
            })
          ])
        ]
      })
    );
    expect(boxes(player, 0)).toEqual([]);
  });

  test("a symbol that places itself stops nesting", () => {
    const looped = sym("loop", [layer("a", { keys: [key(0, [dot, place("loop")])] })]);
    const { player } = mountPlayer(
      project({
        symbols: [looped],
        scenes: [scene("s0", [layer("l0", { keys: [key(0, [place("loop")])] })])]
      })
    );
    expect(boxes(player, 0)).toEqual([[0, 0, 4, 4]]);
  });

  test("nested placements inherit the outer playhead", () => {
    const symbols = [
      sym("inner", [layer("i", { length: 2, keys: [key(0, [dot]), key(1, [dash])] })]),
      sym("outer", [
        layer("o", {
          length: 4,
          keys: [key(0, [place("inner")]), key(2, [place("inner")])]
        })
      ])
    ];
    const { player } = mountPlayer(
      project({
        symbols,
        scenes: [scene("s0", [layer("l0", { keys: [key(0, [place("outer")])] })])]
      })
    );
    expect(boxes(player, 0)).toEqual([[0, 0, 4, 4]]);
    expect(boxes(player, 1)).toEqual([[20, 0, 4, 4]]);
    expect(boxes(player, 2)).toEqual([[0, 0, 4, 4]]);
  });

  test("unpainted ink reaches the canvas as transparent", () => {
    const hollow: Shape = {
      kind: "Rect",
      x: 0,
      y: 0,
      w: 8,
      h: 8,
      fill: "none",
      stroke: "#000000",
      width: 1
    };
    const air: Shape = {
      kind: "Stroke",
      points: [
        { x: 0, y: 10 },
        { x: 20, y: 10 }
      ],
      color: "none",
      width: 2
    };
    const { player } = mountPlayer(
      project({
        symbols: [sym("hollow", [layer("h", { keys: [key(0, [hollow])] })])],
        scenes: [scene("s0", [layer("l0", { keys: [key(0, [hollow, air, place("hollow")])] })])]
      })
    );
    log = [];
    player.seek(0);
    const inks = log
      .filter((call) => call[1] === "set:fillStyle" || call[1] === "set:strokeStyle")
      .map((call) => String(call[2]));
    expect(inks).toContain("transparent");
    expect(inks).not.toContain("none");
    expect(inks).not.toContain("");
  });
});
