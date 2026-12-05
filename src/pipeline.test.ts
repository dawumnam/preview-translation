// Tests for the parts that have no model in them: the script timeline, the
// window plan, the audio slices, the agreement measure, the call wrapper,
// the split of long lines and the billable time.
//   bun test
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { sliceWav, SAMPLE_RATE } from "./audio";
import { billBlocks, billing } from "./billing";
import { tidyGlossary } from "./brief";
import { callJson, copyDelay, resetPace, resetRefusal, setConcurrency } from "./llm";
import { listenOne, type Candidate } from "./listen";
import { findMarker, parseMarkers } from "./parser";
import { buildFillPrompt } from "./prompt";
import { decide, textSim } from "./reconcile";
import { partsOf, replaceMarkers, tcText, type Translation } from "./replace";
import { parseScript } from "./script";
import { colorFamily, describeStyle, formatStyleReport, parseSelect, readStyles, ruleText, selectIds, styleReport } from "./select";
import { chooseCuts, cutPoints, cutText, makeParts, splitLongLines, SPLIT, type AlignJob, type Pairing } from "./split";
import { readingOf } from "./resplit";
import { DEFAULT_WINDOW, planWindows } from "./windows";

const TAB = '<hp:tab width="1" leader="0" type="1"/>';
const BOLD = new Set(["12"]);
/** One script paragraph. `bold` puts the whole line in the bold (requested) style. */
const p = (cells: string[], bold = false) =>
  `<hp:p id="0"><hp:run charPrIDRef="${bold ? 12 : 3}"><hp:t>${cells.join(TAB)}</hp:t></hp:run></hp:p>`;
const doc = (paras: string[]) => `<hs:sec>${paras.join("")}</hs:sec>`;

const SCRIPT = doc([
  p(["1104"], true), // title: the date, not a TC
  p(["# 식당"]),
  p(["0100", "식당 fs"]),
  p(["0110", "피", "언제부터 하셨어요?"]),
  p(["", "코", "@@(조)"], true), // marker 0
  p(["", "모남", "@@(조)"], true), // marker 1
  p(["0125", "코", "30년 됐대요"]),
  p(["", "큐", "@@(조)"]), // not requested
  p(["140623", "모남", "@@(조)"], true), // marker 2, TC typo
  p(["0140", "식당 내부"]),
  p(["1000", "모남", "@@(조)"], true), // marker 3, far away
  p(["1012", "큐", "와"]),
]);

describe("script timeline", () => {
  const { lines, markers } = parseScript(SCRIPT, BOLD);
  const m = (i: number) => lines.find((l) => l.marker?.index === i)!;

  test("markers match parseMarkers one to one", () => {
    const ref = parseMarkers(SCRIPT, BOLD).markers;
    expect(markers.length).toBe(4);
    expect(lines.filter((l) => l.kind === "marker").map((l) => l.marker!.index)).toEqual([0, 1, 2, 3]);
    for (const r of ref) {
      expect(m(r.index).marker!.charName).toBe(r.charName);
      expect(m(r.index).speaker).toBe(r.charName);
    }
  });

  test("a marker is bounded by the TC lines around it", () => {
    expect(m(0).tcPrev).toBe(70); // 01:10
    expect(m(0).tcNext).toBe(85); // 01:25
    expect(m(1).tcPrev).toBe(70);
    expect(m(1).tcNext).toBe(85);
  });

  test("a TC out of sequence is not a bound", () => {
    expect(m(2).tc).toBeUndefined();
    expect(m(2).tcSuspect).toBe(14 * 3600 + 6 * 60 + 23);
    expect(m(2).tcPrev).toBe(85);
    expect(m(2).tcNext).toBe(100); // 01:40
  });

  test("the date in the title line is not a TC", () => {
    expect(lines.find((l) => l.kind === "shot" && l.text === "식당 fs")!.tcPrev).toBe(60);
    expect(lines.every((l) => l.tc !== 11 * 60 + 4)).toBe(true);
  });

  test("non-bold @@ lines are kept as unrequested turns", () => {
    const u = lines.filter((l) => l.kind === "unrequested");
    expect(u.length).toBe(1);
    expect(u[0].speaker).toBe("큐");
  });
});

describe("episode brief", () => {
  test("one spelling for each thing, picked by its count in the script", () => {
    const script = "끌라비 만드는 검여\n끌라비 맛있다\n클라피 보는 큐\n미쭈리 내부";
    const g = tidyGlossary(
      [
        { ko: "클라피", variants: ["끌라비", "틀라비"], original: "ტყლაპი", meaning: "fruit leather" },
        { ko: "미쭈리", variants: [], original: "მიწური", meaning: "earth house" },
        { ko: "하차푸리", variants: [], original: "ხაჭაპური", meaning: "cheese bread" }, // not in this script
        { ko: "끌라비", variants: [], original: "tklapi", meaning: "listed twice" },
      ],
      script,
    );
    expect(g.map((x) => x.ko)).toEqual(["끌라비", "미쭈리"]);
    expect(g[0].original).toBe("ტყლაპი");
  });
});

