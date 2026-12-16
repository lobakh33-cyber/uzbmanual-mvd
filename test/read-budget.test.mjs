import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createBlobRecordCache } from "../blob-record-cache.mjs";

test("one warm process: ten visible polling tabs stay below 1,850 Blob reads per simulated hour", async () => {
  // Read only the policy function, without importing or starting the server.
  const source = readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  const start = source.indexOf("function blobCachePolicy(");
  const end = source.indexOf("\nasync function writeBlobJson(", start);
  assert.ok(start >= 0 && end > start);
  const policy = new vm.Script(`${source.slice(start, end)}\nblobCachePolicy;`).runInNewContext();
  let time = 0;
  const calls = new Map();
  const cache = createBlobRecordCache({
    now: () => time,
    policy,
    read: async key => {
      const group = key.split("/")[0];
      calls.set(group, (calls.get(group) ?? 0) + 1);
      if (group === "invoice") return { id: key, status: "Pending" };
      if (group === "ban" || group === "support-msg") return null;
      return {};
    },
    write: () => assert.fail("read simulation attempted a write"),
    remove: () => assert.fail("read simulation attempted a delete")
  });

  for (let second = 0; second < 3_600; second++) {
    time = second * 1_000;
    if (second % 5 === 0 || second % 7 === 0 || second % 60 === 0) {
      for (let tab = 0; tab < 10; tab++) await cache.get(`ban/ip-${tab}`);
      await cache.get("site-toggle");
    }
    if (second % 7 === 0) {
      for (let tab = 0; tab < 10; tab++) {
        await cache.get(`invoice/${tab}`);
        await cache.get(`support-msg/${tab}`);
      }
    }
    if (second % 60 === 0) await cache.get("global-requisites");
  }

  const total = [...calls.values()].reduce((sum, value) => sum + value, 0);
  assert.ok(total <= 1_850, `Too many reads: ${total}`);
  assert.equal(calls.get("night-mode") ?? 0, 0);
  assert.ok((calls.get("invoice") ?? 0) <= 1_030);
  assert.ok((calls.get("support-msg") ?? 0) <= 580);
});
