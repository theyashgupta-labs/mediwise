# On-device reader speed spike (P0)

Can Gemma 4 E4B read a report on an iPhone 16 Pro inside the limits of section 11.3 of the
[integration plan](../architecture/medgemma-integration-plan.md)? Measured on 2026-12-29 with made-up samples only.

## Verdict: STOP

**The phone reader does not continue.** Sections 5 and 8.2 of the plan still apply to Claude reads.

Read this before you use the verdict:

- **No measure crossed its stop bar.** The read times, the thermal state and the battery use fell between go and stop.
- **The plan gives such a number one retest.** A second miss is a stop.
- **The retest was not run.** STOP is a decision to skip it, made on 2026-12-29.
- **The reason:** the phone was at `serious` after the first 109-row read. A second run of the same reads would very likely miss the thermal go bar again. This is a judgement, not a measurement.

## Each bar

Only the clean reads of the final run count: unplugged, app in the foreground for the full read.

| Measure | Go | Stop | Measured | Result |
| - | - | - | - | - |
| 109 rows, slowest read | 180 s or less | over 300 s | 257 s (1 clean read of 3) | Between |
| 19 rows, slowest of 3 reads | 60 s or less | over 120 s | 67 s | Between |
| 14 rows, slowest of 3 reads | 45 s or less | over 90 s | 53 s | Between |
| Peak memory of the app | 5.0 GB or less | killed, or over 6.0 GB | 2.3 GB, no kill | **Passed** |
| Invented rows | 0 | 1 or more | 0 | **Passed** |
| Thermal state after 9 reads | `fair` or better | `critical` | `serious` | Between |
| Battery for 9 reads | 12 % or less | over 20 % | 15 % (75 % to 60 %) | Between |

The battery number includes the time of the 2 paused reads, and the level moves in 5 % steps. It is not a clean measurement.

The one clean hot 109-row read is from the second full run: 279 s, started at `serious`. It is also between go and stop.

The invented-row bar reads "after the check". That check does not exist yet. The raw model output had 0 invented rows.

## Passed

- **Accuracy:** every finished read of the final run found every row. It missed 0 rows and invented 0 rows. Every value, unit and range was exact. This covers 9 FP16 reads and 1 FP32 read.
- **Long numbers in FP16:** the plan names a runtime bug that miscopies long numbers after about 2,048 tokens. It did not appear. All 5 finished FP16 109-row reads (3 in the final run, 2 in the second full run) wrote 3,132 tokens each, with all 109 values exact.
- **Memory:** the FP16 peak was 2.27 GB and the FP32 peak was 2.79 GB. iOS would kill the app at about 6.44 GB. The app had the increased-memory-limit entitlement. No memory kill and no crash occurred.

## Clean reads

| Sample | Read | Seconds | First token (s) | Output tokens a second | Peak GB | Thermal at start |
| - | - | - | - | - | - | - |
| `sample-2024` (109 rows) | 1 | 257.5 | 15.9 | 13.0 | 2.06 | `nominal` |
| `intl-uk-nhs-app-style` (19 rows) | 1 | 63.2 | 18.5 | 14.9 | 2.20 | `serious` |
| `intl-uk-nhs-app-style` (19 rows) | 2 | 63.7 | 18.1 | 14.6 | 2.26 | `serious` |
| `intl-uk-nhs-app-style` (19 rows) | 3 | 66.6 | 18.9 | 13.9 | 2.27 | `serious` |
| `intl-au-hba1c-dual` (14 rows) | 1 | 51.3 | 17.4 | 13.6 | 2.27 | `serious` |
| `intl-au-hba1c-dual` (14 rows) | 2 | 52.2 | 17.8 | 13.4 | 2.27 | `serious` |
| `intl-au-hba1c-dual` (14 rows) | 3 | 52.8 | 18.0 | 13.3 | 2.26 | `serious` |

