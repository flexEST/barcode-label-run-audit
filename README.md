# Barcode Label Run Audit

Reconcile an authorized label run against what actually came off the printer. Start with the requested serial blocks, append the printer and inspection events, and get an offline JSON report showing which serials are missing, duplicated, or outside the authorized run. This checks the **printed inventory ledger** after production, not the barcode symbology, print quality, or ZPL design.

## Try it

Node.js 20 or newer; no dependencies.

```sh
node audit.mjs examples/run.json --strict
npm test
```

The synthetic demo reports a hold: `BOX-0100` was successfully reprinted after spoilage, `BOX-0101` has two usable impressions, and `BOX-0103` and `BOX-0104` have none. `BOX-0110` is unexpected even though it was spoiled. A machine event delivered twice is counted only once.

## Input contract

The input is a UTF-8 JSON object with exactly `runs` and `events` arrays. Use unique property names. Each run has a unique `id`, a `prefix` of 1–16 uppercase ASCII letters followed by a hyphen, a numeric `width` (1–12), and inclusive numeric `first` / `last` suffix bounds. Suffixes are left-padded with zeros; e.g. prefix `BOX-`, width 4 and suffix 10 produce `BOX-0010`. Ranges must fit their width and must not authorize the same serial twice. Limits: 50,000 authorized serials, 50,000 event records, and 8 MiB input.

Events must appear in recorded order. IDs are case-sensitive, 1–64 characters, start with an ASCII letter or digit, and may additionally contain periods, underscores, and hyphens.

| Event `type` | Extra fields besides `id` and `type` | Effect |
|---|---|---|
| `print` | `serial`, `impression` | Record a new physical impression with an ID unique across prints and reprints. |
| `spoil` | `impression` | Mark a previous, still-usable impression unusable. |
| `reprint` | `serial`, `impression`, `replaces` | Record a new impression replacing a spoiled one of the same serial that hasn’t already been replaced. Replacements can themselves spoil and be replaced. |

Exact repeats of the same event ID are reported as ingestion replays and skipped. Reusing an event ID with different fields, recycling an impression ID, or referencing an impossible state invalidates the input. Different impressions of the same serial are **not** replays.

## Output and decisions

A serial is `missing` if authorized but no usable impression remains. It is in `duplicates` if two or more usable impressions remain; the report lists their IDs. `unexpected` contains every out-of-range impression, even a spoiled one, so it doesn’t conceal a misprint. An unexpected serial has no run ID. Per-run counts partition the authorized serials into usable once, missing, and duplicate.

Exit **0** for a valid report unless `--strict` detects a hold (exit **1**); exit **2** for invalid arguments/input with no JSON report. Output is deterministic for a given ledger order. The audit verifies only the supplied records, not physical disposition, barcode readability, or print-job authorization outside the ledger.
