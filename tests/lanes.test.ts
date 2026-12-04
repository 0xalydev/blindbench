import { test } from "node:test";
import assert from "node:assert/strict";
import { upcomingLocks, pairFor } from "../server/lanes.ts";

const lane5 = { key: "5m", label: "5 min", minutes: 5, tasks: 10, maxTokens: 4000, pairs: [["a", "b"], ["c", "d"]] as [string, string][] };
test("5-minute lane locks on clock boundaries and lists the next market a minute early", () => {
  const t = 1_800_000_000 + 37; // 1_800_000_000 is a multiple of 300
  assert.deepEqual(upcomingLocks(lane5, t, 60), [1_800_000_300]);
  assert.deepEqual(upcomingLocks(lane5, 1_800_000_000 + 250, 60), [1_800_000_300, 1_800_000_600]);
  assert.deepEqual(upcomingLocks(lane5, 1_800_000_000 + 290, 60), [1_800_000_600]); // too late for the 300 lock
  assert.deepEqual(pairFor(lane5, 1_800_000_300), lane5.pairs[(1_800_000_300 / 300) % 2]);
  assert.notDeepEqual(pairFor(lane5, 1_800_000_300), pairFor(lane5, 1_800_000_600));
});
