#!/usr/bin/env node
/**
 * Custom Git 3-way merge driver for JSON files (used for i18n translations).
 *
 * Git invokes: node scripts/merge-json.mjs %O %A %B %P
 *   %O = ancestor (base) file
 *   %A = current (ours, e.g. upstream) file -- modified in place
 *   %B = other (theirs, e.g. custom branch) file
 *   %P = pathname in repo
 *
 * Computes the recursive diff from base -> theirs and applies those additions,
 * updates, and deletions onto ours. When the change is pure top-level key
 * additions, appends them directly before the closing brace to preserve
 * upstream's exact line formatting. Exits 0 on clean merge, 1 to fall back to
 * standard conflict markers on real value clashes or invalid JSON.
 */

import fs from "node:fs";

const [basePath, oursPath, theirsPath, repoPath = ""] = process.argv.slice(2);

if (!basePath || !oursPath || !theirsPath) {
  console.error("Usage: merge-json.mjs <base> <ours> <theirs> [path]");
  process.exit(1);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function detectIndent(raw) {
  const match = raw.match(/^([ \t]+)"/m);
  return match ? match[1] : "  ";
}

function tryAppendOnlyPatch(baseJson, oursJson, theirsJson, oursRaw, indent) {
  const addedEntries = [];

  for (const key of Object.keys(baseJson)) {
    if (!Object.hasOwn(theirsJson, key)) return null;
    if (!deepEqual(baseJson[key], theirsJson[key])) return null;
  }

  for (const key of Object.keys(theirsJson)) {
    if (Object.hasOwn(baseJson, key)) continue;
    if (Object.hasOwn(oursJson, key)) {
      if (deepEqual(oursJson[key], theirsJson[key])) continue;
      return null;
    }
    addedEntries.push([key, theirsJson[key]]);
  }

  if (addedEntries.length === 0) return oursRaw;

  const trimmedEnd = oursRaw.trimEnd();
  if (!trimmedEnd.endsWith("}")) return null;

  const beforeClosing = trimmedEnd.slice(0, -1).trimEnd();
  const hasExistingKeys = Object.keys(oursJson).length > 0;
  const needsComma = hasExistingKeys && !beforeClosing.endsWith(",");
  const rendered = addedEntries
    .map(([k, v]) => `${indent}${JSON.stringify(k)}: ${JSON.stringify(v)}`)
    .join(",\n");
  const trailingNewline = oursRaw.endsWith("\n") ? "\n" : "";

  return `${beforeClosing}${needsComma ? "," : ""}\n${rendered}\n}${trailingNewline}`;
}

function mergeObjects(base, ours, theirs, keyPath = "") {
  const result = { ...ours };

  const allKeys = new Set([
    ...Object.keys(base),
    ...Object.keys(ours),
    ...Object.keys(theirs),
  ]);

  for (const key of allKeys) {
    const inBase = Object.hasOwn(base, key);
    const inOurs = Object.hasOwn(ours, key);
    const inTheirs = Object.hasOwn(theirs, key);
    const nextPath = keyPath ? `${keyPath}.${key}` : key;

    if (!inBase && inTheirs && !inOurs) {
      result[key] = theirs[key];
      continue;
    }

    if (!inBase && inTheirs && inOurs) {
      if (deepEqual(ours[key], theirs[key])) {
        result[key] = ours[key];
        continue;
      }
      if (isPlainObject(ours[key]) && isPlainObject(theirs[key])) {
        result[key] = mergeObjects({}, ours[key], theirs[key], nextPath);
        continue;
      }
      throw new Error(`Both sides added conflicting value for ${nextPath}`);
    }

    if (inBase && !inTheirs) {
      if (!inOurs || deepEqual(ours[key], base[key])) {
        delete result[key];
        continue;
      }
      throw new Error(`Theirs deleted ${nextPath} while ours modified it`);
    }

    if (inBase && inTheirs) {
      if (deepEqual(theirs[key], base[key])) {
        continue;
      }
      if (!inOurs) {
        result[key] = theirs[key];
        continue;
      }
      if (deepEqual(ours[key], base[key]) || deepEqual(ours[key], theirs[key])) {
        result[key] = theirs[key];
        continue;
      }
      if (isPlainObject(base[key]) && isPlainObject(ours[key]) && isPlainObject(theirs[key])) {
        result[key] = mergeObjects(base[key], ours[key], theirs[key], nextPath);
        continue;
      }
      throw new Error(`Conflicting edits on ${nextPath}`);
    }
  }

  return result;
}

try {
  const baseRaw = fs.readFileSync(basePath, "utf8");
  const oursRaw = fs.readFileSync(oursPath, "utf8");
  const theirsRaw = fs.readFileSync(theirsPath, "utf8");

  const baseJson = JSON.parse(baseRaw);
  const oursJson = JSON.parse(oursRaw);
  const theirsJson = JSON.parse(theirsRaw);

  if (!isPlainObject(baseJson) || !isPlainObject(oursJson) || !isPlainObject(theirsJson)) {
    throw new Error("Root JSON value is not an object");
  }

  const indent = detectIndent(oursRaw);
  const fastPatched = tryAppendOnlyPatch(baseJson, oursJson, theirsJson, oursRaw, indent);
  if (fastPatched !== null) {
    JSON.parse(fastPatched);
    fs.writeFileSync(oursPath, fastPatched, "utf8");
    console.log(`[merge-json] Cleanly merged ${repoPath || oursPath} (format-preserving)`);
    process.exit(0);
  }

  const merged = mergeObjects(baseJson, oursJson, theirsJson);
  const trailingNewline = oursRaw.endsWith("\n") ? "\n" : "";

  fs.writeFileSync(oursPath, JSON.stringify(merged, null, indent) + trailingNewline, "utf8");
  console.log(`[merge-json] Cleanly merged ${repoPath || oursPath}`);
  process.exit(0);
} catch (error) {
  console.error(`[merge-json] Falling back to conflict on ${repoPath || oursPath}: ${error.message}`);
  process.exit(1);
}
