import { expect, test } from "vitest";
import type { Document } from "@/lib/document";
import { PanelSnapshotCache } from "@/lib/panel-sync";

const document = (id: string): Document => ({ id, name: id, width: 100, height: 100, fps: 24,
  background: "#ffffff", scenes: [], symbols: [], sounds: [] });

test("disabled synchronization avoids reading or serializing the project", () => {
  const cache = new PanelSnapshotCache();
  const doc = document("drawing");
  Object.defineProperty(doc, "scenes", { get: () => { throw new Error("project was serialized"); } });
  expect(cache.shouldSend(doc.id, doc, false)).toBe(false);
});

test("matching snapshots stop echoes and changed content is sent", () => {
  const cache = new PanelSnapshotCache();
  const doc = document("drawing");
  expect(cache.shouldSend(doc.id, doc, true)).toBe(true);
  expect(cache.shouldSend(doc.id, structuredClone(doc), true)).toBe(false);
  expect(cache.shouldSend(doc.id, { ...doc, name: "Edited" }, true)).toBe(true);
});

test("switching back to an unchanged project updates panel context", () => {
  const cache = new PanelSnapshotCache();
  const first = document("first"), second = document("second");
  expect(cache.shouldSend(first.id, first, true)).toBe(true);
  expect(cache.shouldSend(second.id, second, true)).toBe(true);
  expect(cache.shouldSend(first.id, first, true)).toBe(true);
});

test("disabling and clearing synchronization release the remembered snapshot", () => {
  const cache = new PanelSnapshotCache();
  const doc = document("drawing");
  expect(cache.shouldSend(doc.id, doc, true)).toBe(true);
  expect(cache.shouldSend(doc.id, doc, false)).toBe(false);
  expect(cache.shouldSend(doc.id, doc, true)).toBe(true);
  cache.clear();
  expect(cache.shouldSend(doc.id, doc, true)).toBe(true);
});
