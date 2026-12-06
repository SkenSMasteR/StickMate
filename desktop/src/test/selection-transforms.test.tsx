import { describe, expect, test } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { docDraw, docMeasureShapes, docReplaceShape, docSetTransform, shapeBounds } from "@/lib/document";
import type { Shape } from "@/lib/document";
import { docCreateSymbol, docPlaceSymbol } from "@/lib/symbols";
import en from "@/i18n/en.json";
import { store } from "./backend";
import { click, drag, flush, getCanvas, press, renderEditor } from "./utils";

function source(id: string): Shape[] { return store.get(id)!.doc.scenes[0].layers[0].keys[0].shapes; }

async function symbolScene(hidden = false) {
  const { doc } = await renderEditor();
  const created = await docCreateSymbol(doc.id, "Face", "graphic");
  const symbol = created.symbols![0];
  await docDraw(doc.id, `symbol:${symbol.id}`, symbol.layers[0].id, 0,
    { kind: "Rect", x: -20, y: -10, w: 40, h: 20, fill: "#ff0000", stroke: "none", width: 0 });
  await docPlaceSymbol(doc.id, doc.scenes[0].id, doc.scenes[0].layers[0].id, 0, symbol.id, { x: 100, y: 100 });
  if (hidden) {
    const shape = source(doc.id)[0];
    if (shape.kind !== "Instance") throw Error("missing instance");
    await docReplaceShape(doc.id, doc.scenes[0].id, doc.scenes[0].layers[0].id, 0, 0, { ...shape, visible: false });
    await docDraw(doc.id, doc.scenes[0].id, doc.scenes[0].layers[0].id, 0,
      { kind: "Rect", x: 300, y: 100, w: 60, h: 30, fill: "#00ff00", stroke: "none", width: 0 });
  }
  await act(async () => { await emit("editor-open", doc.id); });
  await flush(); await press("v");
  return doc;
}

function commit(label: string, value: number) {
  const field = screen.getByLabelText(label);
  fireEvent.change(field, { target: { value: String(value) } });
  fireEvent.keyDown(field, { key: "Enter" });
}

