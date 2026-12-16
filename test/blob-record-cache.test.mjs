import test from "node:test";
import assert from "node:assert/strict";
import { createBlobRecordCache } from "../blob-record-cache.mjs";

function fixture(options = {}) {
  let time = 1_000;
  const source = new Map();
  const calls = { read: 0, write: 0, remove: 0 };
  let readError = null;
  let writeError = null;
  const cache = createBlobRecordCache({
    now: () => time,
    retryMs: 15,
    policy: () => ({ ttlMs: 100, negativeTtlMs: 50, staleMs: 200 }),
    read: async key => {
      calls.read++;
      if (readError) throw readError;
      return structuredClone(source.get(key) ?? null);
    },
    write: async (key, value) => {
      calls.write++;
      if (writeError) throw writeError;
      source.set(key, structuredClone(value));
    },
    remove: async key => { calls.remove++; source.delete(key); },
    ...options
  });
  return {
    cache, source, calls,
    advance: ms => { time += ms; },
    failRead: error => { readError = error; },
    failWrite: error => { writeError = error; }
  };
}

test("concurrent cache misses share one read and callers receive independent copies", async () => {
  const f = fixture();
  f.source.set("invoice/1", { status: "Pending" });
  const values = await Promise.all(Array.from({ length: 25 }, () => f.cache.get("invoice/1")));
  assert.equal(f.calls.read, 1);
  values[0].status = "Changed";
  assert.equal(values[1].status, "Pending");
  assert.equal((await f.cache.get("invoice/1")).status, "Pending");
});

test("null results are cached and refreshed after their negative TTL", async () => {
  const f = fixture();
  assert.equal(await f.cache.get("support/1"), null);
  f.source.set("support/1", { text: "new" });
  f.advance(49);
  assert.equal(await f.cache.get("support/1"), null);
  assert.equal(f.calls.read, 1);
  f.advance(1);
  assert.deepEqual(await f.cache.get("support/1"), { text: "new" });
  assert.equal(f.calls.read, 2);
});

test("positive bans expire; successful ban/unban updates the same cache", async () => {
  const f = fixture();
  await f.cache.set("ban/ip", { reason: "manual" });
  assert.deepEqual(await f.cache.get("ban/ip"), { reason: "manual" });
  assert.equal(f.calls.read, 0);
  f.source.delete("ban/ip");
  f.advance(100);
  assert.equal(await f.cache.get("ban/ip"), null);
  await f.cache.set("ban/ip", { reason: "again" });
  await f.cache.delete("ban/ip");
  assert.equal(await f.cache.get("ban/ip"), null);
  assert.equal(f.calls.read, 1);
  assert.equal(f.calls.remove, 1);
});

test("refresh errors preserve the previous flag without renewing its successful TTL", async () => {
  const f = fixture();
  f.source.set("gate", { off: true });
  await f.cache.get("gate");
  f.advance(100);
  f.failRead(new Error("offline"));
  assert.deepEqual(await f.cache.get("gate"), { off: true });
  await Promise.all(Array.from({ length: 20 }, () => f.cache.get("gate")));
  assert.equal(f.calls.read, 2);
  f.failRead(null);
  f.source.set("gate", { off: false });
  f.advance(15);
  assert.deepEqual(await f.cache.get("gate"), { off: false });
  assert.equal(f.calls.read, 3);
});

test("a cold outage is not cached as null and concurrent retries are suppressed", async () => {
  const f = fixture();
  f.failRead(new Error("offline"));
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => f.cache.get("gate")));
  assert.ok(results.every(result => result.status === "rejected"));
  assert.equal(f.calls.read, 1);
  f.advance(15);
  f.failRead(null);
  assert.equal(await f.cache.get("gate"), null);
  assert.equal(f.calls.read, 2);
});

test("stale data has a bounded lifetime during an outage", async () => {
  const f = fixture();
  f.source.set("invoice/1", { status: "Pending" });
  await f.cache.get("invoice/1");
  f.failRead(new Error("offline"));
  f.advance(299);
  assert.deepEqual(await f.cache.get("invoice/1"), { status: "Pending" });
  f.advance(1);
  await assert.rejects(f.cache.get("invoice/1"), /offline/);
});

