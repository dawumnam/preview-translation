# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this does

Translator for Korean variety show production scripts. The input is a script (`.hwp` or `.hwpx`) and the video of the same day. The script has `@@(조)` / `@@(영)` / `@@(베)` markers where a person speaks a foreign language. The output is `<script name>_translated.hwpx`: the same document with the Korean translation written after each requested marker. A line with speech of 30 s or more is cut into parts of about 10 s, each on its own line with its own TC (see "TCs and long lines").

**Only the requested `@@` markers are translated.** The scriptwriter marks a requested line with a text style: bold, and in nearly all lines also underline and blue. A marker counts when the character style of its run (`charPrIDRef` → `header.xml`) matches the selection rule. The default rule is `bold`; `--select` gives another rule in plain words (see "Which lines are translated"). All other `@@` lines are left untouched; scripts carry many of them (0929: 139 requested, 186 not). The run prints the counts for each style before it listens.

## Run

```bash
bun src/run.ts "<script>.hwp" <video>.mp4                    # one episode, 1 to 2 minutes
bun src/run.ts a.hwp a.mp4 b.hwp b.mp4 c.hwp c.mp4            # several episodes at the same time
bun src/run.ts "<script>.hwp" --list                          # only show which lines are selected: no video, no model call, no cost
bun src/run.ts "<script>.hwp" <video>.mp4 --select "bold underline color"   # another rule for the requested lines
```

Run it from the project root (bun reads `GEMINI_API_KEY` from `.env` there). It needs `ffmpeg`, and for `.hwp` input the Homebrew OpenJDK (`brew install openjdk`; the first run builds `tools/hwp2hwpx`). The split of long lines needs `uv` (`brew install uv`); the first run builds the Python environment in `tools/align/.venv` and downloads a 1.2 GB model into the Hugging Face cache. Without `uv` the run still delivers, with the long lines whole and a note.

The command does all the steps. There is no orchestration to do, no agent to start and no file to copy:

- The translated file goes next to the script: `<script name>_translated.hwpx`. It is written only when `verify.ts` says OK.
- All other files go to `<script dir>/<id>_work/`, where `<id>` is the first four digits in the file name (`1104_work`). Keep this directory until the editors have reviewed the result.
- The last lines of the output give, for each episode: time for each step, confidence counts, each ` ??` line with the reason, the billable seconds, notes, and the verify result. Exit code 1 means that an episode failed or did not pass verify.
- `--select "<words>"` sets which text style marks the requested lines (default `bold`). `--list` prints the selection and stops.
- `--fresh` ignores saved listening passes. Without it, a second run with the same script and video uses the passes in the work directory again.
- `--keep-audio` keeps the decoded audio (`audio.pcm`, about 115 MB for each hour).
- `--no-split` leaves the long lines whole (no added line, no aligner).

Tell the user the confidence counts, the ` ??` lines, the billable figure, how many long lines were split (and which were not, with the reason) and the doubtful lines of the selection, if there are some. If the user asks for a check of the output, see "After the run".

## Which lines are translated

The style of a line is exact data in the file, so code reads it (`select.ts`); no model is used. The rule is a list of plain words, and a line is selected when its style has every property that the rule names:

| Word | Meaning |
|---|---|
| `bold`, `italic`, `underline`, `highlight` | the text has that property |
| `color` | the text has a colour of any family (not black, grey or white) |
| `red`, `orange`, `yellow`, `green`, `blue`, `purple`, `pink` | the text has a colour of that family |
| `#RRGGBB` | the text has exactly that colour |

Words such as "lines with" and "and" are ignored, so `--select "lines with bold underline color"` is the same as `--select "bold underline color"`. An unknown word stops the command with the list of known words. The rule is saved in `<work-dir>/episode.json`, and `fix.ts`, `relisten.ts`, `verify.ts` and `apply.ts` use it from there.

Before it listens, the run prints one row for each style that an `@@` line has, and the **doubtful lines**: lines with only a part of the usual style of the requested lines. Example (1028):

```
selection "bold": 157 of 366 @@ lines
  translate   151  bold underline blue
  translate     6  bold blue
  leave       209  plain
  doubtful lines: 6. They have only a part of the usual style "bold underline blue". Check them in the script:
    TC 1:40:34  14034 검남 @@(조)  → will be translated, but: no underline
```

A doubtful line can be a slip of the scriptwriter's hand in one of two directions: a requested line where a part of the style was forgotten, or a line that got a part of the style by accident. Code cannot know the intent, and a model cannot know it too. Tell the user about these lines; the user or the client decides. In the 12 scripts of August to November 2026, 41 of 1,591 bold `@@` lines (2.6%) are doubtful, and no line has underline or a colour with no bold. A plain `@@` line between two requested lines is not doubtful: the writer selects lines, and each episode has up to 13 such lines.