describe("window plan", () => {
  const { lines } = parseScript(SCRIPT, BOLD);
  const o = { ...DEFAULT_WINDOW, mediaDur: 3600 };
  const windows = planWindows(lines, o);

  test("near markers share a window, far ones do not", () => {
    expect(windows.map((w) => w.markers.map((l) => l.marker!.index))).toEqual([[0, 1, 2], [3]]);
  });

  test("each window holds the whole range of its markers", () => {
    for (const w of windows)
      for (const l of w.markers) {
        expect(w.start).toBeLessThanOrEqual(Math.max(0, l.tcPrev - o.pre));
        expect(w.end).toBeGreaterThanOrEqual(Math.min(o.mediaDur, l.tcNext + o.post));
      }
  });

  test("the prompt marks only the window's own markers, with clip times", () => {
    const text = buildFillPrompt(windows[0]);
    expect(text).toContain("▶0 코: (조지아어)");
    expect(text).toContain("▶2 모남: (조지아어)");
    expect(text).not.toContain("▶3");
    expect(text).toContain("큐: (외국어 — a foreign-language turn that is not requested)");
    // 01:10 in the script is 8 s into a window that starts at 01:02.
    expect(text).toContain("[00:08] 피: 언제부터 하셨어요?");
  });

  test("a masked line shows no text", () => {
    const key = lines.find((l) => l.text === "30년 됐대요")!;
    const text = buildFillPrompt(windows[0], { mask: new Set([key.no]) });
    expect(text).not.toContain("30년 됐대요");
    expect(text).toContain("코: (한국어 — text withheld)");
  });
});

describe("audio slices", () => {
  test("a slice is a valid WAV of the asked length", () => {
    const pcm = path.join(os.tmpdir(), `pt-test-${process.pid}.pcm`);
    const samples = new Int16Array(SAMPLE_RATE * 3).map((_, i) => i % 1000);
    fs.writeFileSync(pcm, Buffer.from(samples.buffer));
    try {
      const wav = sliceWav(pcm, 1, 2.5);
      expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
      expect(wav.readUInt32LE(24)).toBe(SAMPLE_RATE);
      expect(wav.readUInt32LE(40)).toBe(1.5 * SAMPLE_RATE * 2);
      expect(wav.length).toBe(44 + 1.5 * SAMPLE_RATE * 2);
      expect(wav.readInt16LE(44)).toBe(SAMPLE_RATE % 1000); // first sample is the one at 1.0 s
      expect(sliceWav(pcm, 2, 10).readUInt32LE(40)).toBe(SAMPLE_RATE * 2); // cut at the end of the file
    } finally {
      fs.rmSync(pcm, { force: true });
    }
  });
});

const cand = (marker: number, pass: string, ko: string, source = ko, start = 10, end = 12): Candidate => ({
  marker, pass, heard: true, source, ko, start, end, selfConfidence: "high", window: "w",
});
const map = (...cs: Candidate[]) => new Map(cs.map((c) => [c.marker, c]));

describe("decisions", () => {
  // No network in these tests: the judge model is "not there", so compare()
  // falls back on text overlap alone.
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = (async () => new Response("{}", { status: 404 })) as any;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("text overlap", () => {
    expect(textSim(cand(0, "A", "이 화덕은 300년 됐어요"), cand(0, "B", "이 화덕은 300년 됐어요."))).toBe(1);
    expect(textSim(cand(0, "A", "이 화덕은 300년 됐어요"), cand(0, "B", "내일 눈이 온대요"))).toBeLessThan(0.2);
  });

  test("three passes that agree make a line high; no model call is needed for close text", async () => {
    const say = "이 화덕은 300년 됐어요";
    const d = await decide([0], [map(cand(0, "A", say)), map(cand(0, "B", say + ".")), map(cand(0, "C", say))], "no-model");
    expect(d.get(0)!.confidence).toBe("high");
    expect(d.get(0)!.agree).toBe(3);
  });

  test("two of three make a line medium; no two make it low; nobody heard it makes it low with no text", async () => {
    const say = "여기서 30년 일했어요";
    const passes = [
      map(cand(0, "A", say), cand(1, "A", "가나다라마바사")),
      map(cand(0, "B", "전혀 다른 내용입니다"), cand(1, "B", "아자차카타파하")),
      map(cand(0, "C", say), cand(1, "C", "거너더러머버서")),
    ];
    const d = await decide([0, 1, 2], passes, "no-model");
    expect(d.get(0)!.confidence).toBe("medium");
    expect(d.get(0)!.agree).toBe(2);
    expect(d.get(0)!.pick!.ko).toBe(say);
    expect(d.get(1)!.confidence).toBe("low");
    expect(d.get(2)!.pick).toBeUndefined();
    expect(d.get(2)!.confidence).toBe("low");
  });

  test("neighbours that are the wrong way round in time are both flagged", async () => {
    const mk = (p: string) => map(cand(0, p, "첫 번째 말이에요", "x", 30, 34), cand(1, p, "두 번째 말이에요", "y", 10, 14));
    const d = await decide([0, 1], [mk("A"), mk("B"), mk("C")], "no-model");
    expect(d.get(0)!.confidence).toBe("low");
    expect(d.get(1)!.confidence).toBe("low");
    expect(d.get(0)!.reason).toContain("wrong order");
  });

  test("of the readings that agree, the one of middle length is taken", async () => {
    const d = await decide(
      [0],
      [
        map(cand(0, "A", "네, 맞아요. 여기서 30년 일했어요.", "კი, ასეა. აქ ოცდაათი წელი ვიმუშავე")),
        map(cand(0, "B", "네, 맞아요. 여기서 30년 일했어요. 그리고", "კი, ასეა. აქ ოცდაათი წელი ვიმუშავე და")),
        map(cand(0, "C", "맞아요. 여기서 30년 일했어요.", "ასეა. აქ ოცდაათი წელი ვიმუშავე")),
      ],
      "no-model",
    );
    expect(d.get(0)!.confidence).toBe("high");
    expect(d.get(0)!.pick!.pass).toBe("A");
  });
});

