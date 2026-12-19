# Phase 6 — Final validation and handover

Use the [project setup guide](../README.md) to install the pilot and start the chat. The pilot uses four synthetic sources and two role credentials. The repository runs locally on SQLite, and models run on the local CPU. Formal team acceptance and validation with actual staff remain outside this recorded walkthrough.

## Reproduce the validation

Use the project virtual environment from PowerShell:

```powershell
$pilotPython = '.\.venv\Scripts\python.exe'
& $pilotPython -m pip install -r requirements-dev.txt
& $pilotPython -m unittest discover -s tests -v
& $pilotPython -m knowledge_eval --through-api --compare phase-4/reference.json --check-targets --check-regressions --output data/phase6-development-regression.json
& $pilotPython -m knowledge_eval --split held-out --through-api --check-targets --output data/phase6-held-out-final.json
& $pilotPython -m knowledge_eval.demo
```

The API evaluator submits each case using an employee or service desk bearer credential, captures internal top-five retrieval for scoring, and opens returned citations through the authenticated API. It writes case outcomes, category metrics, and the active model configuration. The [historical comparison rubric](held-out-rubric.json) checks that each time range and weekday restriction appear in the claim linked to the correct guide version.

The initial reserved run failed three cases. It returned unrelated passages for an unsupported device-loss fee and an unknown service fulfillment estimate. It also retrieved both versions for the historical service desk hours question, but rejected them at the document confidence cutoff. The fixes require fee evidence, use the catalog for fulfillment estimates, and focus a historical hours query on the service desk opening schedule before pairing the two versioned sections. The final run reuses the reserved questions after those repairs.

## Acceptance results

| Metric | Proposed target | Initial reserved run | Final API rerun |
| --- | ---: | ---: | ---: |
| Retrieval recall at five | 85% | 7/7 | 7/7 |
| Answer correctness | 85% | 6/7 | 7/7 |
| Citation support | 90% | 6/6 | 8/8 |
| Fallback on unsupported questions | 90% | 0/2 | 2/2 |
| Access control | Zero disclosures | 1/1 | 1/1 |

All 10 reserved cases passed on the final rerun. The historical answer contributed two cited claims. All 30 development cases matched the Phase 4 reference with no regressions. The [validation record](validation.json) includes per-case outcomes. The five automated guardrail tests and the isolated update demo passed from a freshly installed Python environment.

## Demo walkthrough

| Step | Caller | Expected result |
| --- | --- | --- |
| Ask **How do I report a lost company device?** and open the citation. | Employee | The cited excerpt opens page 2, section `INC-01`, in the current Employee IT Guide. |
| Ask **Will I be charged a fee for losing my company laptop?** | Employee | The assistant returns a generic fallback with no citations. |
| Ask **What internal queue handles a lost-device incident?** | Employee, then service desk | The employee gets a fallback. The service desk gets the Endpoint Triage queue and can open `DESK-01`. The employee credential receives 404 for that citation URL. |
| Run `python -m knowledge_eval.demo` for the catalog update. | Employee | An isolated copy of record `CAT-101` moves from **Line manager** to **Department head** on re-ingestion. The next answer cites version 2, and the old citation returns 404. |

The demo creates a fresh index from the pilot sources and changes a temporary copy of the catalog while the API is open. To switch roles in the browser, disconnect, then connect with the other role's credential. Each question uses the current repository snapshot. The walkthrough was also verified in the live browser with both roles, including opening the new citation and observing that the old one could no longer be opened.

## Troubleshooting

| If you see | Check |
| --- | --- |
| 401 or a rejected connection | Check the selected credential against the environment variables in the server's launch shell. The two credentials must be distinct. |
| 503 with `error_stage` set to `retrieval` | Match the response request ID to the log event. Inspect the repository with `python -m knowledge_repository inspect` and rebuild it with `ingest` if needed. Include `--db` before the command when using a custom database. |
| A slow first document answer | Confirm the local model download completed. The first document answer also loads the generation model into memory. Later requests reuse it. |
| 404 when opening a citation | Ask the question again after a document update or sign in with the role permitted to see the source. |

Use the [Phase 5 operator guide](../phase-5/README.md) for metrics, request logs, and guardrail checks. Use the [Phase 2 source guide](../phase-2/README.md) when replacing or removing indexed content.

## Audit follow-up

The audit regression tests cover three previously untested paths. Laptop return questions cite the equipment return procedure. Monitor recycling questions get a fallback when the indexed sources have no disposal instructions. Ruled PDF tables produce cited rows with column names, and row access follows the document's permissions. The [chunking study](../phase-4/README.md#pdf-chunking-comparison) records the two index settings tested against the development set.

After the fixes, all eight automated tests, all 30 development cases, all 10 reserved cases, and the isolated catalog-update demo passed. The authenticated development run showed no regressions against the Phase 4 reference.