The default stays `bold` because it selects the same lines as all earlier deliveries. With `--select "bold underline color"` the 41 doubtful lines are not translated.

## How it works

```
script ──► timeline of lines with TCs ──► listening windows (tens of seconds each)
video  ──► audio decoded once (3 s) ─┐
script ──► episode brief (8 s) ──────┤
                                     ▼
        passes A, B and C: every window of all three to the model at the
        same time, each with the script lines for that stretch
                                     ▼
        for each line, compare the three readings
             all three agree ─► high
             two agree ───────► medium
             no two agree ────► low, marked " ??"
                                     ▼
        for each line with speech of 30 s or more: cut it into parts
        of about 10 s; a local aligner gives the TC of each part
                                     ▼
        translations.json ─► apply ─► verify ─► <name>_translated.hwpx
```

1. **Timeline (`script.ts`).** Every line of the script in order, with its TC. A marker's speech lies between the TC before it and the TC after it: within 3 s for 97.6% of 949 markers, and inside `[tcPrev − 8 s, tcNext + 15 s]` for 99.7%. The median distance between those two TCs is 24 s. So the script itself says where to listen.
2. **TC typos repair themselves.** The footage runs forward, so a TC outside the longest non-decreasing run of TCs is a typo (1028: `140623` for `13623`; 1024: `3224` for `32624`; also the date in the title line). Such a TC stays in the document, but it is not used as a bound: the line is placed between the good TCs around it. The run prints a note for each marker this applies to. No plan file has to be edited.
3. **Windows (`windows.ts`).** Markers that are close together share a window. The three passes cut the audio in three ways (windows of at most 100 s, 60 s and 80 s, with different margins), so a line at a window edge in one pass is in the middle of a window in the others. For 1104 this is 17 + 35 + 21 windows.
4. **Audio (`audio.ts`).** ffmpeg decodes the full soundtrack once to 16 kHz mono PCM (3 s for a 2-hour mp4). A window is then a byte range with a WAV header, sent inline. There is no chunk file, no upload and no ASCII file name rule.
5. **Brief (`brief.ts`).** One text call on the full script (`gemini-4-hydrogen` since 5 December 2026, 7 to 15 s in the benchmark runs; `gemini-3.8-flash` took about 8 s): who each speaker label is, and how the scriptwriter spells names and local words (`끌라비 (ტყლაპი)`). Each window gets these notes. Without them each window spells names in its own way; that was the most frequent fix in review. Scripts spell one word in several ways (1025: 끌라비 four times, 클라피 and 틀라비 once each). The model groups the spellings and the count in the script picks the one to use, so the output has one spelling for each name.
6. **Listen (`listen.ts`, `prompt.ts`).** The model gets the audio window and the script lines for the same stretch, each with its time in the clip. Requested markers are `▶N`; unrequested `@@` lines and the Korean lines are shown as they are. For each `▶N` the model returns the words it heard in the original language, the Korean translation, and the start and end time. It must not copy the coordinator's Korean line and must not fill a line from context alone (`heard: false`).
7. **Decide (`reconcile.ts`).** For each line, every pair of the three readings is compared: close text is "same" with no call; other pairs go to a text model (same / detail / different). The reading with the most support wins; among equals the one of middle length is taken. Two neighbours whose times are in the wrong order are both flagged. Markers that share a window form a group, and a group is decided as soon as its own windows have answered.
8. **Split long lines (`split.ts`, `tools/align`).** A line with speech of 30 s or more gets parts of about 10 s (none under 5 s), cut at sentence ends. Three steps:
   - *Pair.* A text model (`JUDGE_MODEL`) cuts the heard words and the Korean text into pieces that belong together, sentence by sentence. Code (`cutText()`) checks that the pieces of each text, joined, are that text letter for letter, and that no cut is inside a Korean word. It then takes the pieces from the original text, so the model cannot change a word. An answer that fails the check is asked again, up to three times.
   - *Align.* A forced aligner finds each heard word in the audio: the MMS-300M aligner, a local model on the CPU with fixed versions (`tools/align`, run through `uv`). It runs two times, on the speech with a margin of 2 s and of 8 s. The start of a piece is a possible cut only when the two runs agree within 0.5 s.
   - *Cut.* Code picks the cuts that give parts nearest to 10 s. A new TC must lie after the TC above the line and not after the next TC of the script.

   The pieces and the times are saved in `<work-dir>/split.json`, so a second run gives the same split with no call. A line that was cut by the first version (an entry with no pieces: the five Italy episodes) keeps its parts; `resplit.ts --fresh` cuts it again. The parts go into `translations.json` as `parts` (`{ text }` for the first, `{ tc, text }` for the others); joined with a space they are `translation`. A line with no cut that passes the check stays whole: the result is a longer line, not a doubtful TC.
