import { describe, expect, test, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import * as documents from "@/lib/document";
import type { Shape } from "@/lib/document";
import { store } from "./backend";
import { drag, flush, getCanvas, press, renderEditor } from "./utils";

const base={pointerId:1,button:0,buttons:1,bubbles:true};

function shape(id: string): Shape { return store.get(id)!.doc.scenes[0].layers[0].keys[0].shapes[0]; }
function path(id: string): Extract<Shape,{kind:"Path"}> { const current=shape(id); expect(current.kind).toBe("Path"); return current as Extract<Shape,{kind:"Path"}>; }
function handle(side: "left"|"right"|"center", index=1): Element { const found=getCanvas().querySelector(`[data-width-marker="${index}"] [data-width-handle="${side}"]`); if(!found) throw Error("missing width handle"); return found; }

async function drawing() {
  const view=await renderEditor();
  await press("l"); await drag(getCanvas(),[[100,100],[300,100]]);
  await press("W",{shiftKey:true});
  return view.doc;
}

async function event(type: "pointerDown"|"pointerMove"|"pointerUp"|"pointerCancel", target: Element, x: number,y: number, extra={}) {
  await act(async()=>{fireEvent[type](target,{...base,clientX:x,clientY:y,...extra});});
}

async function addMarker() {
  await event("pointerDown",getCanvas().querySelector("polyline")!,200,100);
  await event("pointerUp",getCanvas(),200,100);
}

describe("width tool",()=>{
  test("edits rectangle outlines while retaining the fill",async()=>{
    const {doc}=await renderEditor();
    await press("r"); await drag(getCanvas(),[[100,100],[300,200]]);
    const original=shape(doc.id) as Extract<Shape,{kind:"Rect"}>;
    await press("W",{shiftKey:true});
    const rect=getCanvas().querySelector('rect[fill="#3b82f6"]')!;
    expect(rect).toBeTruthy();
    await event("pointerDown",rect,200,100);
    await event("pointerMove",getCanvas(),200,115);
    await event("pointerUp",getCanvas(),200,115);
    await waitFor(()=>expect(path(doc.id).strokeStyle!.widths).toHaveLength(3));
    expect(path(doc.id).fill).toBe(original.fill);
    expect(path(doc.id).closed).toBe(true);
    expect(path(doc.id).strokeStyle!.join).toBe("miter");
  });
  test("previews a tapered stroke live and commits one undo step",async()=>{
    const doc=await drawing();
    const before=store.get(doc.id)!.undo.length;
    await event("pointerDown",getCanvas().querySelector("polyline")!,200,100);
    await event("pointerMove",getCanvas(),200,120);
    expect(Number(handle("left").getAttribute("cy"))).toBeCloseTo(120);
    expect(shape(doc.id).kind).toBe("Stroke");
    expect(store.get(doc.id)!.undo.length).toBe(before);
    await event("pointerMove",getCanvas(),200,130);
    await event("pointerUp",getCanvas(),200,130);
    await waitFor(()=>expect(path(doc.id).strokeStyle!.widths).toHaveLength(3));
    expect(path(doc.id).strokeStyle!.widths[1].left*path(doc.id).width).toBeCloseTo(30);
    expect(path(doc.id).strokeStyle!.widths[0].left).toBe(.5);
    expect(store.get(doc.id)!.undo.length).toBe(before+1);
    await press("z",{ctrlKey:true});
    await waitFor(()=>expect(shape(doc.id).kind).toBe("Stroke"));
  });

  test("Alt changes one side and marker positions can be dragged",async()=>{
    const doc=await drawing();
    await addMarker();
    await waitFor(()=>expect(path(doc.id).strokeStyle!.widths).toHaveLength(3));
    const right=path(doc.id).strokeStyle!.widths[1].right;
    await event("pointerDown",handle("left"),200,101);
    await event("pointerMove",getCanvas(),200,125,{altKey:true});
    await event("pointerUp",getCanvas(),200,125,{altKey:true});
    await waitFor(()=>expect(path(doc.id).strokeStyle!.widths[1].left*path(doc.id).width).toBeCloseTo(25));
    expect(path(doc.id).strokeStyle!.widths[1].right).toBe(right);
    await event("pointerDown",handle("center"),200,100);
    await event("pointerMove",getCanvas(),250,100);
    await event("pointerUp",getCanvas(),250,100);
    await waitFor(()=>expect(path(doc.id).strokeStyle!.widths[1].position).toBeCloseTo(.75));
  });

  test("cancelled and secondary-pointer gestures do not change artwork",async()=>{
    const doc=await drawing();
    await event("pointerDown",getCanvas().querySelector("polyline")!,200,100);
    await event("pointerMove",getCanvas(),200,140,{pointerId:2});
    await event("pointerUp",getCanvas(),200,140,{pointerId:2});
    expect(shape(doc.id).kind).toBe("Stroke");
    await event("pointerMove",getCanvas(),200,120);
    await event("pointerCancel",getCanvas(),200,120);
    await flush();
    expect(shape(doc.id).kind).toBe("Stroke");
    expect(Number(handle("left").getAttribute("cy"))).toBeLessThan(105);
  });

  test("Escape cancels a width drag without adding a marker",async()=>{
    const doc=await drawing();
    const before=store.get(doc.id)!.undo.length;
    await event("pointerDown",getCanvas().querySelector("polyline")!,200,100);
    await event("pointerMove",getCanvas(),200,125);
    await press("Escape");
    await event("pointerUp",getCanvas(),200,125);
    expect(shape(doc.id).kind).toBe("Stroke");
    expect(store.get(doc.id)!.undo.length).toBe(before);
  });

  test("uses the final pointer position when the last move is coalesced",async()=>{
    const doc=await drawing();
    await event("pointerDown",getCanvas().querySelector("polyline")!,200,100);
    await event("pointerUp",getCanvas(),200,125);
    await waitFor(()=>expect(path(doc.id).strokeStyle!.widths[1].left*path(doc.id).width).toBeCloseTo(25));
  });

  test("keeps the final preview visible while a save is pending",async()=>{
    const doc=await drawing();
    const replace=documents.docReplaceShape;
    let resume!:()=>void;
    const pending=new Promise<void>(resolve=>{resume=resolve;});
    vi.spyOn(documents,"docReplaceShape").mockImplementation(async(...args)=>{await pending;return replace(...args);});
    try {
      await event("pointerDown",getCanvas().querySelector("polyline")!,200,100);
      await event("pointerMove",getCanvas(),200,125);
      await event("pointerUp",getCanvas(),200,125);
      expect(shape(doc.id).kind).toBe("Stroke");
      expect(Number(handle("left").getAttribute("cy"))).toBeCloseTo(125);
    } finally { await act(async()=>{resume();await pending;}); }
    await waitFor(()=>expect(path(doc.id).strokeStyle!.widths[1].left*path(doc.id).width).toBeCloseTo(25));
    expect(Number(handle("left").getAttribute("cy"))).toBeCloseTo(125);
  });

  test("keyboard deletion removes a marker without deleting the stroke",async()=>{
    const doc=await drawing();
    await addMarker();
    await waitFor(()=>expect(path(doc.id).strokeStyle!.widths).toHaveLength(3));
    await act(async()=>{fireEvent.keyDown(handle("left"),{key:"Delete",bubbles:true});});
    await waitFor(()=>expect(path(doc.id).strokeStyle!.widths).toHaveLength(2));
    expect(store.get(doc.id)!.doc.scenes[0].layers[0].keys[0].shapes).toHaveLength(1);
  });

  test("locked layers reject width changes",async()=>{
    const doc=await drawing();
    await act(async()=>{fireEvent.click(screen.getByRole("button",{name:"Lock layer"}));});
    await event("pointerDown",getCanvas().querySelector("polyline")!,200,100);
    await event("pointerMove",getCanvas(),200,120);
    await event("pointerUp",getCanvas(),200,120);
    expect(shape(doc.id).kind).toBe("Stroke");
  });
});
