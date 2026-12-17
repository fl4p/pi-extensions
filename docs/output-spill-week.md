# Output-spill follow-up audit

## Baseline on December 17, 2026

Between midnight and 17:50 Madrid time, 12 unique Pi spill notices could be paired with all 12 original files. Five different files were revisited through two reads, two shell searches and one other shell call.

| Quantity | o200k_base tokens |
|---|---:|
| Original output | 117,993 |
| Delivered summaries | 17,647 |
| Gross reduction | 100,346 |
| Direct follow-up arguments and results | 22,858 |
| Estimated net reduction | 77,488 |

Two additional error searches in the same session within ten minutes returned 1,054 tokens. They did not reference a spill path and are excluded from the estimate. No live summary contained a middle excerpt. This sample establishes the cost of recorded recovery calls and cannot identify how many calls the extractor prevented. All 12 summaries matched replay with the frozen implementation. Matching output alone cannot establish which extension revision was running.

## Fresh week

Use the half-open interval from 17:50 on December 17 through 17:50 on December 24, 2026 in Madrid. Paseo schedule `1a80b182` runs once at 18:00 Madrid time on December 24. Save the aggregate result locally in `docs/output-spill-2026-12-24.md`. The Mac and its user session need to be available.

```bash
/bin/bash -c 'cd /Users/fab/dev/vibe/pi-extensions && ../venv/bin/python -B scripts/spill_audit.py 2026-12-17T17:50+01:00 2026-12-24T17:50+01:00'
```

Add `--inspect` only for local manual review. Inspect a sample of emitted diagnostic blocks and classify concrete errors, incidental source or prose, and ambiguous examples. Keep text, commands and identifiers out of reports. Use the same three diagnostic formats as the [December replay](output-spill-replay-4f9e789.md) to compare first and any complete line on flagged failures. Other formats can still appear in excerpts. Empty or sparse groups give insufficient evidence. Count each call ID and output digest once. Forks can repeat history.

- The live Pi figures compare original tokens and delivered text, charging compact JSON arguments and result tokens for later calls naming the same spill file. A follow-up producing another spill is charged for its summary and earns no separate gross saving. Mixed references cost once. Direct links are based on literal file references. Aliases, wildcards, re-runs, missing results and references after the reporting cutoff may escape attribution. Search guesses are reported separately. Token counts exclude framing, cache effects, repeated context and all unrelated traffic.
- Compare `revisited_with_excerpt / with_excerpt` with the corresponding difference in counts for the other group. `excerpt_follow_tokens` covers direct calls that exclusively target excerpt-bearing spills. Compare the observed costs with `excerpt_delta_replay` for the extra tokens on paired live results. Differences in failure rates and tasks confound these groups. No production summaries have been withheld for experimentation.
- Replay uses the frozen extension at `eb8c0e5`, with file writes suppressed, on paired Pi originals and available oversized tool texts from all four harnesses. The difference between `revised` and `base` isolates the summary cost using identical paths. Recorded output may already be truncated. Results under the default size limit only enter live accounting. Report unmatched spills, nonmatching live summaries and any observation from a different script separately. A net number with missing originals subtracts all identified follow-up costs from gross savings on the matched subset only.

## Collection and verification

The LaunchAgent `me.fabi.spill-week-eb8c0e5` scans recent Pi results every three hours, stopping collection at the cutoff. The one-time report task unloads it and removes its plist after verifying the file SHA-256 is `5aba229261044f14be43279d4390d9e0a70a79fcd3f85f4c5893667e8925cf41`. The private folder `~/Library/Application Support/pi-output-audit-eb8c0e5` holds numeric observations, hashes and run logs. Do not sum overlapping capture runs. The final script deduplicates results and joins observations by the digest of the tool call ID, failure flag and summary. Check for collection gaps longer than Pi's 24-hour retention.

Each observation records the original text digest and analysis script fingerprint. Capture reads only matching Pi spill paths in the local temporary directory, checks the call ID, file owner, type and head, and excludes symlinks. Missing originals remain unmeasured. No missing or failed measurement is saved as a clean result. A synthetic test covers expired files, a symlink, nested notices and recovery after original deletion. The paired baseline took about 4.5 seconds, outside the agent's tool path. Review also identified small non-default spills and embedded fixture notices. Both are handled separately from default replay. The audit uses the local Python 3.14 environment and Node 26.
