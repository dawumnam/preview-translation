// Long lines become several lines, each with its own TC.
//
// A line whose speech is 30 s or longer is hard to edit with one TC. This step
// cuts its translation at sentence ends into parts of about 10 s. The words
// stay as the listening passes wrote them; only the place of each cut and its
// TC are new.
//
//   1. pair   A text model cuts the heard words and the Korean translation
//             into pieces that belong together, sentence by sentence. A rule
//             on characters cannot do this for every language: Thai and Lao
//             write no sentence marks, and Hindi, Urdu, Armenian and others
//             have marks of their own. Code checks that the pieces of each
//             text, joined, are that text letter for letter, and takes the
//             pieces from the original text, so the model cannot change a word.
//   2. align  A forced aligner (tools/align, a local model) finds each heard
//             word in the audio. The times of a listening model are text that
//             the model wrote, and they change from run to run; the aligner
//             gives the same times for the same audio and words.
//   3. cut    Code picks the cuts. The start of a piece is a possible cut only
//             when the aligner gave the same time for it on two different
//             clips of the audio. On 87 Italian lines another aligner confirmed
//             97% of such times and 69% of the others (5 December 2026).
//
// The first part stays on the writer's line. A line gets no cut where the
// check fails: the result is then a longer part, not a doubtful TC.
import { spawn } from "child_process";
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { callJson } from "./llm";
import { LANG_NAME } from "./parser";
import { partsOf, type Translation, type TranslationPart } from "./replace";
import type { ScriptLine } from "./script";

export const SPLIT = {
  /** A line is split when its speech is this long, in seconds. */
  minSpan: 30,
  /** The length that the parts aim for, in seconds. */
  target: 10,
  /** No part is shorter than this, in seconds. */
  minPart: 5,
  /** The aligner runs on the speech with each of these margins, in seconds. */
  margins: [2, 8],
  /** The start of a piece counts when the two runs differ by this much at most, in seconds. */
  agree: 0.5,
};

const ROOT = path.resolve(import.meta.dir, "..");
const flat = (s: string) => s.replace(/\s+/g, " ").trim();

// Letters, digits and the marks that belong to letters (Thai and Indic vowel signs).
const isLetter = (ch: string) => /[\p{L}\p{N}\p{M}]/u.test(ch);
const lettersOf = (s: string) => [...s].filter(isLetter).join("").toLowerCase();

/**
 * The text cut where the pieces end. `pieces` is a model's copy of the text in
 * parts; the result is the same parts taken from the text itself. null when
 * the pieces are not the text letter for letter (spaces and punctuation can
 * differ), or, with `atSpaces`, when a cut is inside a word. Joined with one
 * space, the result is the text again for a language that writes spaces.
 */
export function cutText(text: string, pieces: string[], atSpaces: boolean): string[] | null {
  const chars = [...flat(text)];
  if (pieces.length === 0 || lettersOf(chars.join("")) !== pieces.map(lettersOf).join("")) return null;
  const out: string[] = [];
  let pos = 0;
  for (const [n, piece] of pieces.entries()) {
    let want = [...piece].filter(isLetter).length;
    if (want === 0) return null;
    const from = pos;
    for (; want > 0; pos++) if (isLetter(chars[pos])) want--;
    // The marks after the last letter (. ? ! " and the like) belong to this piece.
    while (pos < chars.length && !isLetter(chars[pos]) && !/\s/.test(chars[pos])) pos++;
    if (n === pieces.length - 1) pos = chars.length;
    else if (atSpaces && !/\s/.test(chars[pos])) return null;
    out.push(chars.slice(from, pos).join("").trim());
  }
  return out;
}

/** The two texts in pieces: S[i] of the heard words is K[i] of the translation. */
export interface Pairing {
  S: string[];
  K: string[];
  /** ISO 639-3 code of the language of the heard words ("ita"), or null. */
  language: string | null;
}

const PAIR_SCHEMA = {
  type: "OBJECT",
  properties: {
    language: { type: "STRING", description: "ISO 639-3 code of the language of the speech, three lower-case letters (ita, kat, eng, vie, deu, tha)" },
    pieces: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          s: { type: "STRING", description: "A piece of the speech, copied exactly" },
          k: { type: "STRING", description: "The piece of the Korean translation that translates it, copied exactly" },
        },
        required: ["s", "k"],
      },
    },
  },
  required: ["language", "pieces"],
};