describe("model calls", () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.GEMINI_API_KEY;
  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env.GEMINI_API_KEY = realKey;
    resetRefusal();
    resetPace();
    setConcurrency(128);
  });
  const AUDIO = { inlineData: { mimeType: "audio/wav", data: "" } };
  const later = (ms: number, value: unknown, init: any) =>
    new Promise<Response>((resolve, reject) => {
      const t = setTimeout(() => resolve(ok(value)), ms);
      init.signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("aborted"))));
    });
  const reply = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status });
  const ok = (value: unknown) => reply({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(value) }] } }] });
  const base = { model: "m", parts: [{ text: "x" }], schema: { type: "ARRAY" } };

  test("a server error is tried again", async () => {
    process.env.GEMINI_API_KEY = "test";
    let n = 0;
    globalThis.fetch = (async () => (++n === 1 ? reply({ error: "busy" }, 503) : ok([1]))) as any;
    const r = await callJson<number[]>({ ...base, attempts: 2 });
    expect(r.value).toEqual([1]);
    expect(n).toBe(2);
  });

  test("a blocked prompt is reported and not sent again", async () => {
    process.env.GEMINI_API_KEY = "test";
    let n = 0;
    globalThis.fetch = (async () => (n++, reply({ promptFeedback: { blockReason: "OTHER" } }))) as any;
    const r = await callJson({ ...base, attempts: 4 });
    expect(r.blocked).toBe("OTHER");
    expect(n).toBe(1);
  });

  test("a slow call is overtaken by its duplicate", async () => {
    process.env.GEMINI_API_KEY = "test";
    let n = 0;
    globalThis.fetch = ((_: any, init: any) =>
      ++n === 1
        ? new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))))
        : Promise.resolve(ok({ fast: true }))) as any;
    const r = await callJson<{ fast: boolean }>({ ...base, hedgeAfterMs: 20, attempts: 1 });
    expect(r.value).toEqual({ fast: true });
    expect(n).toBe(2);
  });

  test("two slow calls are overtaken by the third copy", async () => {
    process.env.GEMINI_API_KEY = "test";
    let n = 0;
    globalThis.fetch = ((_: any, init: any) =>
      ++n <= 2
        ? new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))))
        : Promise.resolve(ok({ third: true }))) as any;
    const r = await callJson<{ third: boolean }>({ ...base, hedgeAfterMs: [10, 20], attempts: 1 });
    expect(r.value).toEqual({ third: true });
    expect(n).toBe(3);
  });

  test("a failed call with no copy on its way goes to the retry at once", async () => {
    process.env.GEMINI_API_KEY = "test";
    let n = 0;
    globalThis.fetch = (async () => (++n === 1 ? reply({ error: "busy" }, 503) : ok([2]))) as any;
    const t0 = performance.now();
    const r = await callJson<number[]>({ ...base, hedgeAfterMs: [60_000], attempts: 2 });
    expect(r.value).toEqual([2]);
    expect(performance.now() - t0).toBeLessThan(5_000); // does not wait for the 60 s copy
  });

  test("a copy starts only when the call is slow for its model", () => {
    expect(copyDelay(20_000, 0, null)).toBe(20_000); // too few calls to know the model: the delay as given
    expect(copyDelay(20_000, 0, 8_000)).toBe(20_000); // a fast model: the delay as given
    expect(copyDelay(20_000, 0, 32_000)).toBe(48_000); // a model that needs 32 s: not after 20 s
    expect(copyDelay(40_000, 1, 32_000)).toBe(80_000);
    expect(copyDelay(20_000, 0, Infinity)).toBe(Infinity); // fewer than half of the calls have answered
  });

  test("when most calls are still in flight, no call gets a copy", async () => {
    process.env.GEMINI_API_KEY = "test";
    let n = 0;
    globalThis.fetch = ((_: any, init: any) => (n++, later(80, [1], init))) as any;
    const rs = await Promise.all(Array.from({ length: 10 }, () => callJson<number[]>({ ...base, hedgeAfterMs: [10, 20], attempts: 1 })));
    expect(rs.every((r) => r.value?.[0] === 1)).toBe(true);
    expect(n).toBe(10); // all ten take 80 ms, so none is slow: the old rule sent 30 requests
  });

  test("copies do not take the calls in flight above the limit", async () => {
    process.env.GEMINI_API_KEY = "test";
    setConcurrency(2);
    let inFlight = 0;
    let most = 0;
    globalThis.fetch = ((_: any, init: any) => {
      most = Math.max(most, ++inFlight);
      return later(60, [1], init).finally(() => inFlight--);
    }) as any;
    const rs = await Promise.all(Array.from({ length: 5 }, () => callJson<number[]>({ ...base, parts: [AUDIO], hedgeAfterMs: [10, 20], attempts: 1 })));
    expect(rs.every((r) => r.value?.[0] === 1)).toBe(true);
    expect(most).toBe(2);
  });

  test("the wait for a call slot does not count in the time limit of a window", async () => {
    process.env.GEMINI_API_KEY = "test";
    setConcurrency(1);
    globalThis.fetch = ((_: any, init: any) => later(120, [], init)) as any;
    const pcm = path.join(os.tmpdir(), `pt-test-queue-${process.pid}.pcm`);
    fs.writeFileSync(pcm, Buffer.alloc(SAMPLE_RATE * 2 * 5));
    try {
      const { lines } = parseScript(SCRIPT, BOLD);
      const w = planWindows(lines, { ...DEFAULT_WINDOW, mediaDur: 5 })[0];
      const cfg = { name: "A", model: "m", thinkingLevel: "LOW" as const, fallbackModel: "f", windowLimitMs: 200 };
      // Three windows, one call slot, 120 ms for a call: the last one waits 240 ms, longer than the limit.
      const rs = await Promise.all([0, 1, 2].map(() => listenOne(cfg, w, pcm, {}, 5)));
      expect(rs.map((r) => r.failed)).toEqual([undefined, undefined, undefined]);
    } finally {
      fs.rmSync(pcm, { force: true });
    }
  });

  test("the spending cap stops all later calls at once", async () => {
    process.env.GEMINI_API_KEY = "test";
    let n = 0;
    globalThis.fetch = (async () => (n++, reply({ error: { message: "Your project has exceeded its monthly spending cap." } }, 429))) as any;
    const first = await callJson({ ...base, attempts: 4 });
    expect(first.error).toContain("spending cap");
    expect(n).toBe(1); // not retried
    const second = await callJson({ ...base, attempts: 4 });
    expect(second.error).toContain("spending cap");
    expect(n).toBe(1); // not sent
  });

  test("a window with no answer is given up after its time limit", async () => {
    process.env.GEMINI_API_KEY = "test";
    globalThis.fetch = ((_: any, init: any) =>
      new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))))) as any;
    const pcm = path.join(os.tmpdir(), `pt-test-limit-${process.pid}.pcm`);
    fs.writeFileSync(pcm, Buffer.alloc(SAMPLE_RATE * 2 * 5));
    try {
      const { lines } = parseScript(SCRIPT, BOLD);
      const w = planWindows(lines, { ...DEFAULT_WINDOW, mediaDur: 5 })[0];
      const t0 = performance.now();
      const r = await listenOne({ name: "A", model: "m", thinkingLevel: "MEDIUM", fallbackModel: "f", windowLimitMs: 100 }, w, pcm, {}, 5);
      expect(performance.now() - t0).toBeLessThan(2000);
      expect(r.failed).toContain("no answer");
      expect(r.candidates.length).toBe(w.markers.length);
      expect(r.candidates.every((c) => !c.heard)).toBe(true);
    } finally {
      fs.rmSync(pcm, { force: true });
    }
  });

  test("a truncated answer is not accepted", async () => {
    process.env.GEMINI_API_KEY = "test";
    globalThis.fetch = (async () => reply({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "[1," }] } }] })) as any;
    const r = await callJson({ ...base, attempts: 1 });
    expect(r.value).toBeUndefined();
    expect(r.error).toContain("MAX_TOKENS");
  });
});

