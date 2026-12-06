import { describe, expect, test } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import StrokeFields from "@/editor/StrokeFields";
import { LayerContent } from "@/editor/Canvas";
import { I18nProvider } from "@/i18n";
import { applyAffine, composeAffine, gradientBox, gradientPlacement, identityTransform, shapeBounds } from "@/lib/document";
import type { Affine, EvalLayer, Shape, StrokeStyle } from "@/lib/document";
import { editableStroke, insertWidthMarker, mixStrokeStyle, nativeStroke, replaceWidthMarker, strokeData, strokeFrame, strokeNearest, strokeOutline, strokePlacement } from "@/lib/stroke";
import { transformShape } from "./backend";

function style(patch: Partial<StrokeStyle> = {}): StrokeStyle {
  return { cap: "butt", join: "round", miterLimit: 3, scaleMode: "none", matrix: {a:1,b:0,c:0,d:1,e:0,f:0}, widths: [], ...patch };
}

function path(strokeStyle = style()): Extract<Shape, {kind:"Path"}> {
  return {kind:"Path",nodes:[{point:{x:0,y:0},handle_in:null,handle_out:null},{point:{x:100,y:0},handle_in:null,handle_out:null}],closed:false,fill:"none",stroke:"#12345680",width:20,strokeStyle};
}

