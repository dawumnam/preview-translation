// CLI: cut the long lines of an episode that is already translated, then apply, verify and deliver again.
//
//   bun src/resplit.ts <work-dir> [--fresh] [--keep-audio]
//
// It needs no listening: the heard words are in evidence.json, or on the line
// itself when fix.ts set its text. It decodes the audio again (episode.json
// names the media file), runs split.ts, and writes translations.json and the
// delivered file. Use it for an episode from before 5 December 2026, or after a
// change of the split rule. --fresh ignores the saved pairing and times in
// split.json. fix.ts calls splitWorkDir() itself when it changes a long line.
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { decodeAudio, mediaDuration } from "./audio";
import { extractHwpx, repackHwpx } from "./hwpx";
import { usageReport } from "./llm";
import { MODELS, cleanText } from "./pipeline";
import { replaceMarkers, type Translation } from "./replace";
import { parseScript } from "./script";
import { ruleText } from "./select";
import { splitLongLines, splitSummary, type SplitReport } from "./split";

/** One reading of a line: the Korean text, the heard words, and the time span of the speech. */
export interface Reading {
  ko: string;
  source: string;
  start: number;
  end: number;
}

const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const readJson = <T>(file: string, otherwise: T): T => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return otherwise;
  }
};

/**
 * The reading of a line that has this Korean text: one of the three passes
 * (evidence.json) or of a later relisten.ts (relisten.json). null when the
 * text is none of them: it was typed by hand.
 */
export function readingOf(workDir: string, marker: number, text: string): Reading | null {
  const evidence = readJson<{ marker: number; listens: (Reading & { heard?: boolean })[] }[]>(path.join(workDir, "evidence.json"), []);
  const again = readJson<Record<string, Reading[]>>(path.join(workDir, "relisten.json"), {});
  const all = [...(evidence.find((e) => e.marker === marker)?.listens ?? []), ...(again[marker] ?? [])];
  return all.find((r) => r.source?.trim() && flat(cleanText(r.ko ?? "")) === flat(text)) ?? null;
}

/** Runs the split on a work directory and saves translations.json. Nothing is applied to the document. */
export async function splitWorkDir(
  workDir: string,
  o: { fresh?: boolean; keepAudio?: boolean } = {},
): Promise<{ translations: Translation[]; report: SplitReport }> {
  const ep = readJson<{ id: string; media: string; hwpx: string; select?: string } | null>(path.join(workDir, "episode.json"), null);
  if (!ep) throw new Error(`${workDir} has no episode.json: it is not a work directory of run.ts.`);
  const jsonPath = path.join(workDir, "translations.json");
  const translations: Translation[] = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));

  // The heard words of a line: those that fix.ts saved with a text set by hand,
  // or those of the reading that the line's text still is.
  const sources = new Map<number, string>();
  for (const t of translations) {
    const source = t.source?.trim() || readingOf(workDir, t.markerIndex, t.translation ?? "")?.source;
    if (source) sources.set(t.markerIndex, source);
  }

  const hwpx = extractHwpx(ep.hwpx, ep.select);
  const { lines } = parseScript(hwpx.xml, hwpx.selectedIds);
  const pcm = path.join(workDir, "audio.pcm");
  const hadAudio = fs.existsSync(pcm);
  if (!hadAudio) await decodeAudio(ep.media, pcm, await mediaDuration(ep.media));
  try {
    const report = await splitLongLines({
      translations, sources, lines, pcm, workDir, model: MODELS.judge, fresh: o.fresh,
      log: (m) => console.error(`[${ep.id}] ${m}`),
    });
    fs.writeFileSync(jsonPath, JSON.stringify(translations, null, 1));
    return { translations, report };
  } finally {
    if (!hadAudio && !o.keepAudio) fs.rmSync(pcm, { force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  const [workDir] = args.filter((a) => !a.startsWith("--"));
  if (!workDir || [...flags].some((f) => !["--fresh", "--keep-audio"].includes(f))) {
    console.error("Usage: bun src/resplit.ts <work-dir> [--fresh] [--keep-audio]");
    process.exit(1);
  }
  const ep: { id: string; hwpx: string; output: string; select?: string } = JSON.parse(fs.readFileSync(path.join(workDir, "episode.json"), "utf-8"));
  const { translations, report } = await splitWorkDir(workDir, { fresh: flags.has("--fresh"), keepAudio: flags.has("--keep-audio") });
  console.log(`${ep.id}: ${splitSummary(report)}`);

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
  const usage = usageReport();
  console.log(`Model calls: ${Object.entries(usage).map(([m, u]) => `${m} ${u.calls} calls, ${u.input} in, ${u.output + u.thoughts} out`).join("; ") || "none"}.`);
}
