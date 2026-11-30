import { expect, test } from "bun:test";
import { fingerprintSeed, issueTitle } from "../src/fingerprint";
for (const member of ["nextSibling", "parentNode", "__vnode"]) {
  test(`known native member ${member} is visible without changing historical grouping`, () => {
    for (const [verb, operation] of [
      ["read", "reading"],
      ["set", "setting"],
    ]) {
      const message = `Cannot ${verb} properties of null (${operation} '${member}')`;
      expect(issueTitle("TypeError", message)).toBe(`TypeError: ${message}`);
      expect(fingerprintSeed({ name: "TypeError", message })).toBe(
        `TypeError|Cannot ${verb} properties of null (${operation} '?')|`,
      );
    }
  });
}
test("unrecognized keys, arbitrary text, suffixes and wrong error names stay redacted", () => {
  for (const message of [
    "user 'nextSibling' not found",
    "Cannot read properties of null (reading 'customerEmail')",
    "Cannot read properties of null (reading 'nextSibling') extra 'secret'",
    "Cannot read properties of null (reading 'customer@example.com')",
  ]) {
    const title = issueTitle("TypeError", message);
    expect(title).not.toContain("'nextSibling'");
    expect(title).not.toContain("customer");
    expect(title).not.toContain("secret");
  }
  expect(
    issueTitle(
      "Error",
      "Cannot read properties of null (reading 'parentNode')",
    ),
  ).toContain("'?'");
});
