import { describe, expect, test } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import StrokeFields from "@/editor/StrokeFields";
import { I18nProvider } from "@/i18n";
import { gradientBox, gradientPlacement, shapeBounds } from "@/lib/document";
import type { Shape, StrokeStyle } from "@/lib/document";
import { editableStroke, insertWidthMarker, mixStrokeStyle, replaceWidthMarker, strokeData, strokeFrame, strokeNearest, strokeOutline } from "@/lib/stroke";
import { transformShape } from "./backend";

function style(patch: Partial<StrokeStyle> = {}): StrokeStyle {
  return { cap: "butt", join: "round", miterLimit: 3, scaleMode: "none", matrix: {a:1,b:0,c:0,d:1,e:0,f:0}, widths: [], ...patch };
}

function path(strokeStyle = style()): Extract<Shape, {kind:"Path"}> {
  return {kind:"Path",nodes:[{point:{x:0,y:0},handle_in:null,handle_out:null},{point:{x:100,y:0},handle_in:null,handle_out:null}],closed:false,fill:"none",stroke:"#12345680",width:20,strokeStyle};
}

describe("stroke profiles", () => {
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
