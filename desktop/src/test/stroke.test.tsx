import { describe, expect, test } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import StrokeFields from "@/editor/StrokeFields";
import { I18nProvider } from "@/i18n";
import { shapeBounds } from "@/lib/document";
import type { Shape, StrokeStyle } from "@/lib/document";
import { mixStrokeStyle, strokeData, strokeOutline } from "@/lib/stroke";
import { transformShape } from "./backend";

function style(patch: Partial<StrokeStyle> = {}): StrokeStyle {
  return { cap: "butt", join: "round", miterLimit: 3, scaleMode: "none", matrix: {a:1,b:0,c:0,d:1,e:0,f:0}, widths: [], ...patch };
}

function path(strokeStyle = style()): Extract<Shape, {kind:"Path"}> {
  return {kind:"Path",nodes:[{point:{x:0,y:0},handle_in:null,handle_out:null},{point:{x:100,y:0},handle_in:null,handle_out:null}],closed:false,fill:"none",stroke:"#12345680",width:20,strokeStyle};
}

describe("stroke profiles", () => {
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
