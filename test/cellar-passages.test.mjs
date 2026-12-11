import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { extractCellarPassages } from "../lib/cellar-passages.mjs";

const syntheticXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "xhtml-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml"><body>
<!-- <div id="art_4">False anchor</div> -->
<div id="cpt_I">
  <div id="art_4">
    <p class="oj-ti-art">Article 4</p>
    <div class="eli-title"><p class="oj-sti-art">AI literacy</p></div>
    <p class="oj-normal">Preserve <em>exact</em> text &amp; legal dates.</p>
  </div>
</div>
<div id="art_113">
  <div class="eli-title"><p class="oj-sti-art">Entry into force and application</p></div>
  <p class="oj-normal">This Regulation shall enter into force on the twentieth day following publication.</p>
  <p class="oj-normal">It shall apply from 2&#160;August 2026.</p>
  <p class="oj-normal">However:</p>
  <table><tbody>
    <tr><td><p>(a)</p></td><td><p>Chapters&#160;I and II shall apply from 2 February 2025;</p></td></tr>
  </tbody></table>
</div>
</body></html>`;

function pack(xml) {
  const bytes = Buffer.from(xml);
  return {
    bytes,
    manifest: {
      source: {
        document_version: "32024R1689-oj-en-2024-07-12",
        authority_url: "https://eur-lex.europa.eu/eli/reg/2024/1689/oj/eng",
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        publication_date: "2024-07-12",
        entry_into_force_date: "2024-08-01",
        default_application_date: "2026-08-02",
      },
    },
  };
}

test("emits four precise provisions using only existing article anchors", () => {
  const fixture = pack(syntheticXhtml);
  const passages = extractCellarPassages(fixture.bytes, fixture.manifest);

  assert.deepEqual(passages.map(({ provision, appliesFrom }) => [provision, appliesFrom]), [
    ["art_4", "2025-02-02"],
    ["art_113/entry-into-force", "2024-08-01"],
    ["art_113/default", "2026-08-02"],
    ["art_113/a", "2025-02-02"],
  ]);
  assert.equal(passages[0].text, "Preserve exact text & legal dates.");
  assert.equal(passages[0].url.split("#").at(-1), "art_4");
  assert.ok(passages.slice(1).every(({ url }) => url.split("#").at(-1) === "art_113"));
});

test("rejects same-size tampering before attempting to parse", () => {
  const fixture = pack(syntheticXhtml);
  const tampered = Buffer.from(syntheticXhtml.replace("exact", "alter"));
  assert.throws(() => extractCellarPassages(tampered, fixture.manifest), /SHA-256/);
});

test("rejects truncated data and a missing anchor", () => {
  const fixture = pack(syntheticXhtml);
  assert.throws(() => extractCellarPassages(fixture.bytes.subarray(0, -1), fixture.manifest), /size/);

  const noAnchor = pack(syntheticXhtml.replace('  <div id="art_4">', '  <div id="unknown">'));
  assert.throws(() => extractCellarPassages(noAnchor.bytes, noAnchor.manifest), /Missing article anchor: art_4/);
});

test("does not process internal subsets", () => {
  const fixture = pack(syntheticXhtml.replace('"xhtml-strict.dtd">', '"xhtml-strict.dtd" [<!ENTITY e "test">]>'));
  assert.throws(() => extractCellarPassages(fixture.bytes, fixture.manifest), /Internal XML subsets/);
});

test("matches the independent label file with the official snapshot", {
  skip: !process.env.AIREG_OFFICIAL_SOURCE_DIR,
}, async () => {
  const sourceDirectory = process.env.AIREG_OFFICIAL_SOURCE_DIR;
  const manifest = JSON.parse(await readFile(`${sourceDirectory}/manifest.json`, "utf8"));
  const labels = JSON.parse(await readFile(`${sourceDirectory}/expected-passages.json`, "utf8"));
  const actual = extractCellarPassages(
    await readFile(`${sourceDirectory}/${manifest.source.raw_path}`),
    manifest,
  );

  assert.deepEqual(actual.map(({ provision, text, title, url }) => [
    `${manifest.source.document_version}/${provision}`, text, title, url.split("#").at(-1),
  ]), labels.passages.map(({ id, text, title, anchor }) => [id, text, title, anchor]));
});
