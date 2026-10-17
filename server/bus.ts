import { EventEmitter } from "node:events";
// "update" is emitted whenever indexed data changes; the API turns it into server-sent events.
export const bus = new EventEmitter();
bus.setMaxListeners(10_000);
export const announce = (what: string, marketId?: number) => bus.emit("update", { what, marketId, ts: Date.now() });
export const log = (scope: string, ...a: unknown[]) => console.log(new Date().toISOString(), `[${scope}]`, ...a);
