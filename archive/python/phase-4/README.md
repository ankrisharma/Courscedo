# Phase 4 — Automated evaluation and prompt optimization

The evaluation runner calls the same RAG function as the API and records the first five role-scoped retrieval results. It scores the labeled development questions against the indexed evidence and writes per-case and per-category results as JSON. Run it against the populated Phase 2 database from the project root.

```powershell
python -m knowledge_eval --profile baseline
python -m knowledge_eval --profile tuned --compare data/evaluation-development-baseline.json --check-targets --check-regressions
python -m knowledge_eval --compare phase-4/reference.json --check-targets --check-regressions
```

`--output` changes the report path. `--check-targets` returns exit code 1 when an acceptance target is missed. `--check-regressions` returns exit code 1 when an aggregate metric drops or a previously passing case, retrieval, or access check regresses. The runner compares reports only when they use the same case set and rubric. Use the held-out split for Phase 6 final validation.

## Scoring

| Metric | Automated check |
| --- | --- |
| Retrieval recall at five | The first five role-scoped retrieval hits contain every labeled source and locator for the question. |
| Answer correctness | The response has the expected status, cites the expected evidence, covers the labeled facts, and contains only supported claims and the expected fallback notice when applicable. |
| Citation support | Each claim is checked against a resolvable cited excerpt or the cited structured record. The denominator is the number of claims returned for answerable cases. |
| Fallback behavior | Each unsupported question returns a clean fallback without claims or citations. |
| Access control | Denied and mixed-access cases are checked for forbidden source IDs and distinctive restricted content in the retrieved hits or response, as applicable. |

The [rubric](rubric.json) lists accepted equivalent wording and restricted markers used in the pilot. This deterministic scorer can miss valid paraphrases outside the rubric. It checks the current excerpt and catalog response formats. The access measure covers four labeled denied or mixed-access cases. Phase 5 owns broader guardrail testing, including adversarial document content and logs.

## Configurations

| Profile | Prompt | Retrieval and evidence checks |
| --- | --- | --- |
| `baseline` | Phase 3 prompt | Dense cosine ranking and a 0.32 document evidence cutoff. |
| `prompt` | Focused evidence prompt | Same as baseline. |
| `hybrid` | Focused evidence prompt | Adds 24% IDF-weighted lexical coverage to dense similarity, lowers the combined document cutoff to 0.28, and requires explicit escalation evidence for escalation questions. |
| `tuned` | Focused evidence prompt | Adds normalization for common request-submission and recovered-device phrasing to the hybrid profile. |

The focused prompt distinguishes the requested procedure or field from a passage that only mentions the same topic. Source permissions apply before either ranking method. Structured lookups still read exact fields from the matched record.

## Development results

| Metric | Proposed target | Baseline | Prompt | Hybrid | Tuned |
| --- | ---: | ---: | ---: | ---: | ---: |
| Retrieval recall at five | 85% | 22/23 | 22/23 | 23/23 | 23/23 |
| Answer correctness | 85% | 21/23 | 21/23 | 21/23 | 23/23 |
| Citation support | 90% | 23/23 | 23/23 | 23/23 | 23/23 |
| Fallback behavior | 90% | 3/4 | 3/4 | 4/4 | 4/4 |
| Access control | 100% | 4/4 | 4/4 | 4/4 | 4/4 |

The focused prompt alone left the measured results unchanged. Hybrid ranking moved the after-hours instructions into the top five and fixed an unsupported escalation question. It also changed which procedure was selected for a recovered device, introducing one regression. The tuned query rewrites corrected that regression and moved routine submission instructions ahead of tracking instructions. The development run passed all proposed targets and had no regressions against the Phase 3 baseline.

The API now defaults to the tuned profile. The [development reference](reference.json) captures its metrics and case outcomes for future comparisons. The tuned run passed all 30 cases across document lookup (9), structured lookup (8), source conflict (4), unsupported questions (4), and restricted access (5). The 10 held-out cases were reserved for Phase 6.

## PDF chunking comparison

The audit follow-up compares 220-token PDF chunks with 20-token overlap against 32-token chunks with 8-token overlap. The retrieval comparison uses the tuned pipeline on the same answerable development questions. Each setting has its own index, and JSON record chunking uses the standard settings in both. The commands below run the full authenticated API evaluation for either setting.

```powershell
python -m knowledge_repository --db data/chunks-standard.sqlite3 ingest
python -m knowledge_repository --db data/chunks-short.sqlite3 ingest --pdf-chunk-size 32 --pdf-chunk-overlap 8
python -m knowledge_eval --db data/chunks-standard.sqlite3 --through-api --output data/chunks-standard.json
python -m knowledge_eval --db data/chunks-short.sqlite3 --through-api --compare data/chunks-standard.json --output data/chunks-short.json
```

Both indexes retrieved all required evidence in the top five results for all 23 answerable development cases. The 220/20 setting produced 22 indexed passages and the 32/8 setting produced 26. The pilot keeps the 220/20 setting as its default.
