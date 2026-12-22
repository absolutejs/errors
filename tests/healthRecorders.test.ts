import { afterEach, describe, expect, test } from "bun:test";
import {
  clearErrorsHealthLog,
  errorsFailure,
  errorsFailureKind,
  watchErrorsCalls,
} from "../src/health";
import { errorsHealthEvents } from "../src/healthLog";

afterEach(() => clearErrorsHealthLog());

describe("errors health recorders", () => {
  test("a hint, read-only, full and conflict each say their kind", () => {
    expect(errorsFailureKind(errorsFailure("invalid"))).toBe("invalid");
    expect(
      errorsFailureKind(new Error("wrap", { cause: { errno: "25006" } })),
    ).toBe("readonly");
    expect(errorsFailureKind({ code: "53100" })).toBe("full");
    expect(errorsFailureKind({ code: "53300" })).toBe("busy");
    expect(errorsFailureKind({ code: "40P01" })).toBe("conflict");
  });

  test("a watched store records each method, once even when wrapped twice", async () => {
    const store = {
      listIssues: async () => {
        throw Object.assign(new Error("relation missing"), { code: "42P01" });
      },
      getIssue: async () => undefined,
    };
    const watched = watchErrorsCalls(
      "storage",
      watchErrorsCalls("storage", store, { prefix: "store." }),
      { prefix: "store." },
    );
    await watched.getIssue();
    await watched.listIssues().catch(() => undefined);
    expect(errorsHealthEvents("storage")).toMatchObject([
      { key: "store.getIssue", ok: true },
      { key: "store.listIssues", kind: "not-set-up", ok: false },
    ]);
  });
});
