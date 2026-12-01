import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { expect, test } from "vitest";
import type { Shape } from "@/lib/document";
import { store } from "./backend";
import { flush, getCanvas, press, renderEditor } from "./utils";

test("symbol color controls update isolated SVG output and support undo and reset", async () => {
  const { doc } = await renderEditor();
  const state = store.get(doc.id)!;
  const layer = state.doc.scenes[0].layers[0];
  const art: Shape = { kind: "Rect", x: 20, y: 20, w: 40, h: 40, fill: "#ff0000", stroke: "none", width: 0 };
  state.doc.symbols = [{
    id: "colored", name: "Colored", kind: "graphic",
    layers: [{ ...layer, id: "art", keys: [{ ...layer.keys[0], shapes: [art] }] }]
  }];
  layer.keys[0].shapes = [{
    kind: "Instance", symbol: "colored", name: "", visible: true, firstFrame: 0, looping: "singleFrame",
    color: { mult: [1, 1, 1, 0.25], offset: [0, 0, 0, 0] }
  }];
  await act(async () => { await emit("editor-open", doc.id); });
  const alpha = () => Number(getCanvas().querySelector("feColorMatrix")?.getAttribute("values")?.split(" ")[18]);
  await waitFor(() => expect(alpha()).toBe(0.25));
  await press("v");
  await act(async () => {
    fireEvent.pointerDown(getCanvas().querySelector("[data-group]")!, { pointerId: 1, button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerUp(getCanvas(), { pointerId: 1, button: 0, clientX: 20, clientY: 20 });
  });
  await flush();
  const input = screen.getByLabelText("Alpha (%)");
  await act(async () => {
    fireEvent.change(input, { target: { value: "50" } });
    fireEvent.blur(input);
  });
  await waitFor(() => expect(alpha()).toBe(0.5));
  await press("z", { ctrlKey: true });
  await waitFor(() => expect(alpha()).toBe(0.25));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Reset color effect", hidden: true })); });
  await waitFor(() => expect(getCanvas().querySelector("feColorMatrix")).toBeNull());
});
