import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { expect, test } from "vitest";
import { defaultSymbolFilter, type Shape } from "@/lib/document";
import { symbolBlurKernel, symbolFilterPadding } from "@/lib/symbol-filters";
import { store } from "./backend";
import { flush, getCanvas, press, renderEditor } from "./utils";

test("filter kernels preserve directional support and stage pixel scaling", () => {
  expect(symbolBlurKernel(1, 4)).toBeNull();
  expect(symbolBlurKernel(5, 2)).toEqual({ weights: Array(9).fill(1), divisor: 9 });
  const fractional = symbolBlurKernel(2.5)!;
  expect(fractional.weights).toEqual([191 / 255, 1, 191 / 255]);
  expect(fractional.divisor).toBe(2.5);
  expect(symbolBlurKernel(1000)!.weights).toHaveLength(255);
  const blur = { ...defaultSymbolFilter("blur"), blurX: 5, blurY: 1, quality: 3 };
  const shadow = { ...defaultSymbolFilter("drop-shadow"), blurX: 1, blurY: 1, angle: 0, distance: 7 };
  expect(symbolFilterPadding([blur, shadow], 2)).toEqual({ x: 13, y: 0 });
  expect(symbolFilterPadding([{ ...blur, enabled: false }])).toEqual({ x: 0, y: 0 });
});

test("symbol filters edit, disable and undo without changing shared artwork", async () => {
  const { doc } = await renderEditor();
  const state = store.get(doc.id)!;
  const layer = state.doc.scenes[0].layers[0];
  const art: Shape = { kind: "Rect", x: 20, y: 20, w: 40, h: 40, fill: "#ff0000", stroke: "none", width: 0 };
  state.doc.symbols = [{ id: "filtered", name: "Filtered", kind: "graphic",
    layers: [{ ...layer, id: "art", keys: [{ ...layer.keys[0], shapes: [art] }] }] }];
  layer.keys[0].shapes = [{ kind: "Instance", symbol: "filtered", name: "", visible: true,
    firstFrame: 0, looping: "singleFrame" }];
  await act(async () => { await emit("editor-open", doc.id); });
  await press("v");
  await act(async () => {
    fireEvent.pointerDown(getCanvas().querySelector("[data-group]")!, { pointerId: 1, button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerUp(getCanvas(), { pointerId: 1, button: 0, clientX: 20, clientY: 20 });
  });
  await flush();
  await act(async () => { fireEvent.change(screen.getByLabelText("Add symbol filter"), { target: { value: "glow" } }); });
  const convolutions = () => getCanvas().querySelectorAll("feConvolveMatrix");
  await waitFor(() => expect(convolutions()).toHaveLength(2));
  const input = screen.getByLabelText("Horizontal blur");
  await act(async () => {
    fireEvent.change(input, { target: { value: "9" } });
    fireEvent.blur(input);
  });
  await waitFor(() => expect(convolutions()[0].getAttribute("order")).toBe("9 1"));
  await act(async () => { fireEvent.click(screen.getByLabelText("Enabled")); });
  await waitFor(() => expect(convolutions()).toHaveLength(0));
  await press("z", { ctrlKey: true });
  await waitFor(() => expect(convolutions()[0].getAttribute("order")).toBe("9 1"));
  await press("z", { ctrlKey: true });
  await waitFor(() => expect(convolutions()[0].getAttribute("order")).toBe("5 1"));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Remove filter", hidden: true })); });
  await waitFor(() => expect(getCanvas().querySelector("[data-symbol-filter]")).toBeNull());
  expect(store.get(doc.id)!.doc.symbols![0].layers[0].keys[0].shapes).toEqual([art]);
});