9. **Write.** `translations.json` has the same shape as before, with `parts` on a split line. `replace.ts` writes the first part on the writer's line and one new paragraph for each other part.

Every model call goes through `llm.ts`:

- JSON with a schema. A truncated answer (`finishReason` not `STOP`) is not accepted.
- **Copies of slow calls.** When a call is slow, an identical copy starts, and later a third. The first answer wins. How long a call takes does not follow its size (a window with one short line took 52 s when the median was 20 s), so a copy is a new draw. In a busy hour this cut the wait for the last window from 81 s to 50 s. A copy starts only when three things are true: the call has had no answer for 20 s (40 s for the third); the call is slow for its model, which is 1.5 times the median time of the answered calls (2.5 times for the third), and the median counts only when half of the calls have answered; and a call slot is free with no new call in the queue. So copies use spare capacity, and the calls in flight stay at or below the limit. Before 5 December 2026 a copy started after 20 s and 40 s with no other condition. With a model that needs 30 s for a window, nearly every call got two copies, 128 slots became about 380 calls, and the service slowed down for all of them.
- Retries with backoff on 429 and 5xx. A blocked window (`promptFeedback.blockReason`) is not sent again as it is: it is moved by a few seconds, and then it goes to the fallback model.
- **A time limit of 150 s for each window**, all tries together. The time that a window waits for a call slot does not count. After that the window counts as failed in that pass, and the other two passes decide its lines.
- Two limits on calls in flight: 128 audio calls (`LLM_CONCURRENCY`) and 32 text calls. Copies of slow calls count in these limits. The text calls are apart so that a decision does not wait behind hundreds of windows.
- When the API refuses the project or the key as a whole (spending cap, bad key), all later calls fail at once, and the run stops with that message.

## Why it is built this way

Each choice below was measured on the eight Georgia episodes of October and November 2026 (949 markers, 20 hours of video). `bench/` holds the tool; `bench/README.md` explains the score.

