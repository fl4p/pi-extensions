# Middle-error replay of 4f9e789

17 December 2026 · Local transcript replay

**The spill mechanism saves tokens. The new excerpts spend some of those savings to recover diagnostics.** Across 6,290 oversized outputs, excerpts cost 572,656 tokens over parent eab6ee8 (+6.9% of the parent's summary tokens). In 120 failed results with recognizable diagnostics hidden in the middle, 57 recovered at least one full diagnostic and 33 recovered the first. The most consistent gap was lowercase compiler output.

## Token accounting

| Harness | Outputs >16 KiB | Recorded tokens | Parent | 4f9e789 | Saved vs recorded | Added vs parent | Excerpts |
|---|---:|---:|---:|---:|---:|---:|---:|
| Pi | 3,323 | 33,391,347 | 4,505,406 | 4,893,880 | 85.34% | 388,474 | 1,242 |
| Claude Code | 997 | 6,546,734 | 1,343,927 | 1,401,251 | 78.60% | 57,324 | 266 |
| Codex | 1,032 | 8,286,822 | 1,243,971 | 1,277,405 | 84.59% | 33,434 | 148 |
| OpenCode | 938 | 10,505,188 | 1,204,933 | 1,298,357 | 87.64% | 93,424 | 301 |
| **Total** | **6,290** | **58,730,091** | **8,298,237** | **8,870,893** | **84.90%** | **572,656** | **1,957** |

The parent saved 85.87%. The new version saved 49,859,198 tokens versus passing these outputs through. The percentages apply only to oversized results. A single presentation of each text was counted. Session billing, caching, repeated context, follow-up reads and changes in agent behavior are outside this replay.

## Did the diagnostic survive?

I screened failed results for short diagnostic lines absent from the head and tail, independently of the extractor's anchor list. A hit required the complete line at the correct line number after trimming whitespace and ANSI colors. An excerpt containing only a traceback header or a build target earned no credit for the missing diagnostic.

| Harness | Failure flag | Hidden diagnostic | Any excerpt on those | Any diagnostic recovered | First recovered |
|---|---:|---:|---:|---:|---:|
| Pi | 99 | 22 | 20 | 15 | 11 |
| Claude Code | 0 | — | — | — | — |
| Codex | 45 | 3 | 2 | 1 | 1 |
| OpenCode | 188 | 95 | 71 | 41 | 21 |
| **Total** | **332** | **120** | **93** | **57** | **33** |

The screen covered three recognizable formats. Counts overlap when a build reports both a compiler failure and an exception.

| Format | Results | Any full line | First full line |
|---|---:|---:|---:|
| Exception ending in Error or Exception with a message, including pytest E lines | 75 | 53 | 47 |
| TypeScript location followed by error TS and a number | 4 | 4 | 4 |
| File and line, optional column, then lowercase error or fatal error | 61 | 0 | 0 |

Examples included a recovered missing h5py module and a TypeScript missing property. A firmware build showed the FAILED target and the compiler invocation while omitting the invalid conversion. Another missed a pytest NameError. OpenCode contributes 95 of the 120 cases, including repeated build problems. Claude had no oversized results flagged as failures in this selection. Its recall is unknown. The screen omits long lines over 500 characters, other formats and failures masked by shell pipelines. It measures diagnostic visibility, not whether an agent could solve the task.

## Noise and a follow-up experiment

Of 1,957 excerpts, 157 came from flagged failures. The other 1,800 cost 517,300 tokens (90.3% of the increase). Successful commands can return real failure logs, so this is an upper bound on the savings from suppressing that group, not a false-positive count.

I spot-checked 15 randomly sampled excerpts per harness (Python random seed 789 per harness). I counted a named failing test, failed build target or concrete runtime diagnostic as useful failure evidence. I found none in the Pi, Claude or Codex samples and seven in OpenCode. Common distractions were raised exceptions in source, tests expecting exceptions, release notes, and passing tests with FAIL in the name. The small balanced sample is illustrative. Code matches can still be relevant to a search task.

I also replayed a temporary variant on flagged failures only, adding the anchor `^\S+:(?:\d+:){1,2} (?:fatal )?error:` on trimmed lines. The excerpt budget stayed at 1,536 bytes.

| Excerpt policy | Added tokens vs parent | Any diagnostic | First diagnostic | Compiler | Exception |
|---|---:|---:|---:|---:|---:|
| 4f9e789 | 572,656 | 57/120 | 33/120 | 0/61 | 53/75 |
| Same anchors on flagged failures only | 55,356 | 57/120 | 33/120 | 0/61 | 53/75 |
| Extra location anchor on flagged failures only | 74,117 | 100/120 | 78/120 | 61/61 | 39/75 |

The failed-only restriction preserves this score by construction. Its cost to successful log searches remains unknown. Earlier compiler errors competed for space with later exceptions. I would test reserving space for one message per diagnostic family and suppressing source-only matches before changing defaults. No runtime changes were made.

## Replay details

- Read local Pi agent sessions, Claude projects, Codex sessions, and OpenCode main and dev SQLite parts up to the commit timestamp (16:04:44 UTC). Used Pi spill tools and equivalents including Bash, Grep, WebFetch, exec_command and write_stdin. Matched Claude and Codex calls by ID within each transcript. Used recorded result text, including existing truncation and command wrappers. No commands were re-executed.
- Deduplicated by call ID and text hash per harness. Kept distinct calls with identical text. Skipped 12 Pi results containing the prior spill notice and six malformed Claude records. Only recorded, matched text can be assessed. Previews and already shortened results can hide failures.
- Used Pi isError, Claude is_error, Codex nonzero process exit in the first 300 characters, and OpenCode error state or nonzero exit metadata. These signals differ across harnesses.
- Ran both revisions' spillTextIfLarge with file writes stubbed, fixed random suffix, original call IDs, /tmp/pi-output-spill, default 2 KiB head and tail, and full notices. Counted with tiktoken o200k_base throughout for comparability. Native tokenizers and paths can differ. The diagnostic check used the same omitted line boundaries as the extractor and compared against the actual numbered excerpt text.

## Follow-up implementation and verification

The revised extractor prioritizes distinct compiler and exception messages, skips candidates already visible at the edges, then spends remaining space on context. Successful results can contribute one diagnostic. The spill threshold and 1,536-byte excerpt budget are unchanged.

The same 6,290 results were replayed against 395bdcf (the revision just before this fix) and the updated extension. The table counts extra tokens versus disabling excerpts, and full first diagnostic lines recovered in the same 120 screened failures.

| Harness | Previous extra tokens | Revised extra tokens | Previous first line | Revised first line |
|---|---:|---:|---:|---:|
| Pi | 385,970 | 9,117 | 11/22 | 22/22 |
| Claude Code | 57,182 | 359 | — | — |
| Codex | 33,434 | 2,619 | 1/3 | 3/3 |
| OpenCode | 93,108 | 41,370 | 21/95 | 95/95 |
| Total | 569,694 | 53,465 | 33/120 | 120/120 |

Any complete diagnostic improved from 57 to 120 cases. Excerpts on successful or unflagged results fell from 1,800 to 156. The diagnostic formats and selection logic were tuned on these examples. This is an in-sample regression result with no independent estimate of generalization or net session savings.

### Verification notes

- The extractor selects text. Absence of excerpts makes no claim that a command succeeded. Missing status keeps the broader selection policy. The complete file remains available, and a failed write preserves the original output.
- There is no persisted verdict or cache. The test invokes the registered tool handler with both error states and checks the actual summary. Repetition and very long lines can exhaust space, so tests check mixed errors after hundreds of earlier lines, UTF-8 limits and exact numbered text. The new compiler and source-noise cases failed on the previous logic.
- The paired replay used the actual summary functions with writes stubbed. Across 6,290 calls, 395bdcf took 4.13 seconds and the revised code took 4.18 seconds in a single run under concurrent load. These noisy timings exclude tokenization and disk I/O. The revised extension Git blob was 93277631ef8a66f792d0550f72b9531002957a99.
- Review reproduced two edge cases. A long diagnostic could be dropped despite enough room for a useful prefix, and Windows drive letters prevented matching pytest node IDs. Both new regression tests failed before the corrections and passed afterward.
