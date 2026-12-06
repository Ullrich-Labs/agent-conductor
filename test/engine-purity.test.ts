// Engine acceptance check 1: scan src/engine/*.ts via the TypeScript AST to prove that the four engine
// functions (apply, want, assign, due) and everything they transitively import at runtime do no I/O,
// read no clock, and draw no random values.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { apply, assign, due, want } from "../src/engine/index.ts";

const ENGINE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/engine");

const FORBIDDEN_IDENTIFIERS = new Set([
  "Date",
  "performance",
  "crypto",
  "process",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "console",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "clearTimeout",
  "clearInterval",
  "queueMicrotask",
  "require",
  "eval",
  "Function",
  "globalThis",
  "global",
  "window",
]);

function engineFiles(): string[] {
  return readdirSync(ENGINE_DIR)
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => path.join(ENGINE_DIR, f));
}

function isPropertyName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isMethodSignature(parent) && parent.name === node) return true;
  if (ts.isParameter(parent) && parent.name === node) return true;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
  return false;
}

function isInsideTypeNode(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined) {
    if (
      ts.isTypeNode(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * A use of `Math` that can reach `Math.random`: `Math.random` itself, any computed access (`Math["random"]`,
 * `Math[name]`), and any other use of `Math` than reading a named property (`const { random } = Math`,
 * `const m = Math`, passing `Math` along). Returns the message, or null.
 */
function mathViolation(node: ts.Node): string | null {
  if (!ts.isIdentifier(node) || node.text !== "Math" || isPropertyName(node) || isInsideTypeNode(node)) return null;
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    return parent.name.text === "random" ? "Math.random is forbidden" : null;
  }
  if (ts.isElementAccessExpression(parent) && parent.expression === node) return "computed access on Math (Math[...]) is forbidden";
  return "Math used other than by a named property (destructuring or alias) is forbidden";
}

/** The Math violations in a piece of source text (for the fixtures below). */
function mathViolationsIn(text: string): string[] {
  const sf = ts.createSourceFile("fixture.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    const v = mathViolation(node);
    if (v !== null) out.push(v);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

test("purity scan catches Math.random however it is reached", () => {
  assert.deepEqual(mathViolationsIn("export const x = Math.random();"), ["Math.random is forbidden"]);
  assert.deepEqual(mathViolationsIn('export const x = Math["random"]();'), ["computed access on Math (Math[...]) is forbidden"]);
  assert.deepEqual(mathViolationsIn("const { random } = Math; export const x = random();"), [
    "Math used other than by a named property (destructuring or alias) is forbidden",
  ]);
  assert.deepEqual(mathViolationsIn("const m = Math; export const x = m.random();"), [
    "Math used other than by a named property (destructuring or alias) is forbidden",
  ]);
  // Reading other named properties stays allowed.
  assert.deepEqual(mathViolationsIn("export const x = Math.max(1, 2) + Math.floor(1.5);"), []);
});

test("engine exports the four pure functions", () => {
  assert.equal(typeof apply, "function");
  assert.equal(typeof want, "function");
  assert.equal(typeof assign, "function");
  assert.equal(typeof due, "function");
});

test("acceptance check 1: src/engine/*.ts has no I/O, clock, or random imports or calls", () => {
  const files = engineFiles();
  assert.ok(files.length >= 4, "expected engine source files in src/engine/");

  const violations: string[] = [];
  const runtimeImports: { from: string; specifier: string; resolved: string }[] = [];

  for (const file of files) {
    const rel = path.relative(ENGINE_DIR, file);
    const sourceText = readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

    const loc = (node: ts.Node): string => {
      const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      return `${rel}:${line + 1}:${character + 1}`;
    };

    const visit = (node: ts.Node): void => {
      // Static imports
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        const clause = node.importClause;
        const isTypeOnly = clause?.isTypeOnly === true;
        if (spec.startsWith("node:") || !spec.startsWith(".")) {
          violations.push(`${loc(node)}: forbidden external/node import "${spec}"`);
        } else if (!isTypeOnly) {
          const resolved = path.resolve(path.dirname(file), spec);
          runtimeImports.push({ from: rel, specifier: spec, resolved });
          if (!resolved.startsWith(ENGINE_DIR + path.sep)) {
            violations.push(`${loc(node)}: runtime import leaves src/engine ("${spec}")`);
          }
        }
        return;
      }

      // Re-exports
      if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (spec.startsWith("node:") || !spec.startsWith(".")) {
          violations.push(`${loc(node)}: forbidden external/node re-export "${spec}"`);
        } else if (!node.isTypeOnly) {
          const resolved = path.resolve(path.dirname(file), spec);
          runtimeImports.push({ from: rel, specifier: spec, resolved });
          if (!resolved.startsWith(ENGINE_DIR + path.sep)) {
            violations.push(`${loc(node)}: runtime re-export leaves src/engine ("${spec}")`);
          }
        }
        return;
      }

      // Dynamic import(...)
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        violations.push(`${loc(node)}: dynamic import() is forbidden in src/engine`);
      }

      // Math.random, also as Math["random"], destructured from Math, or through an alias of Math
      const mathUse = mathViolation(node);
      if (mathUse !== null) violations.push(`${loc(node)}: ${mathUse} in src/engine`);

      // Forbidden globals (clock, random, I/O, timers, process)
      if (
        ts.isIdentifier(node) &&
        FORBIDDEN_IDENTIFIERS.has(node.text) &&
        !isPropertyName(node) &&
        !isInsideTypeNode(node)
      ) {
        violations.push(`${loc(node)}: forbidden global "${node.text}" in src/engine`);
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  assert.deepEqual(violations, [], `engine purity violations:\n${violations.join("\n")}`);
  // Confirm every runtime import stayed within the scanned set of engine files.
  const scanned = new Set(files);
  for (const imp of runtimeImports) {
    assert.ok(scanned.has(imp.resolved), `runtime import ${imp.from} -> ${imp.specifier} was not scanned`);
  }
});
