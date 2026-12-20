import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeLineHash, ensureHashInit } from "../src/hashline.js";
import { registerReadTool } from "../src/read.js";

const ctx = { cwd: process.cwd() };

function harness() {
  let tool: any;
  registerReadTool({ registerTool(def: any) { tool = def; } } as any);
  if (!tool) throw new Error("read tool was not registered");
  return tool;
}

const textOf = (result: any): string =>
  result.content.find((c: any) => c.type === "text")?.text ?? "";

const scratch = mkdtempSync(resolve(tmpdir(), "pi-read-enclosing-"));
let fileCounter = 0;

function fixture(lines: string[], ext = "js"): string {
  const path = resolve(scratch, `f${fileCounter++}.${ext}`);
  writeFileSync(path, lines.join("\n") + "\n", "utf-8");
  return path;
}

function read(params: Record<string, unknown>) {
  return harness().execute("test-call", params, new AbortController().signal, () => {}, ctx);
}

describe("read enclosingLine", () => {
  beforeAll(async () => {
    await ensureHashInit();
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("returns the innermost enclosing named function body with anchors and metadata", async () => {
    const lines = [
      "const top = 1;",
      "function outer(a, b) {",
      "  const x = a + b;",
      "  function inner(v) {",
      "    return v * 2;",
      "  }",
      "  return inner(x);",
      "}",
      "const after = 2;",
    ];
    const path = fixture(lines);
    const result = await read({ path, enclosingLine: 5 });
    const text = textOf(result);

    expect(result.isError).toBeUndefined();
    expect(text.split("\n")[0]).toBe(`[Enclosing function: inner, lines 4-6 of ${lines.length}]`);
    expect(text).toContain(`4:${computeLineHash(4, lines[3])}|  function inner(v) {`);
    expect(text).toContain(`6:${computeLineHash(6, lines[5])}|  }`);
    expect(text).not.toContain("const top = 1;");
    expect(text).not.toContain("return inner(x);");

    const ptc = result.details.ptcValue;
    expect(ptc.enclosing).toEqual({
      line: 5,
      kind: "function",
      name: "inner",
      startLine: 4,
      endLine: 6,
      fallback: false,
    });
    expect(ptc.range).toEqual({ startLine: 4, endLine: 6, totalLines: lines.length });
    expect(ptc.lines.map((line: any) => line.line)).toEqual([4, 5, 6]);
  });

  it("handles Hermes-style numbered and anonymous functions, methods, and arrows", async () => {
    const lines = [
      "function r1234(a,b){var x=a+b;if(b){return x;}return a;}",
      "var t5678 = function (a) {",
      "  return a + 1;",
      "};",
      "const obj = {",
      "  run(a) {",
      "    return a;",
      "  },",
      "  go: (a) => {",
      "    return a;",
      "  },",
      "};",
      "class C {",
      "  async tick(a) {",
      "    return a;",
      "  }",
      "}",
    ];
    const path = fixture(lines);

    const numbered = await read({ path, enclosingLine: 1 });
    expect(numbered.details.ptcValue.enclosing).toMatchObject({
      kind: "function",
      name: "r1234",
      startLine: 1,
      endLine: 1,
      fallback: false,
    });

    const anonymous = await read({ path, enclosingLine: 3 });
    expect(anonymous.details.ptcValue.enclosing).toMatchObject({
      kind: "function",
      name: "t5678",
      startLine: 2,
      endLine: 4,
    });
    expect(textOf(anonymous)).toContain("[Enclosing function: t5678, lines 2-4 of 17]");

    const method = await read({ path, enclosingLine: 7 });
    expect(method.details.ptcValue.enclosing).toMatchObject({
      kind: "method",
      name: "run",
      startLine: 6,
      endLine: 8,
    });

    const arrow = await read({ path, enclosingLine: 10 });
    expect(arrow.details.ptcValue.enclosing).toMatchObject({
      kind: "arrow",
      name: "go",
      startLine: 9,
      endLine: 11,
    });
    expect(textOf(arrow)).toContain("[Enclosing arrow function: go, lines 9-11 of 17]");

    const classMethod = await read({ path, enclosingLine: 15 });
    expect(classMethod.details.ptcValue.enclosing).toMatchObject({
      kind: "method",
      name: "tick",
      startLine: 14,
      endLine: 16,
    });
  });

  it("picks the innermost of deeply nested functions", async () => {
    const lines = [
      "function a() {",
      "  function b() {",
      "    function c() {",
      "      while (true) {",
      "        if (x) {",
      "          return 1;",
      "        }",
      "      }",
      "    }",
      "    return c;",
      "  }",
      "  return b;",
      "}",
    ];
    const path = fixture(lines);
    const deepest = await read({ path, enclosingLine: 6 });
    expect(deepest.details.ptcValue.enclosing).toMatchObject({ name: "c", startLine: 3, endLine: 9 });
    const middle = await read({ path, enclosingLine: 10 });
    expect(middle.details.ptcValue.enclosing).toMatchObject({ name: "b", startLine: 2, endLine: 11 });
    const outer = await read({ path, enclosingLine: 12 });
    expect(outer.details.ptcValue.enclosing).toMatchObject({ name: "a", startLine: 1, endLine: 13 });
  });

  it("ignores braces inside strings, comments, template literals and regexes", async () => {
    const lines = [
      "function f() {",
      "  const s = '} not a close {';",
      "  // comment with } and {",
      "  /* block",
      "     } comment {",
      "  */",
      "  const t = `template } ${ {a: 1}.a } still }`;",
      "  const r = /a{2}/.test(s);",
      "  return s;",
      "}",
      "const after = 1;",
    ];
    const path = fixture(lines);
    const inside = await read({ path, enclosingLine: 8 });
    expect(inside.details.ptcValue.enclosing).toMatchObject({
      name: "f",
      startLine: 1,
      endLine: 10,
      fallback: false,
    });
    expect(textOf(inside)).toContain("[Enclosing function: f, lines 1-10 of 11]");

    const outside = await read({ path, enclosingLine: 11 });
    expect(outside.details.ptcValue.enclosing).toMatchObject({ fallback: true, fallbackReason: "top-level" });
  });

  it("truncates an oversized enclosing function with the function range and a continuation hint", async () => {
    const lines = ["function huge() {"];
    for (let i = 0; i < 3000; i++) lines.push(`  const v${i} = ${i};`);
    lines.push("}");
    const path = fixture(lines);
    const result = await read({ path, enclosingLine: 1500 });
    const text = textOf(result);
    const ptc = result.details.ptcValue;

    expect(ptc.enclosing).toMatchObject({
      line: 1500,
      kind: "function",
      name: "huge",
      startLine: 1,
      endLine: lines.length,
      fallback: false,
    });
    expect(ptc.truncation).not.toBeNull();
    expect(ptc.range).toEqual({ startLine: 1, endLine: lines.length, totalLines: lines.length });
    expect(text).toContain(`of enclosing function 'huge' (lines 1-${lines.length},`);
    expect(text).toMatch(/Continue with read\(\{ path: ".*", offset: \d+, limit: \d+ \}\)\.\]/);
    expect(ptc.continuation).toEqual({ nextOffset: ptc.truncation.outputLines + 1 });
  });

  it("falls back to a nearby window when the line is outside any function", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 60; i++) lines.push(`const lead${i} = ${i};`);
    lines.push("function body() {");
    lines.push("  return 1;");
    lines.push("}");
    for (let i = 0; i < 60; i++) lines.push(`const tail${i} = ${i};`);
    const path = fixture(lines);
    const line = 5;
    const result = await read({ path, enclosingLine: line });
    const text = textOf(result);
    const ptc = result.details.ptcValue;

    expect(ptc.enclosing).toEqual({
      line,
      startLine: 1,
      endLine: line + 40,
      fallback: true,
      fallbackReason: "top-level",
    });
    expect(ptc.range).toEqual({ startLine: 1, endLine: line + 40, totalLines: lines.length });
    expect(ptc.warnings.map((w: any) => w.code)).toContain("enclosing-line-fallback");
    expect(text).toContain(`[Line ${line} is not inside any function body; showing lines 1-${line + 40} around it.]`);
    expect(text).toContain(`1:${computeLineHash(1, lines[0])}|const lead0 = 0;`);
    expect(ptc.lines.map((entry: any) => entry.line)).toEqual(
      Array.from({ length: 45 }, (_, index) => index + 1),
    );
  });

  it("validates enclosingLine and rejects conflicting parameters", async () => {
    const path = fixture(["function f() {", "  return 1;", "}"]);
    const cases: Array<{ params: Record<string, unknown>; code: string; message: RegExp }> = [
      { params: { path, enclosingLine: 2, symbol: "f" }, code: "invalid-params-combo", message: /enclosingLine.*symbol/ },
      { params: { path, enclosingLine: 2, offset: 1 }, code: "invalid-params-combo", message: /enclosingLine.*offset/ },
      { params: { path, enclosingLine: 2, limit: 5 }, code: "invalid-params-combo", message: /enclosingLine.*limit/ },
      { params: { path, enclosingLine: 2, map: true }, code: "invalid-params-combo", message: /enclosingLine.*map/ },
      { params: { path, enclosingLine: 2, strictSymbol: true }, code: "invalid-params-combo", message: /strictSymbol/ },
      { params: { path, enclosingLine: 0 }, code: "invalid-enclosing-line", message: /positive 1-indexed/ },
      { params: { path, enclosingLine: -3 }, code: "invalid-enclosing-line", message: /positive 1-indexed/ },
      { params: { path, enclosingLine: "abc" }, code: "invalid-enclosing-line", message: /base-10 integer/ },
      { params: { path, enclosingLine: 99 }, code: "enclosing-line-past-end", message: /past end of file \(3 lines\)/ },
    ];
    for (const { params, code, message } of cases) {
      const result = await read(params);
      expect(result.isError, JSON.stringify(params)).toBe(true);
      expect(result.details.ptcValue.error.code, JSON.stringify(params)).toBe(code);
      expect(result.details.ptcValue.error.message, JSON.stringify(params)).toMatch(message);
    }

    const coerced = await read({ path, enclosingLine: "2" });
    expect(coerced.isError).toBeUndefined();
    expect(coerced.details.ptcValue.enclosing).toMatchObject({ name: "f", startLine: 1, endLine: 3 });
  });

  it("locates the enclosing function in a 100k-line bundle within one second", async () => {
    const lines: string[] = [];
    let n = 0;
    while (lines.length < 100_000) {
      n++;
      lines.push(`function r${n}(a, b) {`);
      lines.push(`  const s${n} = "fake } brace {"; // } comment`);
      if (n % 10 === 0) {
        lines.push(`  function inner${n}(v) {`);
        lines.push(`    if (v) { return v * 2; }`);
        lines.push(`    return v;`);
        lines.push(`  }`);
        lines.push(`  return inner${n}(a + b);`);
      } else {
        lines.push(`  return a + b;`);
      }
      lines.push(`}`);
    }
    const path = fixture(lines);
    const target = 90_001; // inside r<n> of the block that starts at line 90_000
    const startedAt = performance.now();
    const result = await read({ path, enclosingLine: target });
    const elapsed = performance.now() - startedAt;

    const enclosing = result.details.ptcValue.enclosing;
    expect(enclosing.fallback).toBe(false);
    expect(enclosing.startLine).toBeLessThanOrEqual(target);
    expect(enclosing.endLine).toBeGreaterThanOrEqual(target);
    expect(enclosing.kind).toBe("function");
    expect(enclosing.name).toMatch(/^r\d+$/);
    expect(elapsed).toBeLessThan(1000);
  });
});
