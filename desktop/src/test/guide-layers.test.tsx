import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { expect, test } from "vitest";
import en from "@/i18n/en.json";
import { docAddFolder, docAddLayer, docDraw, docEvaluate, docNew, docSetLayerGuide, docUndo } from "@/lib/document";
import type { Shape } from "@/lib/document";
import { docCreateSymbol, docPlaceSymbol } from "@/lib/symbols";
import { installBackend, store } from "./backend";
import { drag, flush, getCanvas, press, renderEditor } from "./utils";

const reference: Shape = { kind: "Rect", x: 10, y: 20, w: 40, h: 30, fill: "#00aaff", stroke: "none", width: 0 };
const referenceOn = (root: ParentNode) => root.querySelector('rect[fill="#00aaff"]');

test("guide controls preserve editor artwork and support undo without publishing it", async () => {
  const { doc } = await renderEditor();
  const scene = doc.scenes[0], layer = scene.layers[0];
  await docDraw(doc.id, scene.id, layer.id, 0, reference);
  await act(async () => { await emit("editor-open", doc.id); });
  await flush();
  fireEvent.click(screen.getByRole("checkbox", { name: en["editor.guideLayer"] }));
  await waitFor(() => expect(store.get(doc.id)!.doc.scenes[0].layers[0].guide).toBe(true));
  await waitFor(() => expect(referenceOn(getCanvas())).not.toBeNull());
  expect(screen.getByRole("img", { name: en["editor.guideLayer"] })).toBeTruthy();
  expect((await docEvaluate(doc.id, scene.id, 0, 0))[0].layers).toHaveLength(0);
  expect((await docEvaluate(doc.id, scene.id, 0, 0, true))[0].layers).toHaveLength(1);
  await press("z", { ctrlKey: true });
  await waitFor(() => expect(Boolean(store.get(doc.id)!.doc.scenes[0].layers[0].guide)).toBe(false));
  expect((await docEvaluate(doc.id, scene.id, 0, 0))[0].layers).toHaveLength(1);
  await press("z", { ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(store.get(doc.id)!.doc.scenes[0].layers[0].guide).toBe(true));
});

test("a guide's eye control hides and restores its editor reference", async () => {
  const { doc } = await renderEditor();
  const scene = doc.scenes[0], layer = scene.layers[0];
  await docDraw(doc.id, scene.id, layer.id, 0, reference);
  await docSetLayerGuide(doc.id, scene.id, layer.id, true);
  await act(async () => { await emit("editor-open", doc.id); });
  await waitFor(() => expect(referenceOn(getCanvas())).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: en["editor.hideLayer"] }));
  await waitFor(() => expect(Boolean(referenceOn(getCanvas()))).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: en["editor.showLayer"] }));
  await waitFor(() => expect(referenceOn(getCanvas())).not.toBeNull());
  expect((await docEvaluate(doc.id, scene.id, 0, 0))[0].layers).toHaveLength(0);
});

test("symbol guides appear in symbol editing and stay out of stage instances", async () => {
  const { doc } = await renderEditor();
  const created = await docCreateSymbol(doc.id, "Guided symbol", "graphic");
  const symbol = created.symbols![0], timeline = `symbol:${symbol.id}`;
  await docDraw(doc.id, timeline, symbol.layers[0].id, 0, reference);
  await docSetLayerGuide(doc.id, timeline, symbol.layers[0].id, true);
  const withArt = await docAddLayer(doc.id, timeline, "Art");
  const art = withArt.symbols![0].layers.find(layer => layer.id !== symbol.layers[0].id)!;
  await docDraw(doc.id, timeline, art.id, 0, { ...reference, x: 100, fill: "#ff0000" });
  await docPlaceSymbol(doc.id, doc.scenes[0].id, doc.scenes[0].layers[0].id, 0, symbol.id, { x: 200, y: 200 });
  await act(async () => { await emit("editor-open", doc.id); });
  await flush();
  expect(referenceOn(getCanvas())).toBeNull();
  expect(getCanvas().querySelector('rect[fill="#ff0000"]')).not.toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: en["panel.library"] }));
  await flush();
  const library = within(document.querySelector("[data-library]") as HTMLElement);
  fireEvent.click(library.getByRole("option", { name: /Guided symbol/ }));
  fireEvent.click(library.getByRole("button", { name: en["library.edit"] }));
  await waitFor(() => expect(referenceOn(document.querySelector('svg[viewBox="-400 -300 800 600"]')!)).not.toBeNull());
  expect((await docEvaluate(doc.id, timeline, 0, 0))[0].layers).toHaveLength(1);
});

