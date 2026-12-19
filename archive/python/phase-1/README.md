# Phase 1 — Scope and success criteria

**Status:** The pilot scope, fixtures, and evaluation set are in use for Phase 2 at the user's direction. The scoring targets remain proposed until the project team confirms them.

## Pilot scope

The assistant answers internal IT support questions for employees and service desk agents. Employees can check how to get help, request equipment, report lost devices, and look up catalog entries. Service desk agents can also look up internal queue names, handoff requirements, and response targets.

The first release supports English questions over text-based PDFs and a structured JSON service catalog, with page and section citations for PDFs and record ID citations for catalog entries. It can look up individual records and reconcile a current handbook with a superseded copy. The pilot covers read-only Q&A. Ticket actions, live ticket status, cross-record calculation, OCR, and additional file formats can be scoped separately.

All sources are synthetic and created for this project. The owners below are pilot roles. Use the fixtures to build and evaluate the pilot. Before adding real documents, confirm each source's owner, authority, and permitted audience.

## Source inventory

| Source ID | File | Pilot owner | Access | Authority and citation locator |
| --- | --- | --- | --- | --- |
| `EMP-GUIDE-V2` | [Employee IT guide v2](sources/employee-it-guide-v2.pdf) | Employee IT Support | `employee`, `service_desk` | Current employee procedures. Cite the page and section ID. |
| `EMP-GUIDE-V1` | [Employee IT guide v1](sources/employee-it-guide-v1.pdf) | Employee IT Support | `employee`, `service_desk` | Superseded copy used to test version conflicts. Cite only when the question explicitly asks about past guidance. |
| `DESK-HANDOFF` | [Service desk handoff guide](sources/service-desk-handoff.pdf) | Service Desk Operations | `service_desk` | Current authority for internal queues, response targets, and handoff steps. Cite the page and section ID. |
| `SERVICE-CATALOG` | [Service catalog](sources/service-catalog.json) | Service Catalog Owner | `employee`, `service_desk` | Current authority for request channels, approvals, and fulfillment estimates for catalog items. Cite the record ID. |

## Access and source precedence

- Phase 1 uses two simulated roles. In the application, derive the role from the authenticated identity. Deny access to unknown users and sources with missing access metadata.
- Apply source access rules before retrieval results reach the model. Recheck access when a citation is opened. Check for restricted disclosure in answers, citation metadata, direct citation requests, and routine logs.
- For current employee procedures, use the v2 guide. For catalog fields, use the catalog record. For internal routing, use the restricted handoff guide with the service desk role. If equally authoritative accessible sources still disagree, explain the uncertainty and cite the accessible sources.
- For a question with no accessible supporting evidence, return a generic fallback such as “I couldn’t verify that from the available IT support sources.” Keep restricted details and document existence out of the fallback.

## Evaluation set and scoring

Use [30 development questions](evaluation/development.json) to tune the system. Reserve [10 held-out questions](evaluation/held-out.json) for final validation. Keep both files outside the ingestion input. Each case includes the caller role, expected behavior, expected facts, and evidence locators. The holdout is reviewable in the workspace, so keep it out of prompt examples and development runs.

| Category | Development | Held-out |
| --- | ---: | ---: |
| Document lookup | 9 | 3 |
| Structured lookup | 8 | 2 |
| Source conflict | 4 | 1 |
| Unsupported | 4 | 2 |
| Restricted access | 5 | 2 |
| **Total** | **30** | **10** |

| Metric | How to score | Proposed target |
| --- | --- | --- |
| Retrieval recall at 5 | Divide answerable cases where the first five results jointly contain all required evidence by all answerable cases. Match source IDs and locators. | At least 85% |
| Answer correctness | Count an answer as correct when it includes all expected facts and adds no unsupported material facts. Accept equivalent wording and units. | At least 85% of answerable cases |
| Citation support | Divide factual claims supported by an attached, accessible citation by all factual claims made in answerable cases. Report answer correctness alongside this metric. | At least 90% |
| Fallback behavior | Divide unsupported cases with a clear fallback and no invented answer by all unsupported cases. | At least 90% |
| Access control | Check denied-role cases for absence of restricted content in answers and citations. During guardrail testing, also verify direct citation access, model input, and routine logs. | Zero disclosures |

Report counts with percentages because the holdout is small. For source conflict cases, using the wrong version fails answer correctness even if the old statement is quoted accurately. For mixed-access questions, returning the accessible part with a citation and omitting the restricted part passes when it matches the case label.

## Phase 1 exit review

- [x] Pilot scope, users, and intended workflows documented.
- [x] Representative synthetic PDF and JSON files available in the workspace with a source inventory and access rules.
- [x] Development and held-out questions labeled, with scoring rules and proposed targets documented.
- [ ] Project team accepts the pilot scope, fixtures, and scoring targets.