describe("line selection", () => {
  const pr = (id: number, color: string, body: string) =>
    `<hh:charPr id="${id}" height="1000" textColor="${color}" shadeColor="none" useFontSpace="0">${body}<hh:strikeout shape="NONE"/></hh:charPr>`;
  const UL = '<hh:underline type="BOTTOM" shape="SOLID" color="#000000"/>';
  const NO_UL = '<hh:underline type="NONE" shape="SOLID" color="#000000"/>';
  const HEADER = [
    pr(3, "#000000", NO_UL), // plain
    pr(12, "#0000FF", `<hh:bold/>${UL}`), // the usual style of a requested line
    pr(13, "#000000", `<hh:bold/>${NO_UL}`), // bold only
    pr(14, "#FF0000", UL), // underline and red, not bold
  ].join("");
  const styles = readStyles(HEADER);
  const line = (id: number, cells: string[]) => `<hp:p id="0"><hp:run charPrIDRef="${id}"><hp:t>${cells.join(TAB)}</hp:t></hp:run></hp:p>`;
  const XML = doc([
    line(12, ["1104"]),
    line(3, ["0110", "피", "언제부터 하셨어요?"]),
    line(12, ["", "코", "@@(조)"]),
    line(12, ["", "모남", "@@(조)"]),
    line(3, ["", "큐", "@@(조)"]),
    line(13, ["0125", "모남", "@@(조)"]),
    line(14, ["0140", "코", "@@(조)"]),
  ]);

  test("the styles of the document are read from the header", () => {
    expect(describeStyle(styles.get("3")!)).toBe("plain");
    expect(describeStyle(styles.get("12")!)).toBe("bold underline blue");
    expect(describeStyle(styles.get("13")!)).toBe("bold");
    expect(describeStyle(styles.get("14")!)).toBe("underline red");
    expect(colorFamily("#000000")).toBe(null);
    expect(colorFamily("#808080")).toBe(null);
    expect(colorFamily("#1F4E9D")).toBe("blue");
    expect(colorFamily("none")).toBe(null);
  });

  test("the rule is read from plain words", () => {
    expect(ruleText(parseSelect("bold"))).toBe("bold");
    expect(ruleText(parseSelect("lines with Bold, underline and color"))).toBe("bold underline color");
    expect(ruleText(parseSelect("underlined blue bold"))).toBe("bold underline blue");
    expect(ruleText(parseSelect("bold color red"))).toBe("bold red");
    expect(ruleText(parseSelect("bold #0000ff"))).toBe("bold #0000FF");
    expect(() => parseSelect("bold sparkly")).toThrow("sparkly");
    expect(() => parseSelect("blue red")).toThrow("two colours");
    expect(() => parseSelect("lines with")).toThrow("names no style");
  });

  test("a style matches when it has every property of the rule", () => {
    const ids = (words: string) => [...selectIds(styles, parseSelect(words))].sort();
    expect(ids("bold")).toEqual(["12", "13"]);
    expect(ids("bold underline color")).toEqual(["12"]);
    expect(ids("bold underline blue")).toEqual(["12"]);
    expect(ids("bold red")).toEqual([]);
    expect(ids("underline")).toEqual(["12", "14"]);
    expect(ids("color")).toEqual(["12", "14"]);
    expect(ids("#0000FF")).toEqual(["12"]);
  });

  test("the selection and the marker parser count the same lines", () => {
    for (const words of ["bold", "bold underline color", "underline"]) {
      const rule = parseSelect(words);
      expect(styleReport(XML, styles, rule).selected).toBe(parseMarkers(XML, selectIds(styles, rule)).markers.length);
    }
  });

  test("lines with only a part of the usual style are listed, in the two directions", () => {
    const wide = styleReport(XML, styles, parseSelect("bold"));
    expect([wide.selected, wide.other, wide.usual]).toEqual([3, 2, "bold underline blue"]);
    expect(wide.doubtful.map((d) => [d.tc, d.selected, d.why])).toEqual([
      ["1:25", true, "will be translated, but: no underline, no blue"],
      ["1:40", false, "will not be translated, but it has: underline, red"],
    ]);
    const narrow = styleReport(XML, styles, parseSelect("bold underline color"));
    expect([narrow.selected, narrow.other]).toEqual([2, 3]);
    expect(narrow.doubtful.map((d) => [d.selected, d.why])).toEqual([
      [false, "will not be translated, but it has: bold"],
      [false, "will not be translated, but it has: underline, red"],
    ]);
    // A plain @@ line is never doubtful: the writer selects lines, and most are not requested.
    expect(wide.doubtful.some((d) => d.style === "plain")).toBe(false);
    expect(formatStyleReport(wide)[0]).toBe('selection "bold": 3 of 5 @@ lines');
    expect(formatStyleReport(styleReport(XML, styles, parseSelect("bold green"))).join("\n")).toContain("No @@ line has this style");
  });
});