| Question | Result |
|---|---|
| Is the result as good as before? | Yes, on the 233 benchmark lines. Gemini judge: this design 0.908, earlier deliveries 0.901. Graded blind and in pairs by Claude: 0.933 and 0.933 (better on 7 lines, worse on 7). The earlier deliveries had the answer keys visible and were made with probes and review; this design had the keys hidden. A difference of this size is inside the noise: one pass of the same settings gave 0.87 to 0.91 in eight runs. |
| Which model hears Georgian best? (blind, short clips, 80 lines) | `gemini-4-argon` 0.89–0.90 at any thinking level, 8 s for each call. `gemini-3.8-flash`: LOW 0.84 (6 s), MEDIUM 0.84 (12 s), HIGH 0.89 (34 s median, 127 s at the 90th percentile, 5,400 thinking tokens for a 10-second clip). `gemini-3.1-pro-preview` 0.80–0.81. |
| Which model for the guided pass? | `gemini-4-argon` 0.87–0.91; `gemini-3.8-flash` 0.85 (LOW 0.852, MEDIUM 0.845), and Flash had windows blocked (`blockReason: OTHER`) where Argon had none. |
| Does more thinking help? | Not for Argon: LOW / MEDIUM / HIGH = 0.901 / 0.87–0.91 / 0.908, and HIGH takes twice the time. The old pipeline needed HIGH because it used Flash. |
| Transcribe everything and map later, or fill the script lines directly? | Fill directly. A guided call returns only the requested lines, so it takes 15 s and not 3 minutes, and it needs no mapping step. |
| Are the lines placed on the right turn? | Checked against the script with no model: the speech of a line must lie between the TCs around it. In every episode the new method has as many lines inside `[tcPrev − 5 s, tcNext + 5 s]` as the earlier deliveries, or more (0902: 113 of 113 against 109). Where the two put a line on different audio and the TCs can decide, the new one was inside the bounds 5 times and the old one 0 times. |
| Does the model's own confidence mean anything? | No. It said "high" for 922 of 949 lines. |
| Does agreement between passes mean anything? | Yes. On a repeat run, a line on which the passes agreed came out the same in 97–98% of cases. A line on which they differed came out different in 20% of cases or more. |
| Should disputed lines get a second round of listens? | No. An earlier version gave each disputed line three focused listens (closer window, settled neighbours shown). On a repeat run that changed little (9.2% → 8.5% of lines different), because the audio is ambiguous there (overlapping speech, a quiet aside), and it added 35 to 50 s. Its benchmark score was the same (0.931 against 0.933). With one round, 4.2% of lines are flagged in place of 2.3%; `relisten.ts` gives the second look when someone asks for it. |
| Is a dedicated STT model better? | `gemini-3.5-transcribe` is fast (6 s for 2 minutes) and gives exact word times for the Korean speech, but it did not transcribe the quiet Georgian lines at all. Not used. |
| Left channel, right channel or both? | The two channels carry different microphones, but one channel alone was not better (0.86 / 0.86 against 0.90 for the mix). |
| Does audio filtering help the quiet lines? | No: `dynaudnorm` 0.88 and `speechnorm` 0.90 against 0.91 without a filter (blind test). |
| Short or long windows? | No measurable difference: 45 s / 60 s / 100 s windows score 0.886 / 0.897 / 0.908, and shorter windows cost more because they overlap more. |
| Should the model list all turns of the window before it fills the lines? | No. It placed every line of 0902 on the same audio as without the list, and the listening took twice as long. |
| Does video help to tell the locals apart? | Not at 2 frames per second and low resolution: the speaker assignment did not become more stable. Not used. |
| Which model for the brief? | `gemini-3.8-flash`: 8 to 9 s in two runs (16 s in one earlier run), and a glossary with the names in the local script. `gemini-4-argon` took 15 to 38 s. `gemini-3.5-flash` took 6 to 10 s, but it is deprecated and the API routes it to `gemini-3.6-flash`; the price is the same, and its glossary was a little shorter. The brief costs about 1 cent. |
| Where does the TC of a cut come from? (5 December 2026) | From a forced aligner, not from the listening model: the times of a listening model are text that it wrote, and they change from run to run. Three aligners were tried on the 87 lines of 20 s or more in five Italy episodes; each gave the same output in two runs. Any two of them differ by more than 1 s on 8 to 17% of the sentence starts, so one run of one aligner is not enough. |
| Which aligner? | MMS-300M (`MahmoudAshraf/mms-300m-1130-forced-aligner`; the publisher says 1,130 languages; the text is romanized, so any script works). It is the only one of the three that worked on Georgian: the Whisper-based aligner (`stable-ts`, `large-v3-turbo` and `large-v3`) put most words at the end of the clip in 19 of 20 Georgian lines, and Qwen3-ForcedAligner knows 11 languages (no Georgian, no Vietnamese) and was the weakest on Italian. The MMS licence is CC-BY-NC 4.0: not for commercial use. |
| How is one aligner checked? | It runs on two clips of the same speech (margins of 2 s and 8 s). Where the two runs agree within 0.5 s (90% of the sentence starts, in Italian and in Georgian), another aligner confirmed 97% of the times in Italian; where they do not agree, 69%. An independent listen (Hydrogen hears 7 s from the cut and must start with the words of the new part) confirmed 76 of 80 Georgian cuts that passed the check and 14 of 19 that did not. |
| How long is a part? | About 10 s, none under 5 s, for lines of 30 s or more. The writers' own TC steps in the five Italy scripts have a median of 19 s, and a quarter are 11 s or less; 10 s is one or two Korean sentences. 49 of 772 lines (6%) are 30 s or more. |
| Who finds the sentence ends? | The text model, not a rule on characters. No rule works for every language: Thai and Lao write no sentence marks, and Hindi, Urdu, Armenian, Amharic, Khmer and Burmese have marks of their own. The first version of 5 December 2026 cut at `.`, `?`, `!` and `…` and let the model pair the numbered sentences; it found one sentence in a Thai text of four. The built-in `Intl.Segmenter` knows the marks of the other scripts, but it does not cut Thai, Lao or Tibetan. With the model, a Thai sample of 8 sentences and a Hindi sample of 6 were cut right (text only; no audio in these languages was tested). |
| Can the script's language code be used for the aligner? | No. Script 1124 marks Italian lines with a bare `@`, which counts as 영. The pairing call returns the language of the heard words (ISO 639-3), and the aligner gets that. |
| Does the priority service tier make calls faster? | No. `serviceTier: "priority"` is accepted, but the median was not lower (29.5 s against 15.1 s on 12 windows in a busy hour). Not used. |
| Which model after Argon? (5 December 2026, three passes, 233 lines) | `gemini-4-hydrogen` in all four roles: 0.871 with LOW thinking, 0.884 with MEDIUM. The difference is inside the noise of one run, and the two runs agree line by line as much as two runs of the same code (6.2% of 949 lines different). Both are below the Argon reference (0.908). On the six episodes with a token count for both runs, LOW used 0.84 M thinking tokens and MEDIUM 2.72 M, so LOW costs about half (an estimate of 18 USD against 34 USD for the eight episodes at 1.50 / 7.50 USD for each million tokens; the prices are from third-party sites). `gemini-4-neon` has no benchmark run; on five Italy episodes it used about 0.05 USD for each line at MEDIUM (3 / 15 USD for each million tokens). |

