// CLI: change one line after review, then apply, verify and deliver again.
//
//   bun src/fix.ts <work-dir> <marker> "<new Korean text>" [--confidence high|medium|low] [--source "<heard words>"]
//   bun src/fix.ts <work-dir> <marker>.<part> "<new Korean text>" [--confidence high|medium|low]
//
// The line's confidence becomes "high" (no " ??") unless --confidence says otherwise.
//
// When the new text is one of the readings of the line (a pass in
// evidence.json, or a reading that relisten.ts printed and kept in
// relisten.json), the line also takes the heard words and the time span of that
// reading. So a line that no pass heard gets its billable span, and a line with
// speech of 30 s or more is split again here (split.ts). For a text that is
// typed by hand, --source gives the heard words; with no heard words a long
// line stays one line.
//
// A long line that split.ts cut into several lines has parts: 64.1 is the
// writer's line of marker 64, 64.2 the first added line. A change of one part
// keeps the cuts and their TCs.
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { extractHwpx, repackHwpx } from "./hwpx";
import { unionSeconds } from "./pipeline";
import { partsOf, replaceMarkers, type Translation } from "./replace";
import { readingOf, splitWorkDir } from "./resplit";
import { ruleText } from "./select";
import { SPLIT } from "./split";

const USAGE = 'Usage: bun src/fix.ts <work-dir> <marker>[.<part>] "<new Korean text>" [--confidence high|medium|low] [--source "<heard words>"]';
const args = process.argv.slice(2);
/** Takes `--name value` out of the arguments. */
const option = (name: string): string | undefined => {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  return args.splice(at, 2)[1] ?? "";
};
const confidence = (option("--confidence") ?? "high") as Translation["confidence"];
const sourceArg = option("--source")?.trim();
const [workDir, markerArg, text] = args;
const [, markerText, partText] = /^(\d+)(?:\.(\d+))?$/.exec(markerArg ?? "") ?? [];
const marker = Number(markerText ?? NaN);
const part = partText === undefined ? null : Number(partText);
if (args.length !== 3 || !Number.isInteger(marker) || !text?.trim() || !["high", "medium", "low"].includes(confidence) || sourceArg === "") {
  console.error(USAGE);
  process.exit(1);
}
if (part !== null && sourceArg) {
  console.error("--source goes with a change of the full line, not of one part.");
  process.exit(1);
}
const ep: { hwpx: string; output: string; select?: string } = JSON.parse(fs.readFileSync(path.join(workDir, "episode.json"), "utf-8"));
const jsonPath = path.join(workDir, "translations.json");
let translations: Translation[] = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
let t = translations.find((x) => x.markerIndex === marker);
if (!t) {
  console.error(`No marker ${marker} in ${jsonPath} (markers are 0 to ${translations.length - 1}).`);
  process.exit(1);
}
const parts = partsOf(t);
let splitAgain = false;
if (part !== null) {
  if (!parts || part < 1 || part > parts.length) {
    console.error(parts ? `Marker ${marker} has parts 1 to ${parts.length}.` : `Marker ${marker} is one line: give the marker with no part number.`);
    process.exit(1);
  }
  console.log(`#${marker} part ${part} ${t.charName}\n  was (${t.confidence}): ${parts[part - 1].text}\n  now (${confidence}): ${text.trim()}`);
  parts[part - 1].text = text.trim();
  t.parts = parts;
  t.translation = parts.map((p) => p.text).join(" ");
  // The heard words that fix.ts saved are for the text before this change.
  delete t.source;
} else {
  console.log(`#${marker} ${t.charName}\n  was (${t.confidence}): ${t.translation}\n  now (${confidence}): ${text.trim()}`);
  t.translation = text.trim();
  delete t.parts;
  const reading = readingOf(workDir, marker, text);
  const source = sourceArg || reading?.source;
  if (source) t.source = source;
  else delete t.source;
  if (reading && (reading.start !== t.speech_start || reading.end !== t.speech_end)) {
    console.log(`  The text is a reading of this line: its speech is ${reading.start} s to ${reading.end} s (was ${t.speech_start} s to ${t.speech_end} s).`);
    t.speech_start = reading.start;
    t.speech_end = reading.end;
  }
  if ((t.speech_end ?? 0) - (t.speech_start ?? 0) >= SPLIT.minSpan) {
    if (source) splitAgain = true;
    else {
      console.log(
        `  The speech of this line is ${SPLIT.minSpan} s or longer, but the heard words of the new text are not known, so it stays one line. ` +
          `To split it, give the words in the original language with --source, or set a reading of relisten.ts as the text.`,
      );
    }
  } else if (parts) console.log(`  The line was ${parts.length} lines with their own TCs. It is one line again.`);
}
t.confidence = confidence;
fs.writeFileSync(jsonPath, JSON.stringify(translations, null, 1));

if (splitAgain) {
  // The cuts of the old text do not fit the new text: pair, align and cut this line again.
  try {
    const r = await splitWorkDir(workDir);
    translations = r.translations;
    t = translations.find((x) => x.markerIndex === marker)!;
    const why = r.report.notSplit.find((n) => n.marker === marker)?.reason;
    console.log(t.parts ? `  The line is split into ${t.parts.length} lines with their own TCs.` : `  The line stays one line: ${why ?? "no cut"}.`);
  } catch (e: any) {
    console.log(`  The line stays one line: the split did not run (${e?.message ?? e}). Run "bun src/resplit.ts ${workDir}" when the cause is fixed.`);
  }
}

// The billable figure follows the spans and the confidence of the lines.
const durFile = path.join(workDir, "speech_duration.json");
if (fs.existsSync(durFile)) {
  const d = JSON.parse(fs.readFileSync(durFile, "utf-8"));
  const spans = (keep: (x: Translation) => boolean): [number, number][] =>
    translations.filter(keep).map((x) => [x.speech_start ?? x.timestamp, x.speech_end ?? x.timestamp]);
  const all = unionSeconds(spans(() => true));
  if (all !== d.billable_sec) console.log(`  billable: ${all} s (was ${d.billable_sec} s)`);
  d.billable_sec = all;
  d.billable_min = Math.round((all / 60) * 10) / 10;
  d.of_which_only_low_confidence_lines_sec = Math.round((all - unionSeconds(spans((x) => x.confidence !== "low"))) * 10) / 10;
  d.markers_low_confidence = translations.filter((x) => x.confidence === "low").length;
  d.markers_not_heard = translations.filter((x) => (x.speech_end ?? 0) <= (x.speech_start ?? 0)).length;
  fs.writeFileSync(durFile, JSON.stringify(d, null, 1));
}

const hwpx = extractHwpx(ep.hwpx, ep.select);
const outPath = repackHwpx(hwpx, replaceMarkers(hwpx.xml, translations, hwpx.selectedIds));
try {
  const out = execFileSync("bun", [path.join(import.meta.dir, "verify.ts"), ep.hwpx, "--select", ruleText(hwpx.rule)], { cwd: path.resolve(import.meta.dir, "..") });
  console.log(out.toString().trim());
} catch (e: any) {
  console.error(`${e.stdout ?? ""}${e.stderr ?? ""}`);
  console.error("verify.ts found problems. The delivered file was not replaced.");
  process.exit(1);
}
fs.copyFileSync(outPath, ep.output);
console.log(`Wrote ${ep.output}`);
