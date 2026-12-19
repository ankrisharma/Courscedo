# IT Knowledge Assistant capstone

The active Node.js app answers internal IT questions using text-based PDFs and structured JSON catalogs. The browser and API are read-only for normal question answering. Any visitor can run upload tests in a temporary index. Operators update the persistent repository through the ingestion manifest.

## Pre-read coverage

| Days | Where the capstone applies the material |
| --- | --- |
| 1–2 | Modules separate ingestion, model inference, retrieval, evaluation, and HTTP. Source files are preserved alongside the cleaned index. Manifest and catalog validation, atomic updates, and bounded download retries cover the data and API workflow. The Python implementation is retained in `archive/python`. |
| 3–5 | The dense retrieval baseline, separate development and final source corpora, pinned tokenizers and models, normalized embeddings, and deterministic bounded generation make the evaluation reproducible. |
| 6–8 | Versioned prompts separate trusted instructions from quoted question and passage data. A constrained selector validates model output before using it. The rubric evaluates retrieval, claims, citations, and fallback independently. |
| 9–11 | The Express API wraps a fixed read-only pipeline. Backend questions are independent and browser transcripts stay in page memory. This workflow has no action tools, planning loop, or shared session memory. |
| 12–13 | The gold sets, reported denominators and intervals, must-pass cases, input and evidence screening, real-model replay, and request traces provide evaluation and operations evidence. |
| 14–15 | The architecture uses RAG to incorporate updated evidence without model retraining. `npm run validate` and `npm run demo` reproduce the results and show both a grounded answer and a deliberate failure. |

## Reproduce the evidence

Use Node.js 22.20.0 and install from `package-lock.json` with `npm ci`. From the project root, run `npm run validate` to rebuild both knowledge bases and reproduce the reports. MiniLM and Qwen revisions are pinned in [models.js](../src/models.js). The selector uses greedy decoding, and retrieval has a stable tie-break. The project includes a weekly real-model validation workflow for GitHub Actions and a manual workflow trigger. The validation entry point is also runnable locally.

| Report | Purpose |
| --- | --- |
| `capstone-baseline.json` and `capstone-prompt.json` | Compare the original prompt with the focused prompt under the same dense retrieval settings. |
| `capstone-development.json` | Replay the tuned profile on the 30 development questions and check for regressions against the saved reference. |
| `capstone-legacy-regression.json` | Replay the 10 original reserved questions. Project history records that those questions informed fixes. |
| `capstone-final.json` | Evaluate the frozen profile on 12 new questions and four separate synthetic lab sources. The labeled source corpus and questions are in `fixtures/final` and `fixtures/evaluation/final.json`. |

The evaluation reports top-five recall for all required evidence, mean reciprocal rank of the first relevant hit, answer correctness, citation support, handling of unsupported questions, and over-refusal. Rate metrics include counts and 95% Wilson intervals. Mean reciprocal rank includes a seeded bootstrap interval from 2,000 resamples with replacement. The claim-level citation interval is descriptive because claims within one answer can be correlated. Each run records an evaluation hash that binds the questions and rubric. Named must-pass cases protect conflict handling, unsupported requests, and service desk lookups. The final suite is a small source-disjoint capstone check authored within this project. A larger blind set curated by staff would support stronger conclusions.

### Open-access evaluation

The tuned profile passed 30/30 development questions, 10/10 legacy questions, and 12/12 final questions after access was opened to all visitors. The current checks include questions answered by the service desk guides. The saved development reference uses the open-access expectations.

### Historical evaluation before the pilot was opened to all visitors

On the 30 development questions, the baseline and prompt-only profiles each passed 27 cases. The tuned profile passed all 30 with no regressions against the saved tuned reference. Top-five recall improved from 22/23 to 23/23, answer correctness from 21/23 to 23/23, and unsupported fallback from 3/4 to 4/4.

The tuned profile passed all 12 final cases on its first completed authenticated run. The run used four separate lab documents and ten passages. The evaluation reported top-five recall and answer correctness of 9/9 each, citation support of 10/10, unsupported fallback of 2/2, access control of 1/1, and over-refusal of 0/9. All three must-pass cases passed. The answer-correctness interval was 70.09% to 100%, so this result does not establish an 85% lower confidence bound.

## Demo and troubleshooting

Run `npm run demo` for the HTTP walkthrough. Start the browser app with `npm start` and open the local address.

1. Ask **How do I report a lost company device?** Open the current Employee IT Guide citation and locate page 2, section `INC-01`.
2. Ask **Are standard laptops in stock right now?** Expect a fallback without citations.
3. Open **Document tests**. Enter that same stock question and deliberately set the expected status to **Answered**. The run should show one failed expectation. Copy its request ID and match it to the JSON log event. The `document_cases_failed` field records the failure even though the batch returned HTTP 200.
4. Ask **What internal queue handles a lost-device incident?** Open the Service Desk Handoff Guide citation.
5. Run `npm run demo` to see a temporary catalog update from version 1 to 2, the changed approver, and HTTP 404 on the stale citation. The demo uses its own index and manifest.

For an HTTP 503, match `X-Request-ID` to `error_stage` and `error_type` in the service output. Check the database path and model cache. Startup or the first PDF question may need to download or load the local models. For a citation HTTP 404, ask the question again after a source update. Read `/v1/metrics` for counts and p50, p95, and p99 request, retrieval, and generation latency. Percentiles cover up to the most recent 1,024 completed measurements per stage in the current process.

## Operating boundaries

- **Access.** The pilot listens on localhost by default. Every visitor can use chat, open citations, run document tests, and read metrics. Add authentication and role-based access before using the app with restricted documents.
- **Untrusted inputs.** The app checks questions and passages for known instruction patterns. It redacts recognised email and phone patterns in questions before inference and withholds matching evidence from answers and citations. The tests cover a document carrying instructions, an email address in evidence, and a separate benign query. Names, addresses, unusual phone formats, and novel instruction phrasing remain outside those pattern checks. Keep ingestion limited to approved sources and use synthetic data in demonstrations.
- **Tracing and cost.** The log records request ID, route template, status, model revisions, prompt hash, token counts, inference and retrieval time, invalid selector outputs, and redaction counts. It omits questions, excerpts, and query strings. Inference is local, so provider charges are zero. Hardware and operating costs are outside that figure. The app does not reuse answers or retry inference. Metrics reset on process restart.
- **Scale and scope.** The app uses a local SQLite index and scans eligible vectors. The recorded results cover small synthetic corpora. The app answers one question at a time and displays a page-local transcript. The design decision is to use retrieval and read-only answers for this workflow. Agents, tool calls, fine-tuning, and cross-user memory have no role in the current brief.