test("the guide command offers leaf layers and changes their publishing role", async () => {
  const { doc } = await renderEditor();
  const added = await docAddFolder(doc.id, doc.scenes[0].id, "References");
  const folder = added.scenes[0].layers.find(layer => layer.folder)!;
  await act(async () => { await emit("editor-open", doc.id); });
  await flush();
  await press("k", { ctrlKey: true });
  fireEvent.change(screen.getByRole("combobox"), { target: { value: en["command.layerGuide"] } });
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
  await screen.findByLabelText(en["palette.arg.layerType"]);
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByLabelText(en["palette.arg.layer"]).querySelector(`option[value="${folder.id}"]`)).toBeNull();
  fireEvent.change(within(dialog).getByLabelText(en["palette.arg.layerType"]), { target: { value: "on" } });
  fireEvent.click(within(dialog).getByRole("button", { name: en["palette.run"] }));
  await waitFor(() => expect(store.get(doc.id)!.doc.scenes[0].layers.find(layer => layer.id === doc.scenes[0].layers[0].id)!.guide).toBe(true));
});

test("drawing on a guide remains live in the editor and absent from publishing", async () => {
  const { doc } = await renderEditor();
  fireEvent.click(screen.getByRole("checkbox", { name: en["editor.guideLayer"] }));
  await waitFor(() => expect(store.get(doc.id)!.doc.scenes[0].layers[0].guide).toBe(true));
  await press("r");
  await drag(getCanvas(), [[100, 100], [200, 150]]);
  await waitFor(() => expect(store.get(doc.id)!.doc.scenes[0].layers[0].keys[0].shapes).toHaveLength(1));
  expect(getCanvas().querySelector('rect[x="100"][y="100"][width="100"][height="50"]')).not.toBeNull();
  expect((await docEvaluate(doc.id, doc.scenes[0].id, 0, 0))[0].layers).toHaveLength(0);
});

test("publishing a former guide releases changed clipping links and undo restores them", async () => {
  installBackend("editor");
  const doc = await docNew("Guide masks", 800, 600, 24, "#ffffff");
  const scene = store.get(doc.id)!.doc.scenes[0], base = scene.layers[0];
  scene.layers = [
    { ...structuredClone(base), id: "mask", maskProvider: true },
    { ...structuredClone(base), id: "reference", guide: true },
    { ...structuredClone(base), id: "art", masked: true }
  ];
  const changed = await docSetLayerGuide(doc.id, scene.id, "reference", false);
  expect(changed.scenes[0].layers[2].masked).toBe(false);
  expect((await docEvaluate(doc.id, scene.id, 0, 0))[0].layers.find(layer => layer.id === "art")!.mask).toBeNull();
  const restored = await docUndo(doc.id);
  expect(restored.scenes[0].layers[1].guide).toBe(true);
  expect(restored.scenes[0].layers[2].masked).toBe(true);
  expect((await docEvaluate(doc.id, scene.id, 0, 0))[0].layers.find(layer => layer.id === "art")!.mask).not.toBeNull();
});

test("inactive guides let pointer events through and selected guides remain editable", async () => {
  const { doc } = await renderEditor();
  const scene = store.get(doc.id)!.doc.scenes[0], art = scene.layers[0];
  art.name = "Art";
  art.keys[0].shapes = [{ ...reference, fill: "#ff0000" }];
  const guide = { ...structuredClone(art), id: "reference", name: "Reference", guide: true };
  guide.keys[0].shapes = [reference];
  scene.layers.unshift(guide);
  await act(async () => { await emit("editor-open", doc.id); });
  await flush(); await press("v");
  fireEvent.click(screen.getAllByRole("button", { name: "Art" })[0]);
  const element = () => getCanvas().querySelector('g[data-guide="true"]');
  await waitFor(() => expect(element()?.getAttribute("pointer-events")).toBe("none"));
  fireEvent.click(screen.getAllByRole("button", { name: "Reference" })[0]);
  await waitFor(() => expect(element()?.getAttribute("pointer-events")).toBeNull());
});