Time: episode 1104 (96 lines, 2 h 33 min video) took 81 s and 88 s in two runs, both in hours when the model service was slow; it took 22 minutes on 10 November with the old pipeline run as wide as possible. The time is the brief (about 8 s), then the slowest listening window (25 to 77 s), then about 5 s to decide. The eight Georgia episodes together took 313 s; 1103 alone took 36 minutes before. Cost is about 1.6 USD for an episode at the November 2026 price of `gemini-4-argon` (the price doubles on 1 December 2026); the old pipeline spent more than that on Flash thinking tokens alone.

## Confidence

| Level | Meaning | In the document |
|---|---|---|
| high | All three passes heard the same thing | text |
| medium | Two passes agree | text |
| low | No two passes agree, or only one heard the line, or the line and its neighbour are in the wrong order in time | text + ` ??` |
| low, not heard | No pass heard the line | `(들리지 않음) ??` |

On the eight Georgia episodes: 86% high, 9.5% medium, 4.2% low (40 of 949 lines; 1 to 13 for an episode). Scenes with several locals who speak in quick turns give the most medium and low lines.

## After the run

- **To look at a line again:** `bun src/relisten.ts <work-dir> <marker> [<marker> ...] [--times 3]`. It listens to those lines again, with the neighbours' translations shown to the model as fixed points, and prints each reading next to the current text. It changes no translation. It keeps the readings (Korean text, heard words, time span) in `<work-dir>/relisten.json` for `fix.ts`.
- **To change a line:** `bun src/fix.ts <work-dir> <marker> "<new Korean text>"`. It updates `translations.json`, applies, verifies and writes the delivered file again. The line becomes `high` (no ` ??`) unless you add `--confidence low`.
  - **Give the text of a reading exactly as it was printed.** When the new text is one of the readings of the line (a pass in `evidence.json`, or a reading of `relisten.ts`), the line also takes the heard words and the time span of that reading. A line that no pass heard then gets its billable span (`speech_duration.json` is updated), and a line with speech of 30 s or more is split again in the same command.
  - For a text that you type by hand, add `--source "<heard words in the original language>"` when the line is long. With no heard words a long line stays one line, and `fix.ts` says so. This happened to 1124 TC 14131 on 5 December 2026: no pass heard the line, its text was set by hand, and it stayed whole until the heard words were given.
- **To change one part of a split line:** `bun src/fix.ts <work-dir> <marker>.<part> "<new Korean text>"` (`64.1` is the writer's line of marker 64, `64.2` the first added line). The cuts and their TCs stay, also when `resplit.ts` runs later.
- **To split the long lines of an episode again, with no listening:** `bun src/resplit.ts <work-dir>` (`--fresh` ignores `split.json`). It decodes the audio, runs the split, applies, verifies and writes the delivered file. The heard words of a line come from `evidence.json`, or from the line itself when `fix.ts` saved them (`source` in `translations.json`).
- `<work-dir>/evidence.json` has, for each marker, every listen (pass, time span, source words, Korean) and the decision with its reason. Read it before you call a line wrong.
- When the user asks for a check of the output: run `relisten.ts` on the ` ??` lines. If two of the three new readings agree with each other, or with one of the readings in `evidence.json`, set that text with `fix.ts`. If they still differ, leave the ` ??`: the line is unclear in the audio, and the editor must decide. Then read the medium lines in `evidence.json` against the script lines around them. Fix only a line whose meaning is clearly off; do not polish wording.

## TCs and long lines

**The writer's lines stay as typed.** Each translation goes on its marker's own line, under the TC the scriptwriter typed. No TC of the script is changed.

**A long line gets added lines.** When the speech of a line is 30 s or more, `split.ts` cuts the translation into parts. The first part stays on the writer's line. Each other part is a new line below it, `TC<tab>speaker<tab>marker text`, in the style of the writer's line. Example (1124, TC 11453, 93 s of speech, 10 lines):

```
11453	주	@이 그분은... 그러니까, 그분이 드시던 음식은 먼저 또르텔리니 임브로도였어요.
11458	주	@이 그리고 주방에서 보신 말딸리아띠요, 그 말딸리아띠. 그리고 말년에는 흑미를 드셨어요.
11507	주	@이 우리 이탈리아에는 베네레라고 부르는 흑미, …
```

- **A writer's line with no TC stays with no TC** (the user's decision of 5 December 2026). 20 of the 49 long lines in the five Italy scripts have no TC of their own. The time of the first word of a line is the least reliable one: the two aligner runs agree on it for only 5 of those 20 lines, because other speech comes before it in the clip.
- **History.** Up to 1 November 2026 long translations were split with TCs that the listening model wrote. The editors reported that those TCs drifted from the video, so we agreed to keep the TCs fixed. Since 5 December 2026 the TC of an added line comes from the aligner and is used only where the check passes (see "How it works", step 8).
- **The writer's note `(짧게 끊어주세요)`** on a line is not a trigger (the user's decision): the length of the speech decides. Of the 11 lines with the note in the Italy scripts, 10 are 32.8 s or longer.
- `replace.ts` replaces only the text after the marker, and adds the paragraphs of the parts. Old `translations.json` files with `segments` (TCs of the listening model) are joined into one line.
- A split line counts as several requested lines when the translated file is read again (`--list` on the output shows more lines than the script has).

