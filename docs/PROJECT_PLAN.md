# Project 6 — Enterprise GenAI Knowledge Assistant

Build an assistant that ingests structured and unstructured documents, indexes them in an embedding-based knowledge repository, and answers questions through a retrieval-augmented generation (RAG) API and a lightweight web interface. Answers should cite the evidence users can access and say when the available evidence is insufficient.

Execute the phases in order. Start each phase once the previous phase meets its exit criteria. If a check fails, fix the issue and rerun the check before advancing.

See [context.md](context.md) for the running project record.

## Course workspaces

The Incedo course edition uses three workspaces inspired by Nitin Seth’s books. The supplied notes name them **Rediscovering the Human Edge in the AI Age**, **Unlocking ROI from Data – Mastering the Data Paradox**, and **Successful Digital Transformation – Winning in the Digital Age**.

1. Learners select a course and ask questions against its published materials. Answers cite supporting passages.
2. Course owners upload or replace files in **Knowledge Base → Draft** for their assigned course.
3. Use **Document tests** to run supported, unsupported, and regression questions against the complete draft, then publish the tested revision to learner chat.

Each course’s first published version is seeded from `course-materials/`. Subsequent releases are stored in SQLite. The internal IT pilot below records the original development and evaluation work.

## Phase 1 — Define scope and success criteria

See the [Phase 1 pilot scope and evaluation materials](../archive/python/phase-1/README.md). The pilot is in use for Phase 2. Final scoring targets remain proposed.

- Choose one knowledge domain for the first release, such as internal policies or IT support. Identify the intended users and the questions they need answered.
- Collect approved examples of unstructured documents, such as PDF and Word files, and structured files, such as CSV or Excel. Identify source owners, access rules, and the authoritative source when documents conflict.
- Create a labeled question set covering document lookup, structured-data lookup, conflicting sources, unsupported questions, and restricted content. Record expected answers and supporting sources. Reserve a subset for final validation.
- Agree on measurable targets for retrieval, citation support, fallback behavior, and access control.

**Deliverable** — Scope, source inventory, access rules, and labeled evaluation questions.

**Exit criteria** — The team has approved the scope, confirmed access to representative files, and agreed on how to judge answers.

## Phase 2 — Build ingestion and the knowledge repository

Completed for the pilot. See the [Phase 2 setup and maintenance guide](../archive/python/phase-2/README.md).

- Extract text and tables, clean the content, and split it into passages suitable for retrieval. Preserve headers and row identifiers for structured data.
- Generate embeddings and store them in a searchable vector index. Attach source ID, version, access metadata, and page, section, sheet, or row references as applicable.
- Support safe re-ingestion, replacement of outdated versions, and removal of deleted sources. Report files that fail ingestion so they can be retried.

**Deliverable** — An ingestion pipeline and a populated embedding index.

**Exit criteria** — Every supported file type can be ingested, indexed passages trace back to their source, and re-ingestion and removal leave the index in the expected state.

## Phase 3 — Implement the RAG pipeline and API

Implemented for the pilot. See the [Phase 3 API guide](../archive/python/phase-3/README.md) for setup and the response contract.

- Retrieve and rank passages within the requesting user's access scope. Enforce that scope before passages enter the model context.
- Generate answers from retrieved evidence. Attach citations to the claims they support and return a clear fallback when evidence is insufficient. Surface unresolved source conflicts when relevant.
- Expose the workflow through an API that returns the answer, citations, and fallback status. Keep initial structured-data questions to source lookups. If scope includes exact totals or comparisons across rows, add a structured query step and cite the records used.

**Deliverable** — A working question-answering API with source references.

**Exit criteria** — API checks cover a grounded answer, structured lookup, insufficient evidence, and restricted source access. Each returned citation resolves to the referenced evidence.

## Phase 4 — Automate evaluation and optimize prompts

Completed on the development set. See the [Phase 4 evaluation guide and results](../archive/python/phase-4/README.md).

- Build a repeatable evaluation runner for retrieval recall, answer correctness, citation support, and fallback behavior.
- Establish a baseline. Inspect failures to determine whether the relevant evidence was missed during retrieval or mishandled during answer generation.
- Compare changes to chunking, retrieval settings, and prompts on the development questions. Record the selected settings and measured results, then use the baseline to detect regressions.

**Deliverable** — An automated evaluation suite and a report comparing the baseline with the selected configuration.

**Exit criteria** — The suite runs on demand, reports results by category, and shows whether each agreed quality target has been met on the development questions.

## Phase 5 — Build the interface, guardrails, and observability

Completed for the pilot. See the [Phase 5 chat, guardrails, and diagnostics guide](../archive/python/phase-5/README.md).

- Build a lightweight chat interface with clickable citations and clear fallback, loading, and error states.
- Verify user identity and source permissions across the API and citation links. Treat instructions found in retrieved documents as untrusted content and test that they cannot override system behavior or expose restricted data.
- Capture request IDs, retrieval and generation latency, error rates, fallback rates, and token usage. Use those signals to diagnose a failed request while keeping sensitive source text out of routine logs.

**Deliverable** — A working chat interface, verified guardrails, and request metrics and traces.

**Exit criteria** — A user can ask a question and verify a citation in the interface. Automated checks cover access control and document-borne prompt injection, and a failed request can be diagnosed from its request ID.

## Phase 6 — Validate and hand over

Technical validation and handover are complete for the pilot. See the [Phase 6 validation and demo guide](../archive/python/phase-6/README.md). Staff acceptance remains pending.

- Run the reserved evaluation set against the complete application and compare results with the agreed targets. Fix gaps and rerun the affected checks.
- Walk through the application with representative users and verify the full path from document ingestion to a cited answer.
- Document setup, configuration, ingestion, evaluation, and troubleshooting. Prepare a demo covering a grounded answer, a fallback, restricted content, and a document update.

**Deliverable** — A runnable project, final evaluation report, setup guide, and demo walkthrough.

**Exit criteria** — A teammate can start the application and repeat the demo from the guide. The application meets the agreed acceptance targets on the final evaluation.

## Starting acceptance targets

Confirm these proposed targets in Phase 1. An initial evaluation set of 40–60 questions can cover the core workflows.

| Metric | Proposed target |
| --- | --- |
| Retrieval recall at 5 | At least 85% of answerable questions have supporting evidence in the top five retrieved passages. |
| Citation support | Citations support at least 90% of evaluated factual claims. |
| Fallback behavior | At least 90% of unsupported questions receive an appropriate fallback. |
| Access control | No restricted content is exposed in the access-control test suite. |