test("an in-flight old read cannot overwrite a completed command", async () => {
  let release;
  let started;
  let value = { off: false };
  const reading = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const f = fixture({
    read: async () => {
      const snapshot = structuredClone(value);
      started();
      await blocked;
      return snapshot;
    },
    write: async (key, next) => { value = structuredClone(next); }
  });
  const oldRead = f.cache.get("gate");
  await reading;
  const command = f.cache.set("gate", { off: true });
  const followingRead = f.cache.get("gate");
  release();
  await oldRead;
  await command;
  assert.deepEqual(await followingRead, { off: true });
  assert.deepEqual(await f.cache.get("gate"), { off: true });
});

test("failed writes neither publish new state nor corrupt cached objects", async () => {
  const f = fixture();
  await f.cache.set("invoice/1", { status: "Pending" });
  f.failWrite(new Error("write failed"));
  await assert.rejects(f.cache.set("invoice/1", { status: "Success" }), /write failed/);
  await assert.rejects(f.cache.update("invoice/1", invoice => {
    invoice.status = "Success";
    return invoice;
  }), /write failed/);
  assert.deepEqual(await f.cache.get("invoice/1"), { status: "Pending" });
  assert.deepEqual(f.source.get("invoice/1"), { status: "Pending" });
});

test("patches read durable state and concurrent local patches preserve both changes", async () => {
  const f = fixture();
  await f.cache.set("invoice/1", { status: "Pending" });
  f.source.set("invoice/1", { status: "Pending", remoteField: true });
  await Promise.all([
    f.cache.update("invoice/1", invoice => ({ ...invoice, status: "Success" })),
    f.cache.update("invoice/1", invoice => ({ ...invoice, hasRequisites: true }))
  ]);
  assert.deepEqual(f.source.get("invoice/1"), {
    status: "Success", remoteField: true, hasRequisites: true
  });
  assert.equal(f.calls.read, 2);
});

test("mutations do not fall back to stale data after a read error", async () => {
  const f = fixture();
  await f.cache.set("invoice/1", { status: "Pending" });
  f.failRead(new Error("offline"));
  await assert.rejects(f.cache.update("invoice/1", invoice => ({ ...invoice, status: "Success" })), /offline/);
  assert.equal(f.calls.write, 1);
});

test("the cache is bounded and expired entries are pruned on subsequent activity", async () => {
  const f = fixture({ maxEntries: 3 });
  for (let i = 0; i < 30; i++) await f.cache.get(`ban/${i}`);
  assert.equal(f.cache.size, 3);
  f.advance(300);
  await f.cache.get("new");
  assert.equal(f.cache.size, 1);
});

test("changing one flag does not extend another flag's TTL", async () => {
  const f = fixture();
  f.source.set("off", { off: false });
  f.source.set("night", { enabled: false });
  await f.cache.get("off");
  await f.cache.get("night");
  f.advance(90);
  await f.cache.set("night", { enabled: true });
  f.source.set("off", { off: true });
  f.advance(10);
  assert.deepEqual(await f.cache.get("off"), { off: true });
  assert.deepEqual(await f.cache.get("night"), { enabled: true });
  assert.equal(f.calls.read, 3);
});

test("critical reads can disable stale fallback and retry without publishing false state", async () => {
  const f = fixture({ policy: () => ({ ttlMs: 100, staleMs: 0, allowStale: false }) });
  await f.cache.set("night", { enabled: true });
  f.advance(100);
  f.failRead(new Error("offline"));
  await assert.rejects(f.cache.get("night"), /offline/);
  await assert.rejects(f.cache.get("night"), /offline/);
  assert.equal(f.calls.read, 1);
  f.advance(15);
  f.failRead(null);
  f.source.set("night", { enabled: false });
  assert.deepEqual(await f.cache.get("night"), { enabled: false });
});
