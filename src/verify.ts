// CLI: verify a translated HWPX against its source and translations.json.
//
//   bun src/verify.ts <hwpx> [translated.hwpx] [translations.json] [--select "<words>"]
//
// Defaults: <name>_translated.hwpx and translations.json next to <hwpx>.
// --select says which text style marks the requested @@ lines. Default: the
// rule that run.ts saved in episode.json next to <hwpx>, else "bold".
// Exits non-zero on any problem.
import fs from "fs";
import path from "path";
import AdmZip from "adm-zip";
import { extractHwpx } from "./hwpx";
import { findMarker, hasMarker, parseMarkers, tText } from "./parser";
import { partsOf, tcText, translationText, type Translation } from "./replace";
import { parseScript } from "./script";
import { ruleText, selectFor, takeSelectArg } from "./select";

const argv = process.argv.slice(2);
const selectArg = takeSelectArg(argv);
const srcPath = argv[0];
if (!srcPath) {
  console.error('Usage: bun src/verify.ts <hwpx> [translated.hwpx] [translations.json] [--select "<words>"]');
  process.exit(1);
}
const ext = path.extname(srcPath);
const outPath = argv[1] ?? `${srcPath.slice(0, -ext.length)}_translated${ext}`;
const jsonPath = argv[2] ?? path.join(path.dirname(srcPath), "translations.json");

const problems: string[] = [];
const MAX_LISTED = 20;
const problem = (msg: string) => problems.push(msg);

// --- 1. Zip integrity: adm-zip must read it back, and unzip must agree.
const src = extractHwpx(srcPath, selectFor(srcPath, selectArg));
let outXml: string;
try {
  outXml = extractHwpx(outPath).xml;
} catch (e) {
  problem(`output zip not readable by adm-zip: ${e}`);
  outXml = Bun.spawnSync(["unzip", "-p", outPath, "Contents/section0.xml"]).stdout.toString();
}
const unzipTest = Bun.spawnSync(["unzip", "-tq", outPath]);
if (unzipTest.exitCode !== 0) problem(`unzip -t failed: ${unzipTest.stdout}${unzipTest.stderr}`);

// --- 2. Every Contents/*.xml is well-formed (xmllint ships with macOS).
if (Bun.which("xmllint")) {
  const zip = new AdmZip(fs.readFileSync(outPath));
  for (const entry of zip.getEntries()) {
    if (!entry.entryName.endsWith(".xml")) continue;
    let data: Buffer;
    try {
      data = entry.getData();
    } catch {
      continue; // already reported in step 1
    }
    const lint = Bun.spawnSync(["xmllint", "--noout", "-"], { stdin: data });
    if (lint.exitCode !== 0) problem(`${entry.entryName}: not well-formed XML\n    ${lint.stderr.toString().split("\n")[0]}`);
  }
} else {
  console.warn("Warning: xmllint not found — XML well-formedness not checked");
}

// --- 3. Every requested marker has a matching translation entry.
const translations: Translation[] = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
const byIndex = new Map(translations.map((t) => [t.markerIndex, t]));
const srcMarkers = parseMarkers(src.xml, src.selectedIds).markers;
for (const m of srcMarkers) {
  const t = byIndex.get(m.index);
  if (!t) problem(`marker ${m.index} (${m.charName} ${m.rawText}) has no translation`);
  else if (t.language !== m.language || t.charName !== m.charName)
    problem(`marker ${m.index}: translation is ${t.language}/${t.charName}, script has ${m.language}/${m.charName}`);
}
if (translations.length !== srcMarkers.length)
  problem(`${translations.length} translations for ${srcMarkers.length} requested markers`);