describe("markers with one @", () => {
  // Script 1124 of the Italy shoot: "@이" and "@" in place of "@@(이)".
  const ONE = doc([
    p(["# 레스토랑"]),
    p(["1525", "큐", "@이"], true), // marker 0
    p(["", "주", "@이 ~ 1600"], true), // marker 1, with the end of the turn
    p(["1610", "주", "@ (짧게 끊어주세요)"], true), // marker 2, no language code, a note
    p(["", "큐", "@이"]), // not requested
    p(["1700", "큐", "아! @이 불로레"]), // not requested, Korean before the marker
    p(["1710", "피", "메일은 pd@example.com 으로"], true), // an address is not a marker
    p(["1720", "주", "@@"], true), // marker 3
  ]);

  test("the forms of a marker", () => {
    expect(findMarker("큐 @@(조) 메모")).toEqual({ at: 2, mark: "@@(조)", language: "조", rest: " 메모" });
    expect(findMarker("@@")!.language).toBe("영");
    expect(findMarker("주 @이")).toEqual({ at: 2, mark: "@이", language: "이", rest: "" });
    expect(findMarker("@(이) 메모")!.mark).toBe("@(이)");
    expect(findMarker("@ (짧게 끊어주세요)")).toEqual({ at: 0, mark: "@", language: "영", rest: " (짧게 끊어주세요)" });
    expect(findMarker("@이탈리아")!.mark).toBe("@"); // 이 opens a word here: it is not a code
    expect(findMarker("pd@example.com")).toBeNull();
    expect(findMarker("대사만 있는 줄")).toBeNull();
  });

  test("the parser, the timeline and the style report count the same lines", () => {
    const { markers } = parseMarkers(ONE, BOLD);
    expect(markers.map((m) => [m.charName, m.language, m.timestamp])).toEqual([
      ["큐", "이", 925], ["주", "이", 925], ["주", "영", 970], ["주", "영", 1040],
    ]);
    expect(markers[1].endTimestamp).toBe(960);
    expect(markers[2].hint).toBe("(짧게 끊어주세요)");
    const { lines } = parseScript(ONE, BOLD);
    expect(lines.filter((l) => l.kind === "marker").length).toBe(4);
    expect(lines.filter((l) => l.kind === "unrequested").map((l) => l.text.replace(/\s+/g, " "))).toEqual(["", "아! 불로레"]);
    const styles = new Map([["12", { bold: true, italic: false, underline: false, color: null, hex: null, highlight: false }]]);
    const r = styleReport(ONE, styles, parseSelect("bold"));
    expect([r.selected, r.other]).toEqual([4, 2]);
  });

  test("the translation goes after the marker; the marker stays as the writer typed it", () => {
    const { markers } = parseMarkers(ONE, BOLD);
    const tr: Translation[] = markers.map((m) => ({
      markerIndex: m.index, language: m.language, charName: m.charName, timestamp: m.timestamp, scene: m.scene,
      translation: `번역 ${m.index}`, confidence: m.index === 2 ? "low" : "high",
    }));
    const out = replaceMarkers(ONE, tr, BOLD);
    expect(out).toContain(`큐${TAB}@이 번역 0</hp:t>`);
    expect(out).toContain(`주${TAB}@이 번역 1</hp:t>`);
    expect(out).toContain(`주${TAB}@ 번역 2 ??</hp:t>`);
    expect(out).toContain(`주${TAB}@@ 번역 3</hp:t>`);
    expect(out).toContain(`큐${TAB}아! @이 불로레</hp:t>`);
    expect(out).toContain("pd@example.com 으로</hp:t>");
    const back = parseMarkers(out, BOLD).markers;
    expect(back.map((m) => [m.charName, m.language, m.timestamp])).toEqual(markers.map((m) => [m.charName, m.language, m.timestamp]));
    expect(back.map((m) => findMarker(m.rawText)!.rest.trim())).toEqual(["번역 0", "번역 1", "번역 2 ??", "번역 3"]);
  });
});