## Verify

`verify.ts` is the check before delivery, and `run.ts` and `fix.ts` run it each time. It reads the output back and confirms: the zip is readable (adm-zip and `unzip -t`), every XML part is well-formed, every requested marker has its translation in order with the right speaker and language, the start of each writer's line (TC, speaker) is unchanged, low-confidence lines carry ` ??`, no text is double-escaped or slash-joined, and the `@@` lines that are not requested and all other script text are byte-identical to the source. For a split line it also confirms: the parts joined are the translation; each added line has the TC of its part, the speaker and the marker; the TCs go up, lie after the TC above the line and not after the next TC of the script; no TC of the output is out of sequence that was in sequence in the script; and the output has exactly one more paragraph and one more requested line for each added part.

`verify.ts` checks the document, not the content. A run in which the model answered nothing would still pass it, so `run.ts` stops with an error, and writes no file, when more than a quarter of the listening windows got no answer.

## Billing

**Translation lines that follow each other in the script are one block, and a block is billed in one of two ways** (`billing.ts`, the user's rule of 5 December 2026):

| Way | When | What is billed |
|---|---|---|
| By the script | The first line of the block has a TC of its own, and the line directly after the block has a TC of its own | From the TC of the first line to the TC of the line after the block |
| By the heard speech | One of the two TCs is not there | The time spans of the block's lines (`speech_start` / `speech_end` in `translations.json`: the span of the turn that the chosen reading reported) |

- **Why the script first.** The TCs need no model and no audio, the same script always gives the same figure, and the client can check it in the script.
- **Why not always.** With a TC missing, the script time counts Korean speech around the block. Example (1124): the line `큐 @이` has no TC and stands between `15413 큐 …` and a line of 피 with no TC; the next TC is 15435. The script gives 22 s for 7 s of Italian (15423 to 15429). Such a block is billed by the heard speech: it is the best estimate that there is.
- A block in which no pass heard a line is not billed. Seconds are counted one time where blocks overlap.
- The run prints the total, the two parts, and how many of the seconds come from ` ??` lines alone, so that share can be held back until an editor confirms those lines. The figure and each block (lines, way, seconds, reason) are in `<work-dir>/speech_duration.json`.
- `bun src/billing.ts <work-dir> [<work-dir> ...]` computes the figure again for episodes that are already translated. `fix.ts` updates it.

On the five Italy episodes: 189 of 234 blocks are billed by the script and 45 by the heard speech (18 with no TC on the first line, 27 with no TC on the line after the block). The total is 7,205.8 s (120:06).

**Up to 5 December 2026 all lines were billed by the heard speech** (the union of the spans of all lines): 6,545.0 s for the same five episodes, so the rule of blocks gives 10% more, because the script time of a block runs to the next TC and holds the pauses after the speech. `speech_spans_of_all_lines_sec` in `speech_duration.json` keeps the old figure for comparison. Against the earlier deliveries the old figure was 96% in total over the eight Georgia episodes (7,435 s against 7,732 s).

**The speech spans are model output** in tenths of a second, not an acoustic measurement. Two full runs of the eight benchmark episodes differed by 0.4% in total and by up to 3.3% for one episode. A forced aligner does not make them better: on 1123 an independent listen confirmed the start of 69 of 81 lines with the model's times and of 65 with the aligner's times (end: 67 and 58), and the aligner's result changes with the width of the clip (600.8 s with a margin of 2 s, 703.8 s with 8 s). The aligner is reliable for a cut inside a line, where words lie on each side, and not for the edges of a line.

## Key files

| File | Role |
|------|------|
| `src/run.ts` | CLI: script + video → translated HWPX, one or more episodes; `--list` shows the selection only |
| `src/pipeline.ts` | `runEpisode()`: the steps for one episode, and the model names |
| `src/select.ts` | Which `@@` lines are requested: the rule in plain words, the styles of the document, the doubtful lines |
| `src/script.ts` | `parseScript()`: the script as a timeline; TC typo repair |
| `src/windows.ts` | `planWindows()`: listening windows from the timeline |
| `src/audio.ts` | Decode once, slice windows as WAV in memory |
| `src/brief.ts` | Episode brief: speakers and one spelling for each name |
| `src/prompt.ts` | The script-guided listening prompt and its response schema |
| `src/listen.ts` | `listenOne()` / `listenPass()`: a window, a pass; what to do with a blocked window; the time limit for a window |
| `src/reconcile.ts` | `decide()`: agreement between passes → reading and confidence |
| `src/billing.ts` | `billing()`: the billable time, block by block, by the script TCs or by the heard speech; CLI to compute it again |
| `src/split.ts` | `splitLongLines()`: pairs the sentences, runs the aligner, picks the cuts of a long line; the limits in `SPLIT` |
| `tools/align/align.sh`, `align.py` | The forced aligner (MMS-300M, Python through `uv`): JSON request on stdin, sentence start times on stdout |
| `src/resplit.ts` | CLI: split the long lines of an episode that is already translated, deliver again; `splitWorkDir()` and `readingOf()` for `fix.ts` |
| `src/llm.ts` | `callJson()`: Gemini over REST with schema, time limit, copies of slow calls, retries, two limits, token count |
| `src/relisten.ts` | CLI: listen again to chosen lines (changes no translation; keeps the readings in `relisten.json`) |
| `src/fix.ts` | CLI: change one line or one part of a split line; takes span and heard words of a reading, splits a long line again; apply, verify, deliver again |
| `src/parser.ts` | `parseMarkers()`: the authority on markers (index, speaker, TC), used by apply and verify |
| `src/replace.ts` | `replaceMarkers()`: inserts translations into the XML and adds the lines of a split line; the `Translation` type |
| `src/hwpx.ts` | `extractHwpx()` / `repackHwpx()` (repack clears the data-descriptor flag that hwp2hwpx sets) |
| `src/apply.ts` | CLI: apply a `translations.json` to a HWPX |
| `src/verify.ts` | CLI: check a translated HWPX against its source and `translations.json` |
| `src/markers.ts` | CLI: dump markers and scenes as JSON |
| `src/pipeline.test.ts` | `bun test`: timeline, windows, brief, audio slices, decisions, call wrapper, split of long lines, billable time |
| `bench/bench.ts` | Benchmark on earlier episodes (see `bench/README.md`) |
| `tools/hwp2hwpx/convert.sh` | `.hwp` → `.hwpx` (run.ts calls it) |

## When something goes wrong

- **`... listening windows got no answer (the Gemini project has reached its spending cap ...)`:** the monthly cap of the Google project is used up. The user must raise it at https://ai.studio/spend, or wait for the next month. This happened on 10 November 2026 after a day of benchmark runs (about 120 to 130 USD). A normal episode costs about 1.6 USD; a full benchmark run costs about 13 USD.
- **`GEMINI_API_KEY is not set`, or `the Gemini API refused the key`:** the key in `.env` is missing or no longer valid (this happened on 5 and 9 November). Ask the user for a new key. Nothing else can be done.
- **`NOTE: window b012: blocked (OTHER) on …` or `no answer in 150 s`:** that window failed in that pass. The other two passes cut the audio in a different way, so the lines are still decided, at most as medium. If many lines of one scene are ` ??`, run the command again: a pass with a failed window is listened to again.
- **`no answer in 150 s` for many windows:** the model service is slow or does not answer. Since 5 December 2026 the wait for a call slot does not count in this limit and copies do not go above the call limit, so several episodes in one command do not cause it (checked with four benchmark episodes in one command, 560 windows: none failed; before the change the same command failed two times). A second run listens again to each pass that has a failed window, as a whole. For lines that stay ` ??`, use `relisten.ts` and `fix.ts`; they make few calls. `fix.ts` takes the time span and the heard words of a reading when the new text is that reading; a text typed by hand gets no span, so a line that no pass heard is then not billed and not split.
- **`NOTE: the long lines were not split: …`:** the aligner did not run (`uv` is not installed, the model download failed, or the Python environment did not build). The delivered file is complete, with the long lines whole. Fix the cause and run `bun src/resplit.ts <work-dir>`; it needs no listening.
- **`long lines: … not split: #N (…)`:** that line stays one line. The reasons: the aligner runs agree on no sentence start (noise, speech of two people at the same time, or a language that the aligner does not know well); the text is one sentence; the text was typed by hand with no heard words (see "After the run"); the model gave no cut of the two texts that passes the check. This is not an error.
- **The split takes long:** the aligner needs about 20 s to start and then 2 to 3 s for each long line and each of its two runs, on the CPU. In a full run of 1123 the step took 39 s for 5 long lines; `resplit.ts` on 1124 (15 lines aligned) took 1 min 50 s with the decoding of the audio. Only one aligner process runs at a time, so several episodes in one command wait for each other in this step.
- **Many 503 "high demand" answers:** the run goes on with backoff, copies and the fallback model, but it is slower. A later run is faster.
- **`no @@ line has the style "bold"`:** the scriptwriter marked the requested lines in another way. The message lists the styles that the `@@` lines have. Run with `--list`, ask the user which style marks the requested lines, and give it with `--select`.
- **`verify: FAILED`:** the delivered file is not written. The problems are printed. A count mismatch means `parseMarkers()` and `replaceMarkers()` disagree on a marker in this script; fix the parser, do not edit the output.
- **A marker TC past the end of the media:** printed as a note. After the typo repair this means that the script and the video do not belong together, or the video is cut short.
- **Other models:** `LISTEN_MODEL`, `FALLBACK_MODEL`, `JUDGE_MODEL`, `BRIEF_MODEL` override the defaults (`gemini-4-hydrogen` for all four since 5 December 2026). `LISTEN_THINKING` sets the thinking level of the listening passes (default `LOW`). The other benchmark figures in this file are for the earlier defaults (`gemini-4-argon` for listening at MEDIUM, `gemini-3.8-flash` for the other three). Because the fallback is the same model as listening, a blocked window gets no second model unless `FALLBACK_MODEL` names one. Run the benchmark before you change a default. `gemini-4-argon` ignores `temperature`.

## Conventions

- Language codes: 영=English, 독=German, 오=Austrian German, 베=Vietnamese, 조=Georgian, 이=Italian (`LANG_NAME` in `parser.ts`; other codes can appear). A code that is not in `LANG_NAME` goes to the model as the bare code, so add the language name before a run with a new code.
- A marker is `@@` or one `@`, with the language code after it: `@@(이)`, or after one `@` also the bare code, `@이`. Script 1124 of the Italy shoot uses `@이` and `@` in all lines. A marker with no code counts as 영. One `@` between ASCII letters or digits (an e-mail address) is not a marker. `findMarker()` in `parser.ts` is the one definition; the parser, the timeline, the selection, `replace.ts` and `verify.ts` use it. The run output says "@@ lines" for both forms.
- Recurring cast: 큐=host, 피=PD, 코=coordinator, 카/카감=camera director. Other labels (검여, 모남, 수남 …) name locals by their look and change with each episode; the brief works them out.
- A scene header is a line that starts with `#`, with or without a space. Some scripts open with a table of contents that repeats the headers; it holds no `@@` lines and is harmless.
- Translation text is plain text. `replace.ts` escapes on insert, so the pipeline decodes any XML entities the model wrote and removes ` / ` joins.

## History

Up to commit `60afbc1` the pipeline was: scene chunks of up to 5 minutes with 60 s buffers → ffmpeg + upload for each chunk → full transcription of each chunk, three passes with `gemini-3.8-flash` at HIGH thinking → merge of passes → one Claude `mapper` subagent for each chunk → merge → apply → verify, with Claude Code as the orchestrator and probes by hand for lines that stayed unclear. It was replaced because:

- One model call took 2.5 to 6 minutes (thinking tokens), and one blocked or hung call held up the step. 1103 took 36 minutes, of which the STT step was 32. The three episodes of 9 November took a working day.
- The mapping step needed an orchestrating session, was capped at 20 subagents, and took 10 to 20 minutes of wall time.
- It transcribed everything in the chunks, Korean crew talk included, and then threw most of it away.
- Typo TCs, blocked chunks and truncated passes each needed a repair by hand.
