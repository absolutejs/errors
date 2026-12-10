import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { manifest } from "../src/manifest";

describe("manifest schemas are typebox 1.x", () => {
  test("settings are a typebox 1.x object", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("every tool input is a typebox 1.x object or union", () => {
    for (const [name, tool] of Object.entries(manifest.tools ?? {})) {
      expect({
        name,
        typebox: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
      }).toEqual({ name, typebox: true });
    }
  });

  test("memory issue store settings apply their defaults", () => {
    const [memoryStore] = manifest.implements ?? [];
    const storeSettings = memoryStore?.settings;
    if (!storeSettings)
      throw new Error("memory issue store settings are not declared");
    expect(Type.IsObject(storeSettings)).toBe(true);
    expect(Value.Default(storeSettings, {})).toEqual({
      maxEventsPerIssue: 50,
      maxIssues: 10000,
    });
  });
});