describe("stroke profiles", () => {
  test("SVG compensates parented stroke widths while leaving editable fills in local coordinates", () => {
    const shape = path();
    const layer: EvalLayer = { id: "art", folder: false, opacity: 1, blend: "normal", effects: [], mask: null,
      shapes: [shape], children: [], transform: { ...identityTransform, x: 20, y: 50, scale: 3 },
      parentMatrix: { a: 2, b: 0.5, c: -0.25, d: 1, e: 10, f: 5 } };
    const { container } = render(<svg><LayerContent evaluated={layer} transform={layer.transform} interactive={false}
      cursor="default" selected={[]} onDown={() => undefined} /></svg>);
    const stroke = container.querySelector('[data-native-stroke="none"]')!;
    const values = stroke.getAttribute("transform")!.match(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi)!.map(Number);
    const inverse: Affine = { a: values[0], b: values[1], c: values[2], d: values[3], e: values[4], f: values[5] };
    const placement = composeAffine(layer.parentMatrix!, { a: 3, b: 0, c: 0, d: 3, e: 20, f: 50 });
    const result = composeAffine(placement, inverse);
    [result.a, result.b, result.c, result.d, result.e, result.f].forEach((value, index) => expect(value).toBeCloseTo([1, 0, 0, 1, 0, 0][index]));
    expect(stroke.getAttribute("stroke-width")).toBe("20");
    expect(stroke.previousElementSibling?.getAttribute("d")).toContain("100");
    expect(shape.nodes[1].point).toEqual({ x: 100, y: 0 });
  });

  test("shrinking a stroke mask keeps its full non-scaling painted bounds", () => {
    const layer: EvalLayer = { id: "art", folder: false, opacity: 1, blend: "normal", effects: [], children: [], shapes: [], transform: identityTransform,
      mask: { shapes: [path()], transform: { ...identityTransform, x: 20, y: 50, scale: 0.25 } } };
    const { container } = render(<svg><LayerContent evaluated={layer} transform={layer.transform} interactive={false}
      cursor="default" selected={[]} onDown={() => undefined} /></svg>);
    const mask = container.querySelector("mask")!;
    expect(Number(mask.getAttribute("y"))).toBeLessThanOrEqual(40);
    expect(Number(mask.getAttribute("height"))).toBeGreaterThanOrEqual(20);
  });

  test("layer transforms move non-scaling paths without changing their painted width", () => {
    const shape = path();
    const before = JSON.stringify(shape);
    for (const scale of [0.25, 3, 20]) {
      const matrix = { a: scale, b: 0, c: 0, d: scale, e: 20, f: 50 };
      const placed = strokePlacement(shape, matrix);
      const points = strokeOutline(placed.shape).flat().map(point => applyAffine(matrix, applyAffine(placed.matrix!, point)));
      const ys = points.map(point => point.y);
      expect(Math.min(...ys)).toBeCloseTo(40);
      expect(Math.max(...ys)).toBeCloseTo(60);
      expect(nativeStroke(placed.shape)!.nodes[1].point.x).toBe(100 * scale + 20);
    }
    expect(JSON.stringify(shape)).toBe(before);
  });

  test("reflected and skewed layers retain asymmetric non-scaling widths", () => {
    const shape = path(style({ widths: [0, 1].map(position => ({ position, left: 1, right: 0.25, corner: false })) }));
    const matrix = { a: -2, b: 0, c: 0.5, d: 3, e: 200, f: 40 };
    const placed = strokePlacement(shape, matrix);
    const points = strokeOutline(placed.shape).flat().map(point => applyAffine(matrix, applyAffine(placed.matrix!, point)));
    expect(Math.min(...points.map(point => point.y))).toBeCloseTo(35);
    expect(Math.max(...points.map(point => point.y))).toBeCloseTo(60);
    expect(Math.min(...points.map(point => point.x))).toBeCloseTo(0);
    expect(Math.max(...points.map(point => point.x))).toBeCloseTo(200);
  });

  test("stroke placement preserves normal strokes and stays finite for collapsed layers", () => {
    const normal = path(style({ scaleMode: "normal" }));
    expect(strokePlacement(normal, { a: 3, b: 0, c: 0, d: 3, e: 20, f: 50 }).shape).toBe(normal);
    const shape = path();
    expect(strokePlacement(shape).shape).toBe(shape);
    expect(strokePlacement(shape, { a: 0, b: 0, c: 0, d: 0, e: 20, f: 50 }).matrix).toBeNull();
    const matrix = { a: 2, b: 0, c: 0, d: 3, e: 10, f: 0 };
    const first = strokePlacement(shape, matrix);
    matrix.e = 30;
    expect(first.shape.nodes[0].point.x).toBe(10);
    expect(strokePlacement(shape, matrix).shape.nodes[0].point.x).toBe(30);
  });

  test("native uniform strokes preserve source curves under affine transforms", () => {
    const original = path(style({ scaleMode: "normal" }));
    original.nodes[0].handle_out = { x: 20, y: -30 };
    original.nodes[1].handle_in = { x: 80, y: 50 };
    for (const matrix of [
      { a: 2, b: .3, c: -.4, d: .8, e: 80, f: 120 },
      { a: -1.5, b: .2, c: .5, d: 2, e: -50, f: 30 },
      { a: 0, b: 2, c: -3, d: 0, e: 20, f: -10 }
    ]) {
      const placed = transformShape(original, matrix, 1, 1, 0) as typeof original;
      const before = JSON.stringify(placed);
      const native = nativeStroke(placed)!;
      expect(native.matrix).toEqual(matrix);
      for (let i = 0; i < native.nodes.length; i++) {
        for (const key of ["point", "handle_in", "handle_out"] as const) {
          const actual = native.nodes[i][key], expected = original.nodes[i][key];
          if (!expected) expect(actual).toBeNull();
          else {
            expect(actual!.x).toBeCloseTo(expected.x, 9);
            expect(actual!.y).toBeCloseTo(expected.y, 9);
          }
        }
      }
      expect(nativeStroke(placed)).toBe(native);
      expect(JSON.stringify(placed)).toBe(before);
    }
  });

  test("native non-scaling strokes use world coordinates", () => {
    const shape = path(style({ matrix: { a: 2, b: .4, c: -.2, d: 3, e: 10, f: 20 } }));
    const native = nativeStroke(shape)!;
    expect(native.nodes).toBe(shape.nodes);
    expect(native.matrix).toBeNull();
  });

  test("variable widths and degenerate paths retain outline rendering", () => {
    expect(nativeStroke(path(style({ widths: [{ position: 0, left: .5, right: .5, corner: true }] })))).toBeNull();
    expect(nativeStroke(path(style({ matrix: { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 } })))).toBeNull();
    for (const width of [0, -1, Infinity, NaN]) expect(nativeStroke({ ...path(), width })).toBeNull();
    const zero = path();
    zero.nodes[1].point = { ...zero.nodes[0].point };
    expect(nativeStroke(zero)).toBeNull();
    const curve = { ...zero, nodes: zero.nodes.map(node => ({ ...node })) };
    curve.nodes[0].handle_out = { x: 20, y: 10 };
    expect(nativeStroke(curve)).not.toBeNull();
    expect(nativeStroke(path(style({ miterLimit: .5 })))).toBeNull();
    expect(nativeStroke(path(style({ cap: "unknown" as StrokeStyle["cap"] })))).toBeNull();
    expect(nativeStroke(path(style({ join: "unknown" as StrokeStyle["join"] })))).toBeNull();
  });

  test("closed stroke endpoint handles keep the seam continuous", () => {
    const shape=path(); shape.closed=true; shape.nodes.push({point:{x:50,y:100},handle_in:null,handle_out:null});
    const inserted=insertWidthMarker(shape,0)!;
    const updated=replaceWidthMarker(inserted.path,0,{...inserted.path.strokeStyle!.widths[0],left:1});
    expect(updated.strokeStyle!.widths.map(marker=>marker.left)).toEqual([1,1]);
    expect(updated.strokeStyle!.widths.map(marker=>marker.right)).toEqual([.5,.5]);
  });
  test("basic shapes retain their fills and gradient coordinates when made editable", () => {
    for (const kind of ["Rect","Ellipse","Polygon"] as const) {
      const shape: Extract<Shape,{kind:typeof kind}> = {kind,x:20,y:30,w:100,h:60,sides:5,fill:"#ff0000",stroke:"#000000",width:4,gradient:{kind:"linear",angle:35,stops:[{offset:0,color:"#ff0000"},{offset:1,color:"#0000ff"}]}};
      const converted=editableStroke(shape)!;
      expect(converted.closed).toBe(true);
      expect(converted.fill).toBe(shape.fill);
      expect(converted.gradient!.space).toEqual(gradientPlacement(gradientBox(shape),shape.gradient!));
      if (kind === "Rect") expect(converted.strokeStyle!.join).toBe("miter");
      if (kind === "Ellipse") expect(converted.nodes.every(n=>n.handle_in && n.handle_out)).toBe(true);
      if (kind === "Polygon") expect(converted.nodes).toHaveLength(5);
    }
  });
  test("thick closed strokes cover collapsed holes in either direction", () => {
    const covered = (rings: Array<Array<{x:number;y:number}>>, x: number, y: number) => {
      let winding=0;
      for (const ring of rings) for (let i=0;i<ring.length;i++) {
        const a=ring[i], b=ring[(i+1)%ring.length], side=(b.x-a.x)*(y-a.y)-(x-a.x)*(b.y-a.y);
        if (a.y<=y && b.y>y && side>0) winding++;
        if (a.y>y && b.y<=y && side<0) winding--;
      }
      return winding!==0;
    };
    for (const reverse of [false,true]) for (const height of [20,100]) {
      const shape=path();
      const points=[{x:0,y:0},{x:100,y:0},{x:100,y:height},{x:0,y:height}];
      shape.nodes=(reverse?points.reverse():points).map(point=>({point,handle_in:null,handle_out:null}));
      shape.closed=true;
      shape.width=10;
      expect(covered(strokeOutline(shape),50,height/2)).toBe(false);
      const wide={...shape,width:120};
      expect(covered(strokeOutline(wide),50,height/2)).toBe(true);
    }
  });

  test("width editing measures source arclength and transformed normals", () => {
    const shape=path(style({scaleMode:"normal"}));
    const matrix={a:0,b:2,c:-3,d:1,e:20,f:30};
    const placed=transformShape(shape,matrix,2,3,90) as typeof shape;
    const frame=strokeFrame(placed,.5)!;
    expect(frame.point.x).toBeCloseTo(20); expect(frame.point.y).toBeCloseTo(130);
    expect(frame.left.x).toBeCloseTo(-3); expect(frame.left.y).toBeCloseTo(1);
    expect(strokeNearest(placed,{x:20,y:180})!.position).toBeCloseTo(.75);
    const inserted=insertWidthMarker(shape,.5)!;
    expect(inserted.path.strokeStyle!.widths.map(m=>m.position)).toEqual([0,.5,1]);
    expect(inserted.path.strokeStyle!.widths.every(m=>m.left===.5 && m.right===.5)).toBe(true);
  });
  test("tapered straight strokes retain their interior and asymmetric widths", () => {
    const shape = path(style({widths:[{position:0,left:0,right:0,corner:true},{position:.5,left:.5,right:.25,corner:false},{position:1,left:0,right:0,corner:true}]}));
    expect(shapeBounds(shape)).toEqual({x:0,y:-5,w:100,h:15});
    expect(strokeOutline(shape)).toHaveLength(1);
    expect(strokeOutline(shape)[0].length).toBeGreaterThan(10);
    expect(strokeData(shape)).toContain("Z");
    expect(strokeOutline(shape).flat().filter(p=>p.x===0 || p.x===100).every(p=>Math.abs(p.y)<1e-9)).toBe(true);
  });

  test("caps and scale modes change actual bounds", () => {
    expect(shapeBounds(path(style({cap:"square"})))).toEqual({x:-10,y:-10,w:120,h:20});
    const matrix={a:2,b:0,c:0,d:3,e:0,f:0};
    const scaled=transformShape(path(style({scaleMode:"normal"})),matrix,2,3,0);
    expect(shapeBounds(scaled)).toEqual({x:0,y:-30,w:200,h:60});
    const fixed=transformShape(path(),matrix,2,3,0);
    expect(shapeBounds(fixed)).toEqual({x:0,y:-10,w:200,h:20});
  });

  test("profiles interpolate when their marker positions differ", () => {
    const a=style({widths:[{position:0,left:0,right:0,corner:true},{position:1,left:.5,right:.5,corner:true}]});
    const b=style({widths:[{position:0,left:.5,right:.5,corner:true},{position:.5,left:1,right:.25,corner:false},{position:1,left:0,right:0,corner:true}]});
    const mixed=mixStrokeStyle(a,b,.5)!;
    expect(mixed.widths.map(m=>m.position)).toEqual([0,.5,1]);
    expect(mixed.widths[1].left).toBeCloseTo(.625);
    expect(mixed.widths[1].right).toBeCloseTo(.25);
    expect(mixStrokeStyle(a,b,0)).toBe(a);
    expect(mixStrokeStyle(a,b,1)).toBe(b);
  });

  test("freehand strokes gain editable presets and markers", () => {
    function Editor() {
      const [shape,setShape]=useState<Extract<Shape,{kind:"Path"|"Stroke"}>>({kind:"Stroke",points:[{x:0,y:0},{x:100,y:0}],color:"#000000",width:10});
      return <><StrokeFields shape={shape} onChange={next=>setShape(next as typeof shape)} /><output data-testid="shape">{JSON.stringify(shape)}</output></>;
    }
    render(<I18nProvider language="en" onLanguageChange={() => {}}><Editor /></I18nProvider>);
    fireEvent.change(screen.getByRole("combobox",{name:"Width profile"}),{target:{value:"taper"}});
    const current=()=>JSON.parse(screen.getByTestId("shape").textContent!) as Extract<Shape,{kind:"Path"}>;
    expect(current().kind).toBe("Path");
    expect(current().strokeStyle!.widths).toHaveLength(3);
    expect(current().nodes).toHaveLength(2);
    const left=screen.getAllByRole("spinbutton",{name:"Left width %"})[1];
    fireEvent.change(left,{target:{value:"75"}});
    fireEvent.blur(left);
    expect(current().strokeStyle!.widths[1].left).toBe(.75);
    fireEvent.click(screen.getByRole("checkbox",{name:"Scale stroke with object"}));
    expect(current().strokeStyle!.scaleMode).toBe("normal");
  });
});
