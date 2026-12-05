// The billable time of an episode.
//
// Translation lines (requested @@ lines) that follow each other in the script
// are one block. A block is billed in one of two ways:
//
//   by the script   from the TC of its first line to the TC of the line after
//                   the block. This needs no model and no audio, and the client
//                   can check it in the script. It is used when the first line
//                   of the block has a TC of its own and the line after the
//                   block has one too.
//   by the speech   the audio that the translations were written from: the
//                   time spans that the listening model reported for the lines
//                   of the block. It is used when one of the two TCs is not
//                   there: the first line then shares the TC of a line above
//                   it, or the block runs on into lines with no TC, and the
//                   script time would count Korean speech around the block
//                   (1124: TC 15413 to 15435 is 22 s for 7 s of Italian).
//
// A block in which no pass heard a line is not billed. Seconds are counted one
// time where two blocks overlap.
import fs from "fs";
import path from "path";
import { extractHwpx } from "./hwpx";
import type { Translation } from "./replace";
import { parseScript, type ScriptLine } from "./script";

/** Seconds covered by the spans, counted once where they overlap. */
export function unionSeconds(spans: [number, number][]): number {
  const s = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let cur: [number, number] | null = null;
  for (const [a, b] of s) {
    if (!cur) cur = [a, b];
    else if (a <= cur[1]) cur[1] = Math.max(cur[1], b);
    else {
      total += cur[1] - cur[0];
      cur = [a, b];
    }
  }
  return Math.round((cur ? total + cur[1] - cur[0] : total) * 10) / 10;
}

export interface BillBlock {
  /** The translation lines of the block, in script order. */
  markers: number[];
  by: "script" | "speech";
  /** The time spans that are billed for the block, in seconds from the start of the media. */
  spans: [number, number][];
  seconds: number;
  /** For a block billed by the speech: which TC is not there. */
  why?: string;
}

const heard = (t: Translation | undefined) => !!t && (t.speech_end ?? 0) > (t.speech_start ?? 0);

/** The blocks of translation lines and how each is billed. `keep` leaves lines out (for the share of the " ??" lines). */
export function billBlocks(lines: ScriptLine[], translations: Translation[], keep: (t: Translation) => boolean = () => true): BillBlock[] {
  const byIndex = new Map(translations.map((t) => [t.markerIndex, t]));
  const blocks: BillBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind !== "marker") continue;
    let j = i;
    while (lines[j + 1]?.kind === "marker") j++;
    const first = lines[i];
    const next = lines[j + 1];
    const mine = lines.slice(i, j + 1).map((l) => byIndex.get(l.marker!.index)).filter((t): t is Translation => heard(t) && keep(t!));
    i = j;
    if (mine.length === 0) continue;
    const markers = mine.map((t) => t.markerIndex);
    const why =
      first.tc === undefined ? "the first line has no TC of its own"
      : !next ? "no line follows the block"
      : next.tc === undefined ? "the line after the block has no TC of its own"
      : next.tc <= first.tc ? "the line after the block has the same TC"
      : "";
    const spans: [number, number][] = why ? mine.map((t) => [t.speech_start!, t.speech_end!]) : [[first.tc!, next!.tc!]];
    blocks.push({ markers, by: why ? "speech" : "script", spans, seconds: unionSeconds(spans), ...(why ? { why } : {}) });
  }
  return blocks;
}

export interface Billing {
  billableSec: number;
  /** The part of billableSec that comes from " ??" lines alone. */
  billableLowSec: number;
  blocksByScript: number;
  blocksBySpeech: number;
  /** The seconds of each kind of block, before overlaps between blocks are taken out. */
  secByScript: number;
  secBySpeech: number;
  /** The figure of the rule before 5 December 2026: the speech spans of all lines. */
  speechSpansSec: number;
  blocks: BillBlock[];
}

