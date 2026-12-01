// Friend code generation and normalisation.
import { expect, test } from "bun:test";
import { codeKey, generateCode, WORDS } from "../src/codes";

test("word list is big enough, short, lowercase and unique", () => {
  expect(WORDS.length).toBeGreaterThanOrEqual(256);
  expect(new Set(WORDS).size).toBe(WORDS.length);
  for (const w of WORDS) expect(w).toMatch(/^[a-z]{3,5}$/);
});

test("generateCode format", () => {
  for (let i = 0; i < 200; i++) expect(generateCode()).toMatch(/^[A-Z]{3,5}-[A-Z]{3,5}-[1-9]\d$/);
});

test("generateCode covers the extremes of rand", () => {
  expect(generateCode(() => 0)).toMatch(/-10$/);
  expect(generateCode(() => 0.999999)).toMatch(/-99$/);
});

test("codeKey ignores case, spaces, dashes, underscores", () => {
  for (const s of ["fog moss 27", "fogmoss27", "Fog-Moss-27", " FOG_MOSS-27 "]) expect(codeKey(s)).toBe("FOGMOSS27");
});
