# Project context

This file is the running record for Project 6. Update it when a phase begins or ends and when scope, implementation decisions, verification results, or open issues change. The [project plan](PROJECT_PLAN.md) defines the execution order and exit criteria.

## Current scope

Build an enterprise GenAI knowledge assistant with document ingestion, an embedding-based repository, grounded RAG answers, a lightweight interface, evaluation, guardrails, and observability. The pilot is read-only internal IT support for employees and service desk agents. It uses synthetic, English-language, text-based PDFs and a structured JSON catalog.

The active application now runs on Node.js. The phase history below describes the original Python implementation. See the [current capstone evidence and operator guide](CAPSTONE.md) for Node.js evaluation, tracing, guardrail coverage, and handover.

## Phase history

### Planning

- Created `PROJECT_PLAN.md` with six sequential phases, deliverables, and exit criteria. Progress depends on completing the previous phase.

### Phase 1 — Scope and success criteria

- Chose internal IT support and documented source ownership, access roles, and source precedence in [phase-1/README.md](../archive/python/phase-1/README.md).
- Created three synthetic PDFs and one eight-record JSON source. The PDF fixtures cover current guidance, superseded guidance, and a service-desk-only source.
- Created 30 development questions and 10 held-out questions. Verified all 31 expected evidence references and reserved the holdout for final evaluation.
- Proposed targets of 85% for retrieval recall at five and answer correctness, 90% for citation support and appropriate fallback, and zero restricted disclosures.
- The user directed Phase 2 to proceed using the pilot materials. Formal team acceptance of the proposed scoring targets has not been recorded.

### Phase 2 — Ingestion and knowledge repository

- Completed PDF and JSON ingestion under the pilot scope. [phase-2/sources.json](../archive/python/phase-2/sources.json) is the allowlist for source intake, version, status, and role metadata.
- Added the `knowledge_repository` Python package and CLI for ingestion, inventory, and role-filtered vector search. The implementation uses PyMuPDF, the pinned all-MiniLM-L6-v2 model through ONNX Runtime, and SQLite for passage and vector storage. Passage locators retain PDF pages and sections or JSON record IDs.
- Populated `data/knowledge.sqlite3` with four sources and 22 passages. An ingest rerun reported all four sources unchanged. Verified metadata and semantic lookup, concurrent ingestion, version replacement, record and source removal, role changes, archive filtering, and atomic rollback after a failed source.
- Documented setup, citation metadata, and update and deletion behavior in [phase-2/README.md](../archive/python/phase-2/README.md). PDF support covers extractable text. Embedding and search are local, and the operator CLI simulates roles. Phase 3 needs authenticated roles and grounded generation.

### Phase 3 — RAG pipeline and API

- Added the FastAPI application and local Qwen2.5-0.5B-Instruct model for evidence selection. Document answers quote selected evidence. Catalog answers render fields from a matched record. The pipeline returns grounded, partial, conflict, or fallback responses.
- Added pilot bearer authentication, server-side role filtering, and a citation endpoint that rechecks access and verifies that the passage content matches the original citation. Current guidance is used by default, with explicit support for historical questions and comparisons.
- Documented setup and the API response contract in [phase-3/README.md](../archive/python/phase-3/README.md). Generation and embeddings run locally. The pilot uses role tokens and exact catalog record lookups. It covers two sample roles and does not yet integrate an enterprise identity provider.
- Verified 10 representative API questions with the cached local models, plus current-source conflicts, stale citations, access revocation, and Uvicorn startup and citation lookup over loopback HTTP. The full evaluation run belongs to Phase 4.

### Phase 4 — Automated evaluation and prompt optimization

- Added the `knowledge_eval` CLI with per-case, per-category, and aggregate scoring, plus saved-report comparisons and optional checks for targets and regressions. The [scoring rubric](../archive/python/phase-4/rubric.json) defines equivalent wording and restricted markers for the pilot.
- Compared the Phase 3 baseline, a focused prompt, hybrid lexical and dense retrieval, and the hybrid profile with two query rewrites for common support phrasing. The prompt alone did not change the scores. The tuned profile now powers the API.
- On 30 development cases, tuned retrieval recall rose from 22/23 to 23/23, answer correctness from 21/23 to 23/23, and unsupported fallback from 3/4 to 4/4. Citation support remained 23/23 and all four denied or mixed-access cases passed. All proposed targets passed with zero case regressions. The 10 held-out cases were reserved for Phase 6.
- Recorded measured results and rerun commands in the [Phase 4 guide](../archive/python/phase-4/README.md) and saved the [development reference](../archive/python/phase-4/reference.json) for future regression checks.

### Phase 5 — Interface, guardrails, and observability

- Added a responsive chat interface on the existing FastAPI server. The UI validates the pilot bearer credential, shows the caller role, renders loading and fallback states, and opens cited excerpts through authenticated requests. The interface keeps credentials and chat history in page memory.
- Added pattern-based screening before PDF passages or catalog records reach the model or answer. The citation endpoint also screens passages and rechecks source permissions. The application uses local pilot role credentials.
- Added per-request IDs, structured request logs, and a service-desk-only metrics endpoint for retrieval and generation latency, HTTP errors, fallback rates, token usage, and blocked input. Metrics are per process. Routine application logs use route templates and omit question and source text, tokens, and query strings.
- Added five automated checks for access, instruction filtering, and tracing a retrieval failure without leaking content. The 30 development cases passed again against the Phase 4 reference. The [Phase 5 guide](../archive/python/phase-5/README.md) includes startup and diagnostics commands.
- Verified the chat in a desktop and mobile browser, including a live cited answer, fallback, error feedback, and credential clearing on disconnect. Confirmed that live requests produced retrieval and generation timing and token counters.

### Phase 6 — Validation and handover

- Ran all 10 reserved cases, diagnosed two unsupported questions that returned unrelated passages and one historical comparison rejected at the retrieval cutoff, and fixed the evidence checks and comparison query. Added a source-bound rubric for the two historical citations.
- Added authenticated endpoint evaluation and an isolated demonstration command. The final API replay passed all 10 reserved cases, and all 30 development cases matched the Phase 4 reference with no regressions. The [validation record](../archive/python/phase-6/validation.json) preserves the initial and final results.
- Installed dependencies in a fresh Python environment. Verified all five guardrail tests, the isolated API demo, and the live browser walkthrough under employee and service desk credentials. The demo re-ingested catalog version 2 while the server was running, verified the updated answer, and confirmed the old citation returned 404. The original pilot catalog stayed at version 1.
- Added the [project setup guide](../README.md) and [Phase 6 handover and troubleshooting guide](../archive/python/phase-6/README.md). Technical handover is complete. Formal team acceptance with staff is pending.

### Audit follow-up

- Restricted catalog responses to request, approval, and fulfillment questions. Verified that a standard laptop return cites the walk-up IT desk and an unsupported external monitor recycling question falls back.
- Added ruled PDF table extraction with column names, page and row locators, and the same role checks as prose citations. The default repository was rebuilt and a second ingestion skipped all four sources.
- Made PDF chunk size and overlap configurable at ingestion time. Both profiles retrieved the required evidence in the top five for all 23 answerable development cases. The pilot kept 220/20, which indexed 22 passages compared with 26 at 32/8. The [Phase 4 guide](../archive/python/phase-4/README.md#pdf-chunking-comparison) records the experiment setup.
- Re-ran all eight automated tests, the authenticated evaluations on 30 development and 10 reserved cases, and the isolated catalog-update demo. All passed. See the [Phase 6 follow-up](../archive/python/phase-6/README.md#audit-follow-up).
