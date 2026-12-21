"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const root = __dirname;
const manifest = JSON.parse(fs.readFileSync(path.join(root, "artifact-manifest.json"), "utf8"));
const publicDir = path.join(root, "public");

// Verify exact file list and SHA-256 matches sealed manifest
const actual = [];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.isFile()) actual.push(path.relative(publicDir, p).split(path.sep).join("/"));
    else throw new Error("Unexpected entry: " + p);
  }
}
walk(publicDir);
actual.sort();
const expected = Object.keys(manifest.files).sort();
assert.deepEqual(actual, expected, "public/ file list must exactly match artifact-manifest.json");

for (const rel of expected) {
  const buf = fs.readFileSync(path.join(publicDir, rel));
  const sha = createHash("sha256").update(buf).digest("hex");
  assert.equal(sha, manifest.files[rel], `SHA-256 mismatch: ${rel}`);
}

// Required public & privacy guarantees
assert.ok(fs.existsSync(path.join(publicDir, "googlea45cba98786ce479.html")));
assert.equal(
  fs.readFileSync(path.join(publicDir, "googlea45cba98786ce479.html"), "utf8").trim(),
  "google-site-verification: googlea45cba98786ce479.html",
);
const privacy = fs.readFileSync(path.join(publicDir, "privacy/index.html"), "utf8");
assert.doesNotMatch(privacy, /<script\b/i, "Privacy notice must work without scripts");
assert.ok(!privacy.includes("analytics.js"), "Privacy notice must exclude analytics");
const analyzer = fs.readFileSync(path.join(publicDir, "analyzer/index.html"), "utf8");
assert.ok(analyzer.includes("connect-src 'none'"), "Analyzer must remain offline-only");
assert.ok(!analyzer.includes("analytics.js"), "Analyzer must exclude analytics");
assert.ok(!fs.existsSync(path.join(publicDir, "portal")), "Owner portal must not exist");

// Verify staging hosting config enforces global noindex, nofollow and blocks outbound GA4
const stagingCfg = JSON.parse(fs.readFileSync(path.join(root, "firebase.staging.json"), "utf8"));
const stagingHeaders = stagingCfg.hosting.headers;
assert.ok(stagingHeaders.some(h => h.source === "**" && h.headers.some(x => x.key === "X-Robots-Tag" && /noindex/.test(x.value) && /nofollow/.test(x.value))), "Staging must set global X-Robots-Tag: noindex, nofollow");
for (const rule of stagingHeaders) {
  const csp = rule.headers.find(x => x.key === "Content-Security-Policy");
  if (csp) {
    assert.ok(csp.value.includes("connect-src 'none'"), `Staging CSP must block outbound connections: ${rule.source || rule.regex}`);
    assert.ok(!csp.value.includes("google-analytics.com"), "Staging CSP must not allow google-analytics.com");
  }
}
console.log(`VERIFIED ${expected.length} public artifact files (SHA-256 exact match) + staging isolation config.`);
