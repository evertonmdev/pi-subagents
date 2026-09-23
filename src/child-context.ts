import { AsyncLocalStorage } from "node:async_hooks";

export interface ChildSessionInfo {
  isChild: true;
  agentId?: string;
  type?: string;
  allowedTools?: () => Set<string>;
  projectTaskId?: string;
}

const childSessionContext = new AsyncLocalStorage<ChildSessionInfo | boolean>();

export function inChildSessionContext(): boolean {
  const store = childSessionContext.getStore();
  return store === true || (typeof store === "object" && store !== null && store.isChild === true);
}

export function getChildSessionInfo(): ChildSessionInfo | undefined {
  const store = childSessionContext.getStore();
  return typeof store === "object" && store !== null && store.isChild === true ? store : undefined;
}

export function runInChildSessionContext<T>(fn: () => Promise<T>): Promise<T>;
export function runInChildSessionContext<T>(info: ChildSessionInfo, fn: () => Promise<T>): Promise<T>;
export function runInChildSessionContext<T>(
  first: ChildSessionInfo | (() => Promise<T>),
  second?: () => Promise<T>,
): Promise<T> {
  return typeof first === "function"
    ? childSessionContext.run(true, first)
    : childSessionContext.run(first, second!);
}

if (typeof globalThis !== "undefined") {
  (globalThis as any)[Symbol.for("pi-subagents:child-info")] = getChildSessionInfo;
}
