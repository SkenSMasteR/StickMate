import type { Document } from "./document";

export class PanelSnapshotCache {
  private last: { id: string; json: string } | null = null;

  clear(): void {
    this.last = null;
  }

  shouldSend(id: string, document: Document, enabled: boolean): boolean {
    if (!enabled) {
      this.clear();
      return false;
    }
    const json = JSON.stringify(document);
    if (this.last?.id === id && this.last.json === json) return false;
    this.last = { id, json };
    return true;
  }
}
