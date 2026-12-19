import { expect, test } from "bun:test";
import { MemoryTaskRepository } from "../db/repository.ts";
import { MemoryEventBus } from "../events/event-bus.ts";
import { SandboxScavenger } from "./sandbox-cleaner.ts";

test("idle scans pause and an enqueue during an empty scan wakes the scavenger", async () => {
  const repo = new MemoryTaskRepository();
  const scavenger = new SandboxScavenger({ repo, eventBus: new MemoryEventBus(), pollIntervalMs: 5 });
  const jobs: [string, number | undefined][] = [];
  const queue = scavenger.watch({
    enqueue: async (id, time) => { jobs.push([id, time]); },
    cancel: async () => false,
    close: async () => {},
  });
  const scanning = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const awake = Promise.withResolvers<void>();
  let scans = 0;
  repo.listActiveTasks = async () => {
    scans++;
    if (scans === 2) {
      scanning.resolve();
      await release.promise;
    }
    if (scans === 3) awake.resolve();
    return [];
  };
  try {
    await scavenger.reconcile();
    scavenger.start();
    await Bun.sleep(30);
    expect(scans).toBe(1);
    await queue.enqueue("new");
    await scanning.promise;
    await queue.enqueue("resume", 123);
    release.resolve();
    await awake.promise;
    expect(jobs).toEqual([["new", undefined], ["resume", 123]]);
  } finally {
    release.resolve();
    scavenger.stop();
  }
});