// --- 4. The requested @@ lines of the output match the source markers in order:
// right text (with " ??" for low confidence), speaker and language, and the
// start of the writer's line (TC, speaker) unchanged. A line that split.ts cut
// (`parts` in translations.json) has one more line for each part after the
// first, with the TC of that part. No other line is added.
const decode = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const outMarkers = parseMarkers(outXml, src.selectedIds).markers;
const head = (raw: string) => raw.slice(0, findMarker(raw)?.at ?? 0);
const textOf = (raw: string) => decode((findMarker(raw)?.rest ?? "").replace(/^\s*/, ""));
const checkText = (where: string, got: string, exp: string) => {
  if (got !== exp) problem(`${where}: text differs\n    got: ${got.slice(0, 60)}\n    exp: ${exp.slice(0, 60)}`);
  if (/&(amp|lt|gt|quot);/.test(got)) problem(`${where}: double-escaped text "${got.slice(0, 40)}"`);
  if (/\s\/\s/.test(got)) problem(`${where}: " / " join in text`);
};
// The TCs around each line in the source: a new TC must lie between them.
const srcLine = new Map(parseScript(src.xml, src.selectedIds).lines.filter((l) => l.kind === "marker").map((l) => [l.marker!.index, l]));
let at = 0; // position in outMarkers
let added = 0;
let splitLines = 0;
for (const m of srcMarkers) {
  const t = byIndex.get(m.index);
  const where = `marker ${m.index}`;
  const o = outMarkers[at++];
  if (!o) {
    problem(`${where}: the output has no line for it`);
    continue;
  }
  // The TC that the writer typed on the line is in the text before the marker;
  // a TC in a run of its own is covered by check 6.
  if (head(o.rawText) !== head(m.rawText))
    problem(`${where}: line start before @@ changed\n    got: ${head(o.rawText)}\n    exp: ${head(m.rawText)}`);
  if (o.language !== m.language) problem(`${where}: language ${o.language}, expected ${m.language}`);
  if (o.charName !== m.charName) problem(`${where}: speaker ${o.charName}, expected ${m.charName}`);
  if (!t) continue;
  const low = t.confidence === "low" ? " ??" : "";
  const parts = partsOf(t);
  if (t.parts && !parts) problem(`${where}: the parts in translations.json do not give the translation, or a part has no TC`);
  if (!parts) {
    checkText(where, textOf(o.rawText), translationText(t) + low);
    continue;
  }
  splitLines++;
  checkText(`${where} part 1`, textOf(o.rawText), parts[0].text.trim() + low);
  const line = srcLine.get(m.index);
  let before = line?.tcPrev ?? m.timestamp;
  for (const [k, p] of parts.slice(1).entries()) {
    const wherePart = `${where} part ${k + 2}`;
    const a = outMarkers[at++];
    added++;
    if (!a) {
      problem(`${wherePart}: the output has no line for it`);
      continue;
    }
    const expHead = `${[tcText(p.tc!), m.charName].filter(Boolean).join(" ")} `;
    if (head(a.rawText) !== expHead) problem(`${wherePart}: line start "${head(a.rawText)}", expected "${expHead}"`);
    if (a.language !== m.language) problem(`${wherePart}: language ${a.language}, expected ${m.language}`);
    if (p.tc! <= before) problem(`${wherePart}: TC ${tcText(p.tc!)} is not after the TC above it (${tcText(before)})`);
    if (line && p.tc! > line.tcNext) problem(`${wherePart}: TC ${tcText(p.tc!)} is after the next TC of the script (${tcText(line.tcNext)})`);
    before = p.tc!;
    checkText(wherePart, textOf(a.rawText), p.text.trim() + low);
  }
}
if (outMarkers.length !== srcMarkers.length + added)
  problem(`output has ${outMarkers.length} requested @@ lines, expected ${srcMarkers.length} of the script and ${added} added for split lines — lines were added or lost`);
// The added lines are whole paragraphs, and nothing else is a new paragraph.
const paragraphs = (xml: string) => (xml.match(/<hp:p[ >]/g) ?? []).length;
if (paragraphs(outXml) !== paragraphs(src.xml) + added)
  problem(`output has ${paragraphs(outXml)} paragraphs, expected ${paragraphs(src.xml)} of the script and ${added} added`);
// The new TCs fit the sequence of the script: no TC of the output is out of sequence that was in sequence before.
const outOfSequence = (xml: string) => parseScript(xml, src.selectedIds).lines.filter((l) => l.tcSuspect !== undefined).map((l) => l.tcSuspect).join(" ");
if (outOfSequence(outXml) !== outOfSequence(src.xml))
  problem(`TCs out of sequence: [${outOfSequence(outXml)}] in the output, [${outOfSequence(src.xml)}] in the script`);

// --- 5. @@ runs that are not requested are untouched (line-layout cache aside, which
// replace.ts strips everywhere). The added lines are in the requested style, so
// they are not in this list and not in the text of check 6.
const stripLayout = (s: string) => s.replace(/<hp:linesegarray>[\s\S]*?<\/hp:linesegarray>/g, "");
const tTexts = (xml: string) => [...xml.matchAll(/<hp:t>(.*?)<\/hp:t>/gs)].map((m) => m[1]);
const nonBold = (xml: string) =>
  [...xml.matchAll(/<hp:run\s+charPrIDRef="(\d+)">(.*?)<\/hp:run>/gs)]
    .filter(([, id, content]) => !src.selectedIds.has(id) && tTexts(content).some((t) => hasMarker(tText(t))))
    .map(([, , content]) => stripLayout(content));
const nbSrc = nonBold(src.xml);
const nbOut = nonBold(outXml);
if (nbSrc.length !== nbOut.length) problem(`@@ runs that are not requested: ${nbSrc.length} in source, ${nbOut.length} in output`);
else nbSrc.forEach((r, i) => r !== nbOut[i] && problem(`@@ run ${i} that is not requested changed`));

// --- 6. All other text is unchanged.
const plainText = (xml: string) =>
  tTexts(xml).filter((t) => !hasMarker(tText(t))).join("\n");
if (plainText(src.xml) !== plainText(outXml)) problem("non-marker text differs between source and output");

// --- Report
const conf = { high: 0, medium: 0, low: 0 } as Record<string, number>;
for (const t of translations) conf[t.confidence] = (conf[t.confidence] ?? 0) + 1;
console.log(`${path.basename(outPath)}`);
console.log(`  requested markers ${srcMarkers.length} (selection "${ruleText(src.rule)}"), translated ${translations.length}, output lines ${outMarkers.length} (must equal requested markers and added lines)`);
console.log(`  split lines: ${splitLines}, lines added with a new TC: ${added}`);
console.log(`  other @@ lines untouched: ${nbSrc.length}`);
console.log(`  confidence high/medium/low: ${conf.high}/${conf.medium}/${conf.low} (low ones marked ??)`);
if (problems.length) {
  console.error(`\n${problems.length} problem(s):`);
  for (const p of problems.slice(0, MAX_LISTED)) console.error(`  ${p}`);
  if (problems.length > MAX_LISTED) console.error(`  ... and ${problems.length - MAX_LISTED} more`);
  process.exit(1);
}
console.log("  OK");
