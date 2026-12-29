import { test, expect } from "bun:test";
import { Effect } from "effect";
import { createMemoryIssueStore } from "../src";
import { createDrainer, createInMemoryEventBuffer } from "../src/ingest";
for (const count of [1, 3]) {
  test(
    "record-only storage retains " + count + " samples and alerts once",
    async () => {
      const store = createMemoryIssueStore();
      const buffer = createInMemoryEventBuffer();
      for (let i = 0; i < count; i++)
        buffer.push({
          project: "test",
          fingerprint: "same",
          name: "Error",
          message: "test",
          level: i === 0 ? "fatal" : "info",
          at: i,
        });
      let alerts = 0;
      const drainer = createDrainer({
        buffer,
        store: { record: store.record },
        intervalMs: 60000,
        onIssue: () => {
          alerts++;
        },
      });
      await drainer.stop();
      const issues = await Effect.runPromise(store.listIssues!());
      expect(issues[0]?.timesSeen).toBe(count);
      expect(issues[0]?.level).toBe("fatal");
      expect(alerts).toBe(1);
    },
  );
}
