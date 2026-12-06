#!/usr/bin/env node
// The product name lives in one place: config/brand.json.
//
//   node scripts/dev/brand.mjs           render every *.tmpl file into its twin without the suffix
//   node scripts/dev/brand.mjs --check   fail when a rendered file is stale, or when the name (or one
//                                        of its aliases) appears in a file or folder name, or in any
//                                        file except config/brand.json and the rendered files
//
// To rename the product: edit config/brand.json, run the render, commit. Screenshots carry no name.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const brandFile = path.join("config", "brand.json");
const brand = JSON.parse(fs.readFileSync(path.join(root, brandFile), "utf8"));
const values = {
  name: brand.name,
  tagline: brand.tagline,
  org: brand.org,
  repo: `${brand.org}/${brand.name}`,
  repoUrl: `https://github.com/${brand.org}/${brand.name}`,
};

const SKIP_DIRS = new Set([".git", "node_modules"]);
const BINARY = /\.(png|jpe?g|gif|webp|ico|pdf|woff2?)$/i;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    // In a Git worktree ".git" is a file that holds a local path, so skip that name whatever it is.
    if (entry.name === ".git") continue;
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) {
      walk(path.join(dir, entry.name), out);
    } else {
      out.push(path.relative(root, path.join(dir, entry.name)));
    }
  }
  return out;
}

function render(template, file) {
  return template.replace(/\{\{brand\.([a-zA-Z]+)\}\}/g, (_, key) => {
    if (!(key in values)) throw new Error(`${file}: unknown placeholder {{brand.${key}}}`);
    return values[key];
  });
}

const check = process.argv.includes("--check");
const files = walk(root);
const templates = files.filter((f) => f.endsWith(".tmpl"));
const rendered = new Set(templates.map((f) => f.slice(0, -".tmpl".length)));
const problems = [];

for (const template of templates) {
  const target = template.slice(0, -".tmpl".length);
  const output = render(fs.readFileSync(path.join(root, template), "utf8"), template);
  if (check) {
    const current = fs.existsSync(path.join(root, target)) ? fs.readFileSync(path.join(root, target), "utf8") : null;
    if (current !== output) problems.push(`${target}: stale, run "node scripts/dev/brand.mjs"`);
  } else {
    fs.writeFileSync(path.join(root, target), output);
    console.log(`rendered ${target}`);
  }
}

if (check) {
  // Whole words only, so an alias does not match inside a longer word.
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const words = [brand.name, ...(brand.aliases ?? [])].map((word) => ({
    word,
    pattern: new RegExp(`(?<![a-z0-9])${escape(word.toLowerCase())}(?![a-z0-9])`),
  }));
  const findWord = (text) => words.find((w) => w.pattern.test(text.toLowerCase()))?.word;

  for (const file of files) {
    // File and folder names count too, for every file, images included.
    const inPath = findWord(file);
    if (inPath) problems.push(`${file}: the name "${inPath}" is part of the path`);
    if (file === brandFile || rendered.has(file) || BINARY.test(file)) continue;
    const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n");
    lines.forEach((line, index) => {
      const hit = findWord(line);
      if (hit) problems.push(`${file}:${index + 1}: the name "${hit}" is written out; use {{brand.name}} in a .tmpl file`);
    });
  }
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log(`brand check passed: ${templates.length} rendered files are current, no stray name`);
}
