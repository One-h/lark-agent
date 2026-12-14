import { db } from "./context.js";

// A retry sweep can run while a CLI child still owns a row. SQLite remains
// authoritative across restarts; these per-store leases cover only live I/O.
const active = new WeakMap<typeof db, Map<string, Promise<unknown>>>();

export function hasActiveLarkDeliveries(): boolean {
  return Boolean(active.get(db)?.size);
}

export function deliveryRunning(key: string): boolean {
  return active.get(db)?.has(key) ?? false;
}

export function runDelivery<T>(key: string, busy: T, operation: () => Promise<T>): Promise<T> {
  const database = db;
  let entries = active.get(database);
  if (!entries) { entries = new Map(); active.set(database, entries); }
  if (entries.has(key)) return Promise.resolve(busy);
  const task = Promise.resolve().then(() =>
    database === db && database.open ? operation() : busy
  ).finally(() => entries.delete(key));
  entries.set(key, task);
  return task;
}

export async function drainLarkDeliveries(): Promise<void> {
  const entries = active.get(db);
  while (entries?.size) await Promise.allSettled([...entries.values()]);
}