FP32, `sample-2024`, 1 read: 459 s, first token 65 s, 7.9 tokens a second, peak 2.79 GB, `serious`.

### The cool 14-row read beside the hot ones

A smoke run before the full run read the 14-row sample one time: **36 s**, 8.2 s to the first token, 16.4 tokens a second.
The same sample took **51 to 53 s** in the final run.

The smoke read is not part of the verdict. It started at `fair` with a partial weight cache, the phone was charging, and the start checks were off.

## Not counted

2 paused reads of the final run. The app left the foreground during each read. The cause is not known. The rows of both reads were all correct.

| Sample | Read | Recorded seconds | Note |
| - | - | - | - |
| `sample-2024` | 2 | 329 | Paused |
| `sample-2024` | 3 | 1,250 | Paused. The first-token time (1,718 s) is longer than the total, so the timings of this read are not valid |

3 interrupted runs:

1. **First smoke run:** another person used the phone, and iOS paused the app during the model load. No read finished. The journal shows `killed` because the next launch ended the old process. iOS did not kill it.
2. **First full run:** the phone locked during the first 109-row read. No read finished. Peak 2.06 GB.
3. **Second full run:** two 109-row reads finished (237 s and 279 s, unplugged, in the foreground). The app then left the screen during the third read. The cause is not known.

## Other measurements

- **Model load:** 1.1 s with a full weight cache (peak 0.91 GB). 18.1 s with a partial cache. 22.0 s for FP32. The first load with no cache was not measured.
- **Output tokens a row:** 28.7 (109 rows), 33.8 (19 rows), 31.4 (14 rows). The plan assumed 34.
- **Hot decode speed:** 13 to 15 tokens a second. The plan needs 21 for a full GO.
- **Storage on the phone:** 3.49 GB for the model and 2.08 GB for the FP16 caches that the runtime writes.

## What would change the verdict

- **The retest that the plan allows.** It gives GO WITH A ROW CAP only if all of these hold: 19 rows in 60 s or less, 14 rows in 45 s or less, thermal `fair` or better after 9 reads, and battery 12 % or less. A hand calculation from the clean reads puts the cap near 15 rows. The scorer did not compute it.
- **A full GO** also needs 109 rows in 180 s or less. The first read from `nominal` took 257 s, so a full GO is very unlikely.
- **A shorter wait for the first token.** It was 17 to 19 s on the hot small reports. The 19-row report must save 7 s and the 14-row report must save 8 s.
- **A different model or phone.** MedGemma 2 E4B was not measured because its download is gated. No other phone was measured.

## How it was measured

- iPhone 16 Pro, iOS 27.2.1, Low Power Mode off, unplugged.
- `gemma-4-E4B-it.litertlm`, 3,486,040,064 bytes, repository commit `b36a48015f01c40eb6f973fc4dd3b7e67d1f734e`.
- LiteRT-LM v0.21.0 Swift, Metal GPU, constrained JSON, temperature 0, thinking off.
- Memory is `task_vm_info.phys_footprint`, sampled every 250 ms.
- The bench app is `apps/mobile/ios/ReaderBench`. It builds in Debug only.
- Scoring uses the product extraction code and the eval scorer: `pnpm -F @mediwise/api bench:score <bench.jsonl>`.

## Differences from the plan

- The bench is a separate app, not a hidden screen in the test app. It has no web shell, so the product app will use more memory.
- The model was copied to the phone over a cable. The download, resume and checksum step was not run or measured.
- The 19-row sample uses a typed text copy, because its PDF holds only screenshots.
- **The measured prompt is older than the product prompt.** The phone ran the prompt of commit `0fced31d`, with 5 items in each row. The product prompt added a sixth item, the lab flag, before this report merged. The bench now holds the new prompt, and no phone run used it. A read with the new prompt may take longer.
- The Mac scorer prints the result. The phone shows only the measurements. For this run the scorer printed `RETEST`.
