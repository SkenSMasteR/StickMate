import { describe, expect, test } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { docDraw, docGet, docNew, docSetTransform } from "@/lib/document";
import { docCreateSymbol, docPlaceSymbol, resolveTimeline } from "@/lib/symbols";
import { docCopyShapes, docPasteShapes } from "@/lib/shapes";
import { cloneLayout, defaultLayout, validateLayout } from "@/lib/workspace-presets";
import en from "@/i18n/en.json";
import { store } from "./backend";
import { drag, flush, getCanvas, press, renderEditor } from "./utils";

async function library() {
  fireEvent.click(screen.getByRole("tab", { name: en["panel.library"] }));
  await flush();
  return within(document.querySelector("[data-library]") as HTMLElement);
}

describe("symbol library", () => {
  test("migrates existing layouts while retaining panel positions and sizes", () => {
    const layout = cloneLayout(defaultLayout);
    layout.zones.right = layout.zones.right.filter((panel) => panel !== "library");
    layout.sizes.right = 350;
    layout.zones.left.push(layout.zones.right.shift()!);
    const result = validateLayout(layout);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.layout.zones.left).toEqual(layout.zones.left);
      expect(result.layout.zones.right).toEqual([...layout.zones.right, "library"]);
      expect(result.layout.sizes.right).toBe(350);
    }
  });

  test("converts artwork, edits the shared timeline, and returns to its stage selection", async () => {
    const { doc } = await renderEditor();
    await press("r"); await drag(getCanvas(), [[100, 100], [200, 200]]);
    await press("v");
    await drag(getCanvas(), [[90, 90], [210, 210]]);
    const panel = await library();
    fireEvent.click(panel.getByRole("button", { name: en["library.convert"] }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(en["library.name"]), { target: { value: "Face" } });
    fireEvent.click(within(dialog).getByRole("button", { name: en["library.convert"] }));
    await waitFor(() => expect(store.get(doc.id)!.doc.symbols).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(panel.getByRole("option", { name: /Face/ })); await flush();
    fireEvent.click(panel.getByRole("button", { name: en["library.place"] }));
    await waitFor(() => expect(store.get(doc.id)!.doc.scenes[0].layers[0].keys[0].shapes).toHaveLength(2));
    fireEvent.click(panel.getByRole("button", { name: en["library.edit"] })); await flush();
    const canvas = document.querySelector('svg[viewBox="-400 -300 800 600"]')!;
    expect(canvas).toBeTruthy();
    expect(canvas.querySelector("[data-symbol-origin]")).toBeTruthy();
    await press("l"); await drag(canvas, [[400, 300], [500, 350]]);
    await waitFor(() => expect(store.get(doc.id)!.doc.symbols![0].layers[0].keys[0].shapes).toHaveLength(2));
    const line = store.get(doc.id)!.doc.symbols![0].layers[0].keys[0].shapes[1];
    expect(line.kind).toBe("Stroke");
    if (line.kind === "Stroke") expect(line.points[0]).toEqual({ x: 0, y: 0 });
    fireEvent.click(screen.getByRole("button", { name: en["library.back"] })); await flush();
    expect(getCanvas()).toBeTruthy();
    await waitFor(() => expect(getCanvas().querySelectorAll('path[data-native-stroke][stroke="#000000"]')).toHaveLength(4));
    expect(store.get(doc.id)!.doc.scenes).toHaveLength(1);
    await press("v");
    fireEvent.doubleClick(getCanvas().querySelector("[data-group]")!); await flush();
    expect(document.querySelector("[data-symbol-navigation]")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: en["library.back"] })); await flush();
    fireEvent.click(panel.getByRole("button", { name: en["library.delete"] }));
    let confirmation = await screen.findByRole("dialog");
    fireEvent.click(within(confirmation).getByRole("button", { name: en["editor.cancel"] })); await flush();
    expect(store.get(doc.id)!.doc.symbols).toHaveLength(1);
    fireEvent.click(panel.getByRole("button", { name: en["library.delete"] }));
    confirmation = await screen.findByRole("dialog");
    fireEvent.click(within(confirmation).getByRole("button", { name: en["library.delete"] }));
    await waitFor(() => expect(store.get(doc.id)!.doc.symbols).toHaveLength(0));
    expect(store.get(doc.id)!.doc.scenes[0].layers[0].keys[0].shapes).toHaveLength(0);
    await press("z", { ctrlKey: true });
    await waitFor(() => expect(store.get(doc.id)!.doc.symbols).toHaveLength(1));
    expect(store.get(doc.id)!.doc.scenes[0].layers[0].keys[0].shapes).toHaveLength(2);
  }, 30000);

  test("creates an empty clip, prevents recursive placement, and survives undo while editing", async () => {
    const { doc } = await renderEditor();
    const panel = await library();
    fireEvent.click(panel.getByRole("button", { name: en["library.new"] }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(en["library.name"]), { target: { value: "Walk" } });
    fireEvent.change(within(dialog).getByLabelText(en["library.kind"]), { target: { value: "movieClip" } });
    fireEvent.click(within(dialog).getByRole("button", { name: en["library.new"] }));
    await waitFor(() => expect(store.get(doc.id)!.doc.symbols?.[0].kind).toBe("movieClip"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(panel.getByRole("option", { name: /Walk/ })); await flush();
    fireEvent.click(panel.getByRole("button", { name: en["library.edit"] })); await flush();
    expect((panel.getByRole("button", { name: en["library.place"] }) as HTMLButtonElement).disabled).toBe(true);
    await press("z", { ctrlKey: true });
    await waitFor(() => expect(getCanvas()).toBeTruthy());
    expect(document.querySelector("[data-symbol-navigation]")).toBeNull();
  }, 30000);

  test("pastes shared symbols across projects without binding unrelated IDs", async () => {
    const { doc } = await renderEditor();
    const created = await docCreateSymbol(doc.id, "Head", "graphic");
    const symbol = created.symbols![0];
    await docDraw(doc.id, `symbol:${symbol.id}`, symbol.layers[0].id, 0, { kind: "Stroke", points: [{ x: -10, y: 0 }, { x: 10, y: 0 }], color: "#000000", width: 2 });
    await docPlaceSymbol(doc.id, doc.scenes[0].id, doc.scenes[0].layers[0].id, 0, symbol.id, { x: 100, y: 100 });
    const clip = await docCopyShapes(doc.id, doc.scenes[0].id, doc.scenes[0].layers[0].id, 0, [0]);
    const other = await docNew("Other", 800, 600, 24, "#ffffff");
    const pasted = await docPasteShapes(other.id, other.scenes[0].id, other.scenes[0].layers[0].id, 0, clip);
    const placed = pasted.document.scenes[0].layers[0].keys[0].shapes[0];
    expect(placed.kind).toBe("Instance");
    if (placed.kind !== "Instance") return;
    expect(placed.symbol).not.toBe(symbol.id);
    expect(pasted.document.symbols?.[0].id).toBe(placed.symbol);
    expect(resolveTimeline(pasted.document, `symbol:${placed.symbol}`)?.layers[0].keys[0].shapes).toHaveLength(1);
    const same = await docPasteShapes(doc.id, doc.scenes[0].id, doc.scenes[0].layers[0].id, 0, clip);
    expect(same.document.symbols).toHaveLength(1);
    expect((await docGet(other.id)).symbols).toHaveLength(1);
  }, 30000);

  test("places an instance at the stage center through a transformed layer", async () => {
    const { doc } = await renderEditor();
    await docCreateSymbol(doc.id, "Head", "graphic");
    await docSetTransform(doc.id, doc.scenes[0].id, doc.scenes[0].layers[0].id, 0,
      { x: 100, y: 50, rotation: 90, scale: 2, opacity: 1 });
    await act(async () => { await emit("editor-open", doc.id); });
    await waitFor(() => expect(getCanvas().querySelector('g[transform="translate(100 50) rotate(90) scale(2)"]')).toBeTruthy());
    const panel = await library();
    fireEvent.click(panel.getByRole("option", { name: /Head/ })); await flush();
    fireEvent.click(panel.getByRole("button", { name: en["library.place"] }));
    await waitFor(() => expect(store.get(doc.id)!.doc.scenes[0].layers[0].keys[0].shapes).toHaveLength(1));
    const placed = store.get(doc.id)!.doc.scenes[0].layers[0].keys[0].shapes[0];
    expect(placed.kind).toBe("Instance");
    if (placed.kind === "Instance") {
      expect(placed.matrix?.e).toBeCloseTo(125);
      expect(placed.matrix?.f).toBeCloseTo(-150);
    }
  }, 30000);
});
