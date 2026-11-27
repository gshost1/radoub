// One piece of work at a time per key, in the order asked, with every failure logged and swallowed.
// For the notice sinks (Slack, Board): the first post of a run makes its thread and the rest land in
// it, and a notice that fails never reaches the run.
const CHAINS = Symbol.for("radoub.serial.chains");
const shared = globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>;

export function serial(key: string, what: string, work: () => Promise<void>): Promise<void> {
  const chains = (shared[CHAINS] ??= new Map());
  const next = (chains.get(key) ?? Promise.resolve()).then(work).catch((error: unknown) => console.error(`${what} failed`, key, (error as Error)?.message ?? error));
  chains.set(key, next);
  void next.finally(() => {
    if (chains.get(key) === next) chains.delete(key);
  });
  return next;
}
