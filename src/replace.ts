import { MARKER_SRC } from "./parser";

export interface TranslationSegment {
  timestamp: number; // seconds from the start of the media
  text: string;
}

/** One part of a line that split.ts cut. The first part has no TC: it stays on the writer's line. */
export interface TranslationPart {
  /** Whole seconds from the start of the media: the TC of the added line. */
  tc?: number;
  text: string;
}

export interface Translation {
  markerIndex: number;
  language: string;
  charName: string;
  timestamp: number;
  scene: string;
  speech_start?: number; // seconds: the audio this translation was written from
  speech_end?: number; //   (the billing basis)
  translation?: string; // the Korean text for the marker line
  segments?: TranslationSegment[]; // old split format; joined into one line
  /** Set by fix.ts: the words in the original language that a text set by hand was written from. split.ts aligns them. */
  source?: string;
  /** Set by split.ts on a long line. The texts joined with a space are `translation`. */
  parts?: TranslationPart[];
  confidence: "high" | "medium" | "low";
}

function stripLineSegArrays(xml: string): string {
  return xml.replace(/<hp:linesegarray>[\s\S]*?<\/hp:linesegarray>/g, "");
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// The full text of a line. The script's TC stays as the writer typed it, and
// the text goes on the writer's line. Only a line that split.ts cut (speech of
// 30 s or more) gets more lines: see partsOf(). Entries from older runs that
// carry `segments` are joined into one line: those TCs came from the listening
// model and drifted from the video.
export function translationText(t: Translation): string {
  if (t.segments && t.segments.length > 0) {
    return [...t.segments]
      .sort((a, b) => a.timestamp - b.timestamp)
      .map((s) => s.text.trim())
      .filter(Boolean)
      .join(" ");
  }
  return t.translation ?? "";
}

/** The parts of a line when split.ts cut it and the parts still give the full text. If not, null. */
export function partsOf(t: Translation): TranslationPart[] | null {
  const p = t.parts;
  if (!p || p.length < 2) return null;
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  if (flat(p.map((x) => x.text).join(" ")) !== flat(translationText(t))) return null;
  if (p.slice(1).some((x) => !Number.isInteger(x.tc))) return null;
  return p;
}

/** The TC as the scripts write it: MMSS, and HMMSS from one hour (11453 = 1:14:53). */
export function tcText(seconds: number): string {
  const s = Math.floor(seconds);
  const mmss = `${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}${String(s % 60).padStart(2, "0")}`;
  return s >= 3600 ? `${Math.floor(s / 3600)}${mmss}` : mmss;
}

// Marks the place of a split line in the XML between the two passes. The
// characters are from the private-use area, so they are not in a script.
const MARK_OPEN = "\uE000";
const MARK_CLOSE = "\uE001";

export function replaceMarkers(
  xml: string,
  translations: Translation[],
  selectedIds: Set<string>,
): string {
  const translationMap = new Map<number, Translation>();
  for (const t of translations) {
    translationMap.set(t.markerIndex, t);
  }

  // Match each <hp:run> in a requested style that contains a marker (@@ or @, with optional language code) in document order
  const idPattern = [...selectedIds].join("|");
  const regex = new RegExp(
    `(<hp:run\\s+charPrIDRef="(${idPattern})"><hp:t>(?:[^<]|<hp:tab[^/]*\\/>)*)` +
    `(${MARKER_SRC})(?:[^<]|<hp:tab[^/]*\\/>)*(</hp:t>)`,
    "g",
  );

  let markerIndex = 0;
  const split: { place: string; charPrId: string; marker: string; tab: string; t: Translation; parts: TranslationPart[] }[] = [];
  let newXml = xml.replace(
    regex,
    (_match, prefix: string, charPrId: string, markerPrefix: string, suffix: string) => {
      const t = translationMap.get(markerIndex);
      const index = markerIndex;
      markerIndex++;

      if (!t) {
        // No translation: keep marker prefix, strip any hint/range text
        return `${prefix}${markerPrefix}${suffix}`;
      }

      const confidenceSuffix = t.confidence === "low" ? " ??" : "";
      const parts = partsOf(t);
      if (!parts) return `${prefix}${markerPrefix} ${escapeXml(translationText(t))}${confidenceSuffix}${suffix}`;

      // A split line: the first part goes here, and the place is marked for the lines to add.
      const place = `${MARK_OPEN}${index}${MARK_CLOSE}`;
      const tab = /<hp:tab[^/]*\/>/.exec(prefix)?.[0] ?? '<hp:tab width="4000" leader="0" type="1"/>';
      split.push({ place, charPrId, marker: markerPrefix, tab, t, parts });
      return `${prefix}${markerPrefix} ${escapeXml(parts[0].text.trim())}${confidenceSuffix}${place}${suffix}`;
    },
  );

  // Each other part becomes a new paragraph below the writer's line: a copy of
  // the paragraph's opening tag with one run, "TC<tab>speaker<tab>marker text",
  // in the style and with the tab of the writer's line.
  for (const s of split) {
    const at = newXml.indexOf(s.place);
    const paraStart = newXml.lastIndexOf("<hp:p ", at);
    const paraOpen = newXml.slice(paraStart, newXml.indexOf(">", paraStart) + 1);
    const paraEnd = newXml.indexOf("</hp:p>", at) + "</hp:p>".length;
    const confidenceSuffix = s.t.confidence === "low" ? " ??" : "";
    const added = s.parts
      .slice(1)
      .map(
        (p) =>
          // The speaker name is the text of the script as the parser read it, entities included, so it goes in as it is.
          `${paraOpen}<hp:run charPrIDRef="${s.charPrId}"><hp:t>${tcText(p.tc!)}${s.tab}${s.t.charName}${s.tab}` +
          `${s.marker} ${escapeXml(p.text.trim())}${confidenceSuffix}</hp:t></hp:run></hp:p>`,
      )
      .join("");
    newXml = newXml.slice(0, paraEnd).replace(s.place, "") + added + newXml.slice(paraEnd);
  }

  // Strip cached line layout metrics so the viewer recalculates for new text lengths
  return stripLineSegArrays(newXml);
}
