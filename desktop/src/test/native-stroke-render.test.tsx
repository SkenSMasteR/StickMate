import { expect, test, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { LayerContent } from "@/editor/Canvas";
import { identityTransform } from "@/lib/document";
import type { EvalLayer, Shape } from "@/lib/document";

function path(): Extract<Shape, { kind: "Path" }> {
  return { kind: "Path", closed: false, fill: "none", stroke: "#ff0000", width: 8,
    nodes: [{ point: { x: 0, y: 0 }, handle_in: null, handle_out: null }, { point: { x: 100, y: 20 }, handle_in: null, handle_out: null }],
    strokeStyle: { cap: "square", join: "miter", miterLimit: 7, scaleMode: "normal", widths: [], matrix: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } } };
}

function draw(shapes: Shape[], mask: EvalLayer["mask"] = null) {
  const evaluated: EvalLayer = { id: "art", folder: false, opacity: 1, blend: "normal", effects: [],
    mask, transform: identityTransform, shapes, children: [] };
  return render(<svg><LayerContent evaluated={evaluated} transform={identityTransform} interactive={false}
    cursor="default" selected={[]} onDown={() => undefined} /></svg>);
}

test("uniform strokes retain native cap, join, miter, and affine settings", () => {
  const shape = path();
  shape.strokeStyle!.matrix = { a: 2, b: .2, c: .4, d: 1, e: 30, f: 40 };
  const view = draw([shape]);
  const stroke = view.container.querySelector("[data-native-stroke]")!;
  expect(stroke.getAttribute("stroke")).toBe("#ff0000");
  expect(stroke.getAttribute("stroke-width")).toBe("8");
  expect(stroke.getAttribute("stroke-linecap")).toBe("square");
  expect(stroke.getAttribute("stroke-linejoin")).toBe("miter");
  expect(stroke.getAttribute("stroke-miterlimit")).toBe("7");
  expect(stroke.getAttribute("transform")).toBe("matrix(2 0.2 0.4 1 30 40)");
});

test("variable-width strokes retain their filled outlines", () => {
  const shape = path();
  shape.strokeStyle!.widths = [{ position: 0, left: .2, right: 1, corner: true }];
  const view = draw([shape]);
  expect(view.container.querySelector("[data-native-stroke]")).toBeNull();
  expect(view.container.querySelector('path[fill="#ff0000"][fill-rule="nonzero"]')?.getAttribute("d")).toContain("M");
});

test("color effects and layer masks retain outlined stroke bounds", () => {
  const group: Shape = { kind: "Group", color: { mult: [1,1,1,.5], offset: [0,0,0,0] },
    children: [{ kind: "Group", children: [path()] }] };
  const view = draw([group], { transform: identityTransform, shapes: [path()] });
  expect(view.container.querySelector("[data-native-stroke]")).toBeNull();
  expect(view.container.querySelectorAll('path[fill="#ff0000"][fill-rule="nonzero"]')).toHaveLength(2);
});

test("clip regions follow the mask artwork instead of the much larger body", () => {
  const body: Shape = { kind: "Rect", x: -10000, y: -10000, w: 20000, h: 20000, fill: "#ff0000", stroke: "none", width: 0 };
  const mask: Shape = { kind: "Rect", x: 100, y: 200, w: 30, h: 40, fill: "#ffffff", stroke: "none", width: 0 };
  const view = draw([{ kind: "Group", children: [body], clip: [mask] }]);
  const element = view.container.querySelector("mask")!;
  expect(["x", "y", "width", "height"].map(name => Number(element.getAttribute(name)))).toEqual([99,199,32,42]);
});