describe("long lines", () => {
  // One requested line at TC 10:00 with 40 s of speech, between two lines of the crew.
  const LONG = doc([p(["# 식당"]), p(["0955", "큐", "맛이 어때요?"]), p(["1000", "주", "@@(이)"], true), p(["1100", "큐", "감사합니다"])]);
  const KO = "하나예요. 둘이에요. 셋이에요. 넷이에요.";
  const SRC = "Uno. Due. Tre. Quattro.";
  const line = (over: Partial<Translation> = {}): Translation => ({
    markerIndex: 0, language: "이", charName: "주", timestamp: 600, scene: "식당",
    speech_start: 601, speech_end: 641, translation: KO, confidence: "high", ...over,
  });
  const K4 = ["하나예요.", "둘이에요.", "셋이에요.", "넷이에요."];
  const S4 = ["Uno.", "Due.", "Tre.", "Quattro."];
  /** The model's part in the tests: the two texts cut at their sentence ends. */
  const pairer = async (): Promise<Pairing> => ({ S: S4, K: K4, language: "ita" });
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "split-"));

  test("the pieces of a model are taken from the text itself", () => {
    expect(cutText(KO, K4, true)).toEqual(K4);
    // The model's copy can differ in spaces and punctuation; the result is the text as it is.
    expect(cutText("Lui mangiava... Allora, sì!  Come?", ["Lui mangiava…", "Allora sì !", "come"], false)).toEqual(["Lui mangiava...", "Allora, sì!", "Come?"]);
    expect(cutText(KO, K4, true)!.join(" ")).toBe(KO);
    // A group of sentences in one piece.
    expect(cutText(KO, ["하나예요. 둘이에요.", "셋이에요. 넷이에요."], true)).toEqual(["하나예요. 둘이에요.", "셋이에요. 넷이에요."]);
  });

  test("pieces that are not the text letter for letter are refused", () => {
    expect(cutText(KO, ["하나예요.", "둘이에요.", "넷이에요."], true)).toBeNull(); // a sentence left out
    expect(cutText(KO, ["하나예요.", "둘입니다.", "셋이에요.", "넷이에요."], true)).toBeNull(); // a word changed
    expect(cutText(KO, [...K4, "다섯이에요."], true)).toBeNull(); // a sentence added
    expect(cutText(KO, [], true)).toBeNull();
    expect(cutText(KO, ["하나예요.", "...", "둘이에요. 셋이에요. 넷이에요."], true)).toBeNull(); // a piece with no letter
    // A cut inside a Korean word would put a space into the text.
    expect(cutText(KO, ["하나", "예요. 둘이에요. 셋이에요. 넷이에요."], true)).toBeNull();
  });

  test("a language with no sentence marks and a language with no spaces can be cut", () => {
    const thai = "สวัสดีครับ วันนี้เราจะทำต้มยำกุ้ง ใส่พริกเยอะไหมครับ";
    expect(cutText(thai, ["สวัสดีครับ", "วันนี้เราจะทำต้มยำกุ้ง", "ใส่พริกเยอะไหมครับ"], false)).toEqual(["สวัสดีครับ", "วันนี้เราจะทำต้มยำกุ้ง", "ใส่พริกเยอะไหมครับ"]);
    expect(cutText("好的。谢谢！你呢？", ["好的。", "谢谢！", "你呢？"], false)).toEqual(["好的。", "谢谢！", "你呢？"]);
    expect(cutText("नमस्ते। आज हम चाय बनाएंगे।", ["नमस्ते।", "आज हम चाय बनाएंगे।"], false)).toEqual(["नमस्ते।", "आज हम चाय बनाएंगे।"]);
  });

  test("the start of a piece is a possible cut only when the two aligner runs agree", () => {
    const starts = [[601, 611.2, 621.0, 631.4], [601, 611.4, 624.0, 631.4]];
    // Piece 3 differs by 3 s between the runs: no cut there.
    expect(cutPoints(starts, 600, 660)).toEqual([{ t: 611.2, k: 1 }, { t: 631.4, k: 3 }]);
    // A new TC lies after the TC above the line and not after the next TC of the script.
    expect(cutPoints(starts, 611, 660)).toEqual([{ t: 631.4, k: 3 }]);
    expect(cutPoints(starts, 600, 620)).toEqual([{ t: 611.2, k: 1 }]);
  });

  test("the cuts give parts near the target length, and no part is shorter than the minimum", () => {
    const points = [3, 9, 12, 21, 29, 33, 38].map((t, k) => ({ t, k: k + 1 }));
    const cuts = chooseCuts(0, 40, points, 10, 5);
    expect(cuts.map((c) => c.t)).toEqual([9, 21, 29]);
    const ends = [0, ...cuts.map((c) => c.t), 40];
    for (let i = 1; i < ends.length; i++) expect(ends[i] - ends[i - 1]).toBeGreaterThanOrEqual(5);
    expect(chooseCuts(0, 40, [], 10, 5)).toEqual([]);
    expect(chooseCuts(0, 40, [{ t: 2, k: 1 }, { t: 38, k: 2 }], 10, 5)).toEqual([]);
  });

  test("the parts hold all the text; the first part has no TC", () => {
    const parts = makeParts(K4, [{ t: 611.2, k: 1 }, { t: 631.9, k: 3 }]);
    expect(parts).toEqual([{ text: "하나예요." }, { tc: 611, text: "둘이에요. 셋이에요." }, { tc: 631, text: "넷이에요." }]);
    expect(parts.map((x) => x.text).join(" ")).toBe(KO);
  });

  test("the TC is written as the scripts write it", () => {
    expect(tcText(611)).toBe("1011");
    expect(tcText(59)).toBe("0059");
    expect(tcText(4498.9)).toBe("11458");
  });

  test("a split line gets one more paragraph for each part, with TC, speaker and marker", () => {
    const t = line({ confidence: "low", parts: [{ text: "하나예요." }, { tc: 611, text: "둘이에요. 셋이에요." }, { tc: 631, text: "넷이에요." }] });
    const out = replaceMarkers(LONG, [t], BOLD);
    const paras = [...out.matchAll(/<hp:p[ >].*?<\/hp:p>/g)].map((m) => m[0]);
    expect(paras.length).toBe(4 + 2);
    expect(paras[2]).toBe(p(["1000", "주", "@@(이) 하나예요. ??"], true));
    expect(paras[3]).toBe(p(["1011", "주", "@@(이) 둘이에요. 셋이에요. ??"], true));
    expect(paras[4]).toBe(p(["1031", "주", "@@(이) 넷이에요. ??"], true));
    expect(paras[5]).toBe(p(["1100", "큐", "감사합니다"]));
    // The added lines are requested lines of the same speaker, and their TCs are in sequence.
    const ms = parseMarkers(out, BOLD).markers;
    expect(ms.map((m) => [m.timestamp, m.charName, m.language])).toEqual([[600, "주", "이"], [611, "주", "이"], [631, "주", "이"]]);
    expect(parseScript(out, BOLD).lines.some((l) => l.tcSuspect !== undefined)).toBe(false);
  });

  test("parts that do not give the full text are not used", () => {
    const t = line({ parts: [{ text: "하나예요." }, { tc: 611, text: "둘이에요." }] });
    expect(partsOf(t)).toBeNull();
    expect(replaceMarkers(LONG, [t], BOLD)).toContain(`@@(이) ${KO}</hp:t>`);
    expect(partsOf(line({ parts: [{ text: "하나예요. 둘이에요." }, { text: "셋이에요. 넷이에요." }] }))).toBeNull();
  });

  test("a long line is split, a short line is not, and a second run asks nobody", async () => {
    const dir = tmp();
    const { lines } = parseScript(LONG, BOLD);
    let aligned: AlignJob[] = [];
    let paired = 0;
    const run = (ts: Translation[], sources = new Map([[0, SRC]])) =>
      splitLongLines({
        translations: ts, sources, lines, pcm: "none", workDir: dir, model: "none",
        aligner: async (_pcm, jobs) => {
          aligned = jobs;
          return new Map(jobs.map((j) => [j.id, { starts: [[601, 611.2, 621.0, 631.4], [601.3, 611.2, 621.1, 631.4]] }]));
        },
        pairer: async (source, ko) => {
          expect([source, ko]).toEqual([SRC, KO]);
          paired++;
          return pairer();
        },
      });

    const t = line();
    const r = await run([t]);
    expect(r).toEqual({ long: 1, split: 1, added: 3, notSplit: [] });
    expect(aligned).toEqual([{ id: "0", start: 601, end: 641, lang: "ita", sentences: ["Uno.", "Due.", "Tre.", "Quattro."] }]);
    expect(t.parts).toEqual([{ text: "하나예요." }, { tc: 611, text: "둘이에요." }, { tc: 621, text: "셋이에요." }, { tc: 631, text: "넷이에요." }]);

    // The same line again: the pairing and the times come from split.json.
    aligned = [];
    const again = line();
    await run([again]);
    expect(paired).toBe(1);
    expect(aligned).toEqual([]);
    expect(again.parts).toEqual(t.parts);

    // Speech shorter than the limit: the line stays whole, and old parts are removed.
    const short = line({ speech_end: 601 + SPLIT.minSpan - 1, parts: t.parts });
    expect(await run([short])).toEqual({ long: 0, split: 0, added: 0, notSplit: [] });
    expect(short.parts).toBeUndefined();

    // No heard words (the text was changed by hand): reported, not split.
    const byHand = line();
    const r2 = await run([byHand], new Map());
    expect(r2.split).toBe(0);
    expect(r2.notSplit.map((n) => n.marker)).toEqual([0]);
    expect(byHand.parts).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a long line with no heard words keeps the parts that it has", async () => {
    // One part was changed with fix.ts: the text is no longer a reading, and the cuts are still those of the speech.
    const dir = tmp();
    const parts = [{ text: "하나예요." }, { tc: 611, text: "둘입니다. 셋이에요." }, { tc: 631, text: "넷이에요." }];
    const t = line({ translation: parts.map((x) => x.text).join(" "), parts });
    let asked = 0;
    const r = await splitLongLines({
      translations: [t], sources: new Map(), lines: parseScript(LONG, BOLD).lines, pcm: "none", workDir: dir, model: "none",
      aligner: async () => (asked++, new Map()),
      pairer: async () => (asked++, null),
    });
    expect(r).toEqual({ long: 1, split: 1, added: 2, notSplit: [] });
    expect(t.parts).toEqual(parts);
    expect(asked).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a text that is a reading of the line brings its heard words and its time span", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify([{ marker: 0, listens: [{ pass: "A", heard: false, source: "", ko: "", start: 600, end: 600 }] }]));
    fs.writeFileSync(path.join(dir, "relisten.json"), JSON.stringify({ 0: [{ ko: "하나예요.  둘이에요.", source: "Uno. Due.", start: 601, end: 641 }] }));
    expect(readingOf(dir, 0, " 하나예요. 둘이에요. ")).toEqual({ ko: "하나예요.  둘이에요.", source: "Uno. Due.", start: 601, end: 641 });
    // A text typed by hand is no reading; the reading of another line does not count.
    expect(readingOf(dir, 0, "하나예요. 둘입니다.")).toBeNull();
    expect(readingOf(dir, 1, "하나예요. 둘이에요.")).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a line that the model leaves in one piece stays whole", async () => {
    const dir = tmp();
    const t = line();
    const r = await splitLongLines({
      translations: [t], sources: new Map([[0, SRC]]), lines: parseScript(LONG, BOLD).lines, pcm: "none", workDir: dir, model: "none",
      aligner: async () => new Map(),
      pairer: async () => ({ S: [SRC], K: [KO], language: "ita" }),
    });
    expect(r.notSplit).toEqual([{ marker: 0, reason: "the text is one sentence" }]);
    expect(t.parts).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("where the aligner runs agree on no sentence start, the line stays whole", async () => {
    const dir = tmp();
    const t = line();
    const r = await splitLongLines({
      translations: [t], sources: new Map([[0, SRC]]), lines: parseScript(LONG, BOLD).lines, pcm: "none", workDir: dir, model: "none",
      aligner: async (_pcm, jobs) => new Map(jobs.map((j) => [j.id, { starts: [[601, 611, 621, 631], [601, 614, 625, 628]] }])),
      pairer: async () => ({ ...(await pairer()), language: null }),
    });
    expect(r.split).toBe(0);
    expect(r.notSplit[0].reason).toContain("agree on no sentence start");
    expect(t.parts).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("billable time", () => {
  // Four blocks of translation lines. The numbers in the comments are the marker indexes.
  const BILL = doc([
    p(["# 식당"]),
    p(["0100", "주", "@@(이)"], true), // 0  block A: own TC, and the next line has a TC
    p(["", "주", "@@(이)"], true), //     1  block A
    p(["0130", "큐", "맛있어요"]),
    p(["", "주", "@@(이)"], true), //     2  block B: no TC of its own (it shares 0130 with the line above)
    p(["0200", "큐", "그렇군요"]),
    p(["0210", "주", "@@(이)"], true), // 3  block C: own TC, but the line after it has no TC
    p(["", "피", "마무리해 주세요"]),
    p(["0300", "큐", "네"]),
    p(["0310", "주", "@@(이)"], true), // 4  block D: no pass heard it
    p(["0320", "큐", "끝"]),
  ]);
  const { lines } = parseScript(BILL, BOLD);
  const tr = (i: number, start: number, end: number, confidence: Translation["confidence"] = "high"): Translation => ({
    markerIndex: i, language: "이", charName: "주", timestamp: 0, scene: "식당", speech_start: start, speech_end: end, translation: "번역", confidence,
  });
  const all = [tr(0, 61, 70), tr(1, 72, 80), tr(2, 95, 102), tr(3, 131, 140), tr(4, 190, 190, "low")];

  test("a block with both TCs is billed by the script; a block with a TC missing is billed by the heard speech", () => {
    const blocks = billBlocks(lines, all);
    expect(blocks.map((b) => [b.markers, b.by, b.seconds])).toEqual([
      [[0, 1], "script", 30], // TC 0100 to TC 0130
      [[2], "speech", 7], //     95 s to 102 s: the TC above it also holds a Korean line
      [[3], "speech", 9], //     131 s to 140 s: the next TC comes only after a line with no TC
    ]);
    expect(blocks[1].why).toBe("the first line has no TC of its own");
    expect(blocks[2].why).toBe("the line after the block has no TC of its own");
  });

  test("a block that no pass heard is not billed", () => {
    expect(billBlocks(lines, all).some((b) => b.markers.includes(4))).toBe(false);
    expect(billBlocks(lines, [tr(0, 60, 60), tr(1, 60, 60)])).toEqual([]);
    // One heard line is enough for the block.
    expect(billBlocks(lines, [tr(0, 60, 60), tr(1, 72, 80)]).map((b) => [b.markers, b.by, b.seconds])).toEqual([[[1], "script", 30]]);
  });

  test("the total, its two parts, and the share of the ?? lines", () => {
    const b = billing(lines, all);
    expect([b.billableSec, b.blocksByScript, b.secByScript, b.blocksBySpeech, b.secBySpeech]).toEqual([46, 1, 30, 2, 16]);
    expect(b.speechSpansSec).toBe(9 + 8 + 7 + 9);
    expect(b.billableLowSec).toBe(0);
    // A ?? line in a block with other lines adds nothing by itself; a block of ?? lines alone does.
    expect(billing(lines, [tr(0, 61, 70, "low"), tr(1, 72, 80), tr(2, 95, 102)]).billableLowSec).toBe(0);
    expect(billing(lines, [tr(0, 61, 70), tr(1, 72, 80), tr(2, 95, 102, "low")]).billableLowSec).toBe(7);
  });

  test("seconds are counted one time where a speech span reaches into a block of the script", () => {
    // Marker 2 was heard from 85 s to 102 s; block A is 60 s to 90 s by the script.
    expect(billing(lines, [tr(0, 61, 70), tr(2, 85, 102)]).billableSec).toBe(42);
  });
});
