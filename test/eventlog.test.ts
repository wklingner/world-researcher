import assert from "node:assert/strict";
import { test } from "node:test";
import { EventLog } from "../src/controller/eventlog.ts";

const filled = () => {
  const log = new EventLog(":memory:");
  for (let i = 1; i <= 5; i++) log.append("t", "system", null, { i, text: "Grüße 你好" });
  return log;
};

test("chain verifies and round-trips payloads", () => {
  const log = filled();
  assert.equal(log.verify().ok, true);
  assert.equal(log.verify().count, 5);
  assert.deepEqual(log.events()[2]!.payload, { i: 3, text: "Grüße 你好" });
});

test("the database refuses updates and deletes", () => {
  const log = filled();
  assert.throws(() => log.db.exec("UPDATE events SET actor='x' WHERE seq=2"), /append-only/);
  assert.throws(() => log.db.exec("DELETE FROM events WHERE seq=2"), /append-only/);
});

test("tampering is detected even when the triggers are removed", () => {
  for (const [sql, problem] of [
    [`UPDATE events SET payload='{"i":99}' WHERE seq=3`, /event 3 was altered/],
    ["DELETE FROM events WHERE seq=3", /expected event 3/],
  ] as const) {
    const log = filled();
    log.db.exec("DROP TRIGGER events_no_update; DROP TRIGGER events_no_delete");
    log.db.exec(sql);
    assert.match(log.verify().problem ?? "", problem);
  }
});

test("cutting off the end changes the head, so a noted head exposes it", () => {
  const log = filled();
  const before = log.verify().head;
  log.db.exec("DROP TRIGGER events_no_delete; DELETE FROM events WHERE seq=5");
  assert.equal(log.verify().ok, true);
  assert.notEqual(log.verify().head, before);
});