test("mask bounds refresh when loaded fonts change glyph measurements", async () => {
  const bboxDescriptor = Object.getOwnPropertyDescriptor(SVGElement.prototype, "getBBox");
  const fontsDescriptor = Object.getOwnPropertyDescriptor(document, "fonts");
  const fonts = new EventTarget();
  let width = 100;
  const measure = vi.fn(() => new DOMRect(20, 30, width, 40));
  Object.defineProperty(SVGElement.prototype, "getBBox", { configurable: true, value: measure });
  Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
  try {
    const body: Shape = { kind: "Rect", x: 0, y: 0, w: 500, h: 200, fill: "#ff0000", stroke: "none", width: 0 };
    const text: Shape = { kind: "Text", x: 20, y: 30, text: "WWWW", size: 40, family: "Arial", color: "#ffffff" };
    const view = draw([{ kind: "Group", children: [body], clip: [text] }]);
    expect(view.container.querySelector("mask")?.getAttribute("width")).toBe("102");
    width = 180;
    await act(async () => { fonts.dispatchEvent(new Event("loadingdone")); });
    expect(view.container.querySelector("mask")?.getAttribute("width")).toBe("182");
    view.unmount();
    const count = measure.mock.calls.length;
    fonts.dispatchEvent(new Event("loadingdone"));
    expect(measure).toHaveBeenCalledTimes(count);
  } finally {
    if (bboxDescriptor) Object.defineProperty(SVGElement.prototype, "getBBox", bboxDescriptor);
    else Reflect.deleteProperty(SVGElement.prototype, "getBBox");
    if (fontsDescriptor) Object.defineProperty(document, "fonts", fontsDescriptor);
    else Reflect.deleteProperty(document, "fonts");
  }
});

test("rotated thick mask strokes retain their full corner extents", () => {
  const bboxDescriptor = Object.getOwnPropertyDescriptor(SVGElement.prototype, "getBBox");
  const matrixDescriptor = Object.getOwnPropertyDescriptor(SVGElement.prototype, "getCTM");
  const c = Math.SQRT1_2;
  const frame = { a: c, b: c, c: -c, d: c, e: 560, f: 150 };
  Object.defineProperty(SVGElement.prototype, "getBBox", { configurable: true, value(this: SVGElement) {
    return this.tagName.toLowerCase() === "rect" ? new DOMRect(-10,-10,20,20) : new DOMRect(560-10*Math.SQRT2,150-10*Math.SQRT2,20*Math.SQRT2,20*Math.SQRT2);
  } });
  Object.defineProperty(SVGElement.prototype, "getCTM", { configurable: true, value(this: SVGElement) {
    return this.tagName.toLowerCase() === "rect" ? frame : { a:1,b:0,c:0,d:1,e:0,f:0,inverse:()=>({multiply:(value:unknown)=>value}) };
  } });
  try {
    const rect: Shape = { kind:"Rect",x:-10,y:-10,w:20,h:20,fill:"#ffffff",stroke:"#ffffff",width:20 };
    const figure: Shape = { kind:"Figure",figure:{x:560,y:150,rotation:45,bones:[{parent:null,anchor:{x:0,y:0},length:0,twist:0,width:0,color:"none",art:[rect]}]} };
    const body: Shape = { kind:"Rect",x:0,y:0,w:600,h:200,fill:"#ff0000",stroke:"none",width:0 };
    const view = draw([{kind:"Group",children:[body],clip:[figure]}]);
    const mask = view.container.querySelector("mask")!;
    expect(Number(mask.getAttribute("x"))).toBeCloseTo(560-20*Math.SQRT2-1,6);
    expect(Number(mask.getAttribute("y"))).toBeCloseTo(150-20*Math.SQRT2-1,6);
    expect(Number(mask.getAttribute("width"))).toBeCloseTo(40*Math.SQRT2+2,6);
    view.unmount();
  } finally {
    if (bboxDescriptor) Object.defineProperty(SVGElement.prototype,"getBBox",bboxDescriptor);
    else Reflect.deleteProperty(SVGElement.prototype,"getBBox");
    if (matrixDescriptor) Object.defineProperty(SVGElement.prototype,"getCTM",matrixDescriptor);
    else Reflect.deleteProperty(SVGElement.prototype,"getCTM");
  }
});