describe("selection transforms", () => {
  test("moving a non-scaling stroke keeps its preview and committed paint consistent", async () => {
    const { doc } = await renderEditor();
    const scene = doc.scenes[0], layer = scene.layers[0];
    await docDraw(doc.id, scene.id, layer.id, 0, { kind: "Path", nodes: [10, 50].map(x => ({ point: { x, y: 10 }, handle_in: null, handle_out: null })),
      closed: false, fill: "none", stroke: "#000000", width: 4,
      strokeStyle: { cap: "butt", join: "round", miterLimit: 3, scaleMode: "none", matrix: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, widths: [] } });
    await docSetTransform(doc.id, scene.id, layer.id, 0, { x: 20, y: 20, rotation: 0, scale: 3, opacity: 1 });
    await act(async () => { await emit("editor-open", doc.id); });
    await flush(); await press("v");
    const selector = '[data-native-stroke="none"]';
    await click(getCanvas().querySelector(selector)!, [100, 50]);
    const base = { pointerId: 1, button: 0, buttons: 1, bubbles: true };
    await act(async () => { fireEvent.pointerDown(getCanvas().querySelector(selector)!, { ...base, clientX: 100, clientY: 50 }); });
    await act(async () => { fireEvent.pointerMove(getCanvas(), { ...base, clientX: 130, clientY: 50 }); });
    const preview = getCanvas().querySelector(selector)!;
    expect(preview.getAttribute("transform")).toContain("0.3333333333333333");
    const previewPath = preview.getAttribute("d");
    expect(source(doc.id)[0]).toMatchObject({ nodes: [{ point: { x: 10, y: 10 } }, { point: { x: 50, y: 10 } }] });
    await act(async () => { fireEvent.pointerUp(getCanvas(), { ...base, buttons: 0, clientX: 130, clientY: 50 }); });
    await waitFor(() => {
      const shape = source(doc.id)[0];
      if (shape.kind !== "Path") throw new Error("missing stroke");
      expect(shape.nodes[0].point.x).toBeCloseTo(20);
      expect(shape.nodes[1].point.x).toBeCloseTo(60);
    });
    await flush();
    const numbers = (value: string | null) => value!.match(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi)!.map(Number);
    const before = numbers(previewPath), after = numbers(getCanvas().querySelector(selector)!.getAttribute("d"));
    expect(after).toHaveLength(before.length);
    after.forEach((value, index) => expect(value).toBeCloseTo(before[index]));
  });

  test("numeric width uses symbol artwork and resizes an instance without changing its definition", async () => {
    const doc = await symbolScene();
    await click(getCanvas().querySelector("[data-group]")!, [100, 100]);
    await waitFor(() => expect((screen.getByLabelText(en["editor.selectionWidth"]) as HTMLInputElement).value).toBe("40"));
    expect((screen.getByLabelText(en["editor.selectionX"]) as HTMLInputElement).value).toBe("80");
    const before = structuredClone(store.get(doc.id)!.doc.symbols);
    commit(en["editor.selectionWidth"], 80);
    await waitFor(() => expect(source(doc.id)[0]).toMatchObject({ kind: "Instance", matrix: { a: 2, e: 100 } }));
    expect(store.get(doc.id)!.doc.symbols).toEqual(before);
    await press("z", { ctrlKey: true });
    await waitFor(() => expect(source(doc.id)[0]).toMatchObject({ matrix: { a: 1 } }));
  }, 30000);

  test("an invisible instance cannot redirect selection or deletion to the wrong object", async () => {
    const doc = await symbolScene(true);
    const hidden = structuredClone(source(doc.id)[0]);
    await click(getCanvas().querySelector('rect[fill="#00ff00"]')!, [320, 110]);
    await waitFor(() => expect((screen.getByLabelText(en["editor.selectionWidth"]) as HTMLInputElement).value).toBe("60"));
    await press("Delete");
    await waitFor(() => expect(source(doc.id)).toHaveLength(1));
    expect(source(doc.id)[0]).toEqual(hidden);
    await press("z", { ctrlKey: true });
    await waitFor(() => expect(source(doc.id)).toHaveLength(2));
  }, 30000);

  test("flip controls use the artwork center, retain symbol references, and add one undo step", async () => {
    const doc = await symbolScene();
    await click(getCanvas().querySelector("[data-group]")!, [100, 100]);
    await waitFor(() => expect(screen.getByLabelText(en["editor.selectionWidth"])).toBeTruthy());
    const undo = store.get(doc.id)!.undo.length;
    fireEvent.click(screen.getByRole("button", { name: en["transform.flipHorizontal"] }));
    await waitFor(() => expect(source(doc.id)[0]).toMatchObject({ kind: "Instance", matrix: { a: -1, e: 100, f: 100 } }));
    expect(store.get(doc.id)!.undo).toHaveLength(undo + 1);
    expect(store.get(doc.id)!.doc.symbols).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: en["transform.flipVertical"] }));
    await waitFor(() => expect(source(doc.id)[0]).toMatchObject({ matrix: { a: -1, d: -1, e: 100, f: 100 } }));
  }, 30000);

  test("the inspector rotates an ellipse by an arbitrary angle into an editable path", async () => {
    const { doc } = await renderEditor();
    await press("o"); await drag(getCanvas(), [[100, 100], [200, 160]]);
    await press("v"); await click(getCanvas().querySelector("ellipse")!, [150, 130]);
    commit(en["transform.rotateBy"], 37);
    fireEvent.click(screen.getByRole("button", { name: en["transform.rotate"] }));
    await waitFor(() => expect(source(doc.id)[0].kind).toBe("Path"));
    const bounds = shapeBounds(source(doc.id)[0]);
    expect(bounds.x + bounds.w / 2).toBeCloseTo(150);
    expect(bounds.y + bounds.h / 2).toBeCloseTo(130);
  }, 30000);

  test("stage alignment compensates for the selected layer's rotation and scale", async () => {
    const doc = await symbolScene();
    await docSetTransform(doc.id, doc.scenes[0].id, doc.scenes[0].layers[0].id, 0,
      { x: 100, y: 50, rotation: 90, scale: 2, opacity: 1 });
    await act(async () => { await emit("editor-open", doc.id); }); await flush();
    await click(getCanvas().querySelector("[data-group]")!, [-100, 250]);
    fireEvent.click(screen.getByRole("button", { name: en["align.stage"] }));
    fireEvent.click(screen.getByRole("button", { name: en["command.alignRight"] }));
    await waitFor(async () => {
      const bounds = await docMeasureShapes(doc.id, doc.scenes[0].id, doc.scenes[0].layers[0].id, 0, [0]);
      expect(100 - 2 * bounds[0].y).toBeCloseTo(800);
    });
  }, 30000);
});