export function billing(lines: ScriptLine[], translations: Translation[]): Billing {
  const blocks = billBlocks(lines, translations);
  const total = (bs: BillBlock[]) => unionSeconds(bs.flatMap((b) => b.spans));
  const sum = (bs: BillBlock[]) => Math.round(bs.reduce((a, b) => a + b.seconds, 0) * 10) / 10;
  const billableSec = total(blocks);
  const script = blocks.filter((b) => b.by === "script");
  const speech = blocks.filter((b) => b.by === "speech");
  return {
    billableSec,
    billableLowSec: Math.round((billableSec - total(billBlocks(lines, translations, (t) => t.confidence !== "low"))) * 10) / 10,
    blocksByScript: script.length,
    blocksBySpeech: speech.length,
    secByScript: sum(script),
    secBySpeech: sum(speech),
    speechSpansSec: unionSeconds(translations.filter(heard).map((t) => [t.speech_start!, t.speech_end!])),
    blocks,
  };
}

/** Writes <work-dir>/speech_duration.json and returns the billing. */
export function saveBilling(workDir: string, hwpxPath: string, lines: ScriptLine[], translations: Translation[]): Billing {
  const b = billing(lines, translations);
  const file = path.join(workDir, "speech_duration.json");
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        hwpx_path: hwpxPath,
        definition:
          "translation lines that follow each other are one block. A block is billed from the TC of its first line to the TC of the line after the block, when both lines have a TC of their own; if not, by the speech spans [speech_start, speech_end] of its lines in translations.json. Seconds are counted once where blocks overlap. A block that no pass heard is not billed.",
        billable_sec: b.billableSec,
        billable_min: Math.round((b.billableSec / 60) * 10) / 10,
        of_which_only_low_confidence_lines_sec: b.billableLowSec,
        blocks_by_script_tc: b.blocksByScript,
        blocks_by_speech: b.blocksBySpeech,
        sec_by_script_tc: b.secByScript,
        sec_by_speech: b.secBySpeech,
        speech_spans_of_all_lines_sec: b.speechSpansSec,
        markers: translations.length,
        markers_low_confidence: translations.filter((t) => t.confidence === "low").length,
        markers_not_heard: translations.filter((t) => !heard(t)).length,
        blocks: b.blocks.map((x) => ({ markers: x.markers, by: x.by, seconds: x.seconds, spans: x.spans, ...(x.why ? { why: x.why } : {}) })),
      },
      null,
      1,
    ),
  );
  return b;
}

/** One line for the output of a command. */
export function billingSummary(b: Omit<Billing, "blocks">): string {
  const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;
  return (
    `billable ${mmss(b.billableSec)} (${b.billableSec} s): ${b.blocksByScript} blocks by the script TCs (${b.secByScript} s), ` +
    `${b.blocksBySpeech} blocks by the heard speech (${b.secBySpeech} s)` +
    (b.billableLowSec ? `; ${b.billableLowSec} s come from ?? lines alone` : "")
  );
}

// CLI: bun src/billing.ts <work-dir> [<work-dir> ...]
// Computes the billable time of an episode that is already translated and writes speech_duration.json.
if (import.meta.main) {
  const dirs = process.argv.slice(2);
  if (dirs.length === 0) {
    console.error("Usage: bun src/billing.ts <work-dir> [<work-dir> ...]");
    process.exit(1);
  }
  let all = 0;
  for (const dir of dirs) {
    const ep: { id: string; hwpx: string; select?: string } = JSON.parse(fs.readFileSync(path.join(dir, "episode.json"), "utf-8"));
    const translations: Translation[] = JSON.parse(fs.readFileSync(path.join(dir, "translations.json"), "utf-8"));
    const hwpx = extractHwpx(ep.hwpx, ep.select);
    const b = saveBilling(dir, ep.hwpx, parseScript(hwpx.xml, hwpx.selectedIds).lines, translations);
    all += b.billableSec;
    console.log(`${ep.id}: ${billingSummary(b)}; by the speech spans of all lines it was ${b.speechSpansSec} s`);
  }
  if (dirs.length > 1) console.log(`All episodes: billable ${Math.floor(all / 60)}:${String(Math.round(all % 60)).padStart(2, "0")} (${Math.round(all * 10) / 10} s)`);
}