/**
 * The heard words and the translation, cut into pieces that belong together.
 * null when the model gives no answer that passes the check of cutText().
 */
export async function pairSentences(source: string, ko: string, languageCode: string, model: string): Promise<Pairing | null> {
  const name = LANG_NAME[languageCode];
  const prompt = `Below are a speech as it was heard and its Korean translation. The translation follows the order of the speech.${name ? ` The script says that the speech is in ${name}; the words themselves decide.` : ""}

Cut the two texts into pieces that belong together: piece 1 of the speech is translated by piece 1 of the Korean text, piece 2 by piece 2, and so on.
- A piece is one sentence of the speech with the sentence of the Korean text that translates it.
- Where a sentence of one text has no sentence of its own in the other text, put the sentences that belong together into one piece.
- Make each piece as short as these rules permit.
- Where a language writes no sentence marks (Thai, Lao), cut where a sentence ends by its meaning.

Copy the text of each piece exactly, character for character. The pieces of a text, joined in order, must give the full text: leave nothing out, add nothing, change nothing, translate nothing.

Also give the language of the speech.

## Speech
${flat(source)}

## Korean translation
${flat(ko)}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await callJson<{ language?: string; pieces?: { s?: string; k?: string }[] }>({
      model, parts: [{ text: prompt }], schema: PAIR_SCHEMA, thinkingLevel: "LOW",
      timeoutMs: 90_000, hedgeAfterMs: [30_000, 60_000], attempts: 2, label: "pair sentences",
    });
    const pieces = r.value?.pieces;
    if (!Array.isArray(pieces) || pieces.length === 0) continue;
    const S = cutText(source, pieces.map((p) => p?.s ?? ""), false);
    const K = cutText(ko, pieces.map((p) => p?.k ?? ""), true);
    if (!S || !K) continue;
    const language = (r.value!.language ?? "").trim().toLowerCase();
    return { S, K, language: /^[a-z]{3}$/.test(language) ? language : null };
  }
  return null;
}

/** A place where the line can be cut: the time of the start of a piece, and the number of that piece (from 0). */
export interface CutPoint {
  t: number;
  k: number;
}

/**
 * The possible cuts of a line: the start of each piece after the first, where
 * the two aligner runs agree and the TC (whole seconds) lies after `after` and
 * not after `notAfter`.
 */
export function cutPoints(starts: number[][], after: number, notAfter: number): CutPoint[] {
  const [tight, wide] = starts;
  const out: CutPoint[] = [];
  for (let k = 1; k < tight.length; k++) {
    const t = tight[k];
    if (!Number.isFinite(t) || !Number.isFinite(wide[k]) || Math.abs(t - wide[k]) > SPLIT.agree) continue;
    const tc = Math.floor(t);
    if (tc <= after || tc > notAfter) continue;
    out.push({ t, k });
  }
  return out;
}

/**
 * Which of the possible cuts to use, so that the parts of [start, end] are
 * near the target length and none is shorter than the minimum. The same input
 * gives the same cuts.
 */
export function chooseCuts(start: number, end: number, points: CutPoint[], target = SPLIT.target, minPart = SPLIT.minPart): CutPoint[] {
  const inside = points.filter((p) => p.t - start >= minPart && end - p.t >= minPart).sort((a, b) => a.t - b.t);
  const pts = [{ t: start, k: 0 }, ...inside, { t: end, k: -1 }];
  const n = pts.length;
  const best = new Array<number>(n).fill(Infinity);
  const prev = new Array<number>(n).fill(-1);
  best[0] = 0;
  for (let b = 1; b < n; b++) {
    for (let a = 0; a < b; a++) {
      const len = pts[b].t - pts[a].t;
      if (best[a] === Infinity || (len < minPart && !(a === 0 && b === n - 1))) continue;
      const cost = best[a] + (len - target) ** 2;
      if (cost < best[b]) {
        best[b] = cost;
        prev[b] = a;
      }
    }
  }
  const chain: number[] = [];
  for (let k = prev[n - 1]; k > 0; k = prev[k]) chain.push(k);
  return chain.reverse().map((k) => pts[k]);
}

/** The parts of a translation for the chosen cuts. The first part has no TC. */
export function makeParts(K: string[], cuts: CutPoint[]): TranslationPart[] {
  const from = [0, ...cuts.map((c) => c.k)];
  return from.map((k, i) => ({
    ...(i > 0 ? { tc: Math.floor(cuts[i - 1].t) } : {}),
    text: K.slice(k, from[i + 1] ?? K.length).join(" "),
  }));
}

export interface AlignJob {
  id: string;
  start: number;
  end: number;
  lang: string | null;
  sentences: string[];
}
/** For each job: the start time of each piece for each margin, or an error text. */
export type AlignAnswer = Map<string, { starts?: number[][]; error?: string }>;
export type Aligner = (pcm: string, jobs: AlignJob[]) => Promise<AlignAnswer>;

// One aligner process at a time: each loads a 1.2 GB model and uses all cores.
let alignQueue: Promise<unknown> = Promise.resolve();

/** Runs tools/align on the jobs. The first run builds its Python environment and downloads the model. */
export const align: Aligner = (pcm, jobs) => {
  const run = alignQueue.then(
    () =>
      new Promise<AlignAnswer>((resolve, reject) => {
        const child = spawn(path.join(ROOT, "tools/align/align.sh"), [], { stdio: ["pipe", "pipe", "pipe"] });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
        child.on("error", (e) => reject(new Error(`the aligner did not start: ${e.message}`)));
        child.on("close", (code) => {
          if (code !== 0) return reject(new Error(`the aligner stopped with code ${code}: ${err.trim().split("\n").slice(-2).join(" ")}`));
          try {
            const results: { id: string; starts?: number[][]; error?: string }[] = JSON.parse(out).results;
            resolve(new Map(results.map((r) => [r.id, r])));
          } catch {
            reject(new Error("the aligner gave no valid answer"));
          }
        });
        child.stdin.end(JSON.stringify({ pcm, margins: SPLIT.margins, jobs }));
      }),
  );
  alignQueue = run.catch(() => undefined);
  return run;
};

export interface SplitReport {
  /** Lines with speech of SPLIT.minSpan seconds or more. */
  long: number;
  /** How many of them are now several lines. */
  split: number;
  /** Lines added to the document. */
  added: number;
  /** Long lines that stay one line, with the reason. */
  notSplit: { marker: number; reason: string }[];
}

/** What is kept for each long line in <work-dir>/split.json, so that a second run gives the same split. */
interface SavedSplit {
  key: string;
  pairing: Pairing;
  starts: number[][];
}

export interface SplitInput {
  /** Changed in place: `parts` is set on each line that is split, and removed from all others. */
  translations: Translation[];
  /** The heard words of each line, in the original language, for the reading that became the translation. A long line with no entry keeps the parts that it has. */
  sources: Map<number, string>;
  /** The timeline of the script (script.ts): the TCs around each line. */
  lines: ScriptLine[];
  /** The decoded soundtrack (audio.ts). */
  pcm: string;
  workDir: string;
  /** The text model for the pairing. */
  model: string;
  /** Ignore <work-dir>/split.json. */
  fresh?: boolean;
  log?: (msg: string) => void;
  /** Tests only. */
  aligner?: Aligner;
  pairer?: typeof pairSentences;
}

export async function splitLongLines(o: SplitInput): Promise<SplitReport> {
  const file = path.join(o.workDir, "split.json");
  let saved: Record<string, SavedSplit> = {};
  if (!o.fresh) {
    try {
      saved = JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch {
      // No saved split.
    }
  }
  const report: SplitReport = { long: 0, split: 0, added: 0, notSplit: [] };
  const lineOf = new Map(o.lines.filter((l) => l.kind === "marker").map((l) => [l.marker!.index, l]));
  const skip = (marker: number, reason: string) => report.notSplit.push({ marker, reason });
  const keep: Record<string, SavedSplit> = {};

  interface Work {
    t: Translation;
    source: string;
    key: string;
    pairing?: Pairing;
    starts?: number[][];
  }
  const work: Work[] = [];
  for (const t of o.translations) {
    const had = partsOf(t);
    delete t.parts;
    const span = (t.speech_end ?? 0) - (t.speech_start ?? 0);
    if (span < SPLIT.minSpan) continue;
    report.long++;
    const source = o.sources.get(t.markerIndex);
    const old = saved[t.markerIndex];
    // The parts stay as they are in two cases. One part was changed with fix.ts:
    // the heard words of the new text are not known, and the cuts are still
    // those of the speech. Or the line was cut in the first hours of 5 December
    // 2026, when code cut the sentences at punctuation: its saved entry has no
    // pieces, and a new cut would move TCs that were delivered.
    if (had && (!source?.trim() || (old && !Array.isArray(old.pairing?.S)))) {
      t.parts = had;
      report.split++;
      report.added += had.length - 1;
      if (old) keep[t.markerIndex] = old;
      continue;
    }
    if (!source?.trim()) {
      skip(t.markerIndex, "the heard words of this text are not known (the text was typed by hand, or no pass heard the line)");
      continue;
    }
    const key = createHash("sha1").update(JSON.stringify([flat(source), flat(t.translation ?? ""), t.speech_start, t.speech_end, SPLIT.margins])).digest("hex");
    work.push({ t, source, key, ...(old?.key === key ? { pairing: old.pairing, starts: old.starts } : {}) });
  }

  // 1. Pair: one text call for each line that has no saved pairing.
  const pair = o.pairer ?? pairSentences;
  await Promise.all(
    work.filter((w) => !w.pairing).map(async (w) => {
      w.pairing = (await pair(w.source, w.t.translation ?? "", w.t.language, o.model)) ?? undefined;
    }),
  );
  for (const w of work) {
    if (!w.pairing) skip(w.t.markerIndex, "the model gave no cut of the two texts that passes the check");
    else if (w.pairing.S.length < 2) {
      skip(w.t.markerIndex, "the text is one sentence");
      w.pairing = undefined;
    }
  }

  // 2. Align: one aligner process for all lines that have no saved times.
  const toAlign = work.filter((w) => w.pairing && !w.starts);
  if (toAlign.length) {
    o.log?.(`split: aligning ${toAlign.length} long lines`);
    const answer = await (o.aligner ?? align)(
      o.pcm,
      toAlign.map((w) => ({ id: String(w.t.markerIndex), start: w.t.speech_start!, end: w.t.speech_end!, lang: w.pairing!.language, sentences: w.pairing!.S })),
    );
    for (const w of toAlign) {
      const a = answer.get(String(w.t.markerIndex));
      if (a?.starts?.length === SPLIT.margins.length && a.starts.every((s) => s.length === w.pairing!.S.length)) w.starts = a.starts;
      else skip(w.t.markerIndex, `the aligner gave no times (${a?.error ?? "no answer"})`);
    }
  }

  // 3. Cut.
  for (const w of work) {
    if (!w.pairing || !w.starts) continue;
    keep[w.t.markerIndex] = { key: w.key, pairing: w.pairing, starts: w.starts };
    const line = lineOf.get(w.t.markerIndex);
    // A new TC lies after the TC above the line and not after the next TC of the script.
    const points = cutPoints(w.starts, line?.tcPrev ?? w.t.timestamp, line?.tcNext ?? Infinity);
    const cuts = chooseCuts(w.t.speech_start!, w.t.speech_end!, points);
    if (cuts.length === 0) {
      skip(w.t.markerIndex, points.length ? "no cut gives parts of the minimum length" : "the aligner runs agree on no sentence start");
      continue;
    }
    w.t.parts = makeParts(w.pairing.K, cuts);
    report.split++;
    report.added += cuts.length;
  }
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(keep, null, 1));
  fs.renameSync(`${file}.tmp`, file);
  report.notSplit.sort((a, b) => a.marker - b.marker);
  return report;
}

/** One line of text for the run output. */
export function splitSummary(r: SplitReport): string {
  if (r.long === 0) return `no line has speech of ${SPLIT.minSpan} s or more`;
  return (
    `${r.split} of ${r.long} lines with speech of ${SPLIT.minSpan} s or more are split; ${r.added} lines with a new TC are added` +
    (r.notSplit.length ? `; not split: ${r.notSplit.map((n) => `#${n.marker} (${n.reason})`).join(", ")}` : "")
  );
}
