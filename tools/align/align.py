"""Forced alignment for the split of long lines (see src/split.ts).

Reads one JSON request from stdin and writes one JSON answer to stdout:

  request  {"pcm": path, "margins": [2, 8],
            "jobs": [{"id": "64", "start": 4491.2, "end": 4584.4, "lang": "ita",
                      "sentences": ["Lui mangiava...", "Allora, ..."]}]}
  answer   {"results": [{"id": "64", "starts": [[t, t, ...], [t, t, ...]]}]}

"pcm" is the soundtrack as 16 kHz mono signed 16-bit samples (audio.ts).
For each job the words of the sentences are aligned to the audio from
start - margin to end + margin, one time for each margin. "starts" holds, for
each margin, the time of the first word of each sentence in seconds from the
start of the media. A job that fails has "error" in place of "starts".

The model is MMS-300M forced aligner (CC-BY-NC 4.0: not for commercial use).
It runs on the CPU in float32, with fixed versions of the model and of the
packages, so the same request gives the same answer.
"""
import json
import sys
import unicodedata

import numpy as np
import torch
from ctc_forced_aligner import generate_emissions, get_alignments, get_spans, postprocess_results, preprocess_text
from transformers import AutoModelForCTC, AutoTokenizer

MODEL = "MahmoudAshraf/mms-300m-1130-forced-aligner"
REVISION = "49402e9577b1158620820667c218cd494cc44486"
RATE = 16000


def letters(text: str) -> int:
    """The count of letters and digits: the unit that places a sentence in the list of words."""
    return sum(ch.isalnum() for ch in unicodedata.normalize("NFKD", text))


def sentence_starts(words: list[dict], sentences: list[str], offset: float) -> list[float]:
    before = []
    n = 0
    for w in words:
        before.append(n)
        n += letters(w["text"])
    if n != sum(letters(s) for s in sentences):
        raise ValueError("the aligned words are not the words of the sentences")
    starts = []
    pos = 0
    for s in sentences:
        k = max(i for i, b in enumerate(before) if b <= pos)
        # A word with no letter or digit ("-") has no sound of its own.
        while k < len(words) - 1 and letters(words[k]["text"]) == 0:
            k += 1
        starts.append(round(words[k]["start"] + offset, 3))
        pos += letters(s)
    return starts


def main() -> None:
    req = json.load(sys.stdin)
    pcm = np.memmap(req["pcm"], dtype="<i2", mode="r")
    model = AutoModelForCTC.from_pretrained(MODEL, revision=REVISION, dtype=torch.float32).to("cpu").eval()
    tokenizer = AutoTokenizer.from_pretrained(MODEL, revision=REVISION, word_delimiter_token=None)
    results = []
    for job in req["jobs"]:
        try:
            text = " ".join(job["sentences"])
            tokens, starred = preprocess_text(text, romanize=True, language=job.get("lang") or None)
            starts = []
            for margin in req["margins"]:
                a = max(0, int((job["start"] - margin) * RATE))
                b = min(len(pcm), int((job["end"] + margin) * RATE))
                wave = torch.from_numpy(np.array(pcm[a:b]).astype(np.float32) / 32768.0)
                emissions, stride = generate_emissions(model, wave, batch_size=4)
                segments, scores, blank = get_alignments(emissions, tokens, tokenizer)
                words = postprocess_results(starred, get_spans(tokens, segments, blank), stride, scores)
                starts.append(sentence_starts(words, job["sentences"], a / RATE))
            results.append({"id": job["id"], "starts": starts})
        except Exception as e:  # one bad line must not stop the other lines
            results.append({"id": job["id"], "error": f"{type(e).__name__}: {e}"[:300]})
        print(f"aligned {len(results)}/{len(req['jobs'])}", file=sys.stderr, flush=True)
    json.dump({"results": results}, sys.stdout)


if __name__ == "__main__":
    main()
