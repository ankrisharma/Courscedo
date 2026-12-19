# Phase 2 — Ingestion and knowledge repository

The ingestion CLI builds a local SQLite repository from the [pilot source manifest](sources.json). It extracts text and detectable ruled tables from text-based PDFs and preserves JSON field names and record IDs. Every passage stores its source ID, version, locator, text, and embedding. Source-level metadata stores the file path, status, and permitted roles.

The repository uses [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2) running locally through ONNX Runtime. The first embedding operation downloads the pinned model and tokenizer. Later runs use the local cache. Source text and queries are embedded locally. The search command computes exact cosine similarity across the passages available to the selected role, which is suitable for the pilot corpus.

## Run from the project root

```powershell
python -m pip install -r requirements.txt
python -m knowledge_repository ingest
python -m knowledge_repository inspect
python -m knowledge_repository search "Who approves a standard laptop request?" --role employee
```

The default database is `data/knowledge.sqlite3`. The CLI is a local operator tool. `inspect` lists the source inventory, and `search --role` simulates the caller's role. Phase 3 should pass the role from its authenticated identity. Current sources are searched by default. Use `--include-archived` for queries that explicitly ask about past guidance.

Citation data in each search result uses `source_id`, `version`, `page`, and `locator`. Numbered PDF sections use the section ID and page. A plain-text PDF page without a recognized section ID uses `page-N`. Table rows repeat their column names and use locators such as `table-1-1-row-2` for the second data row of the first table on page 1. JSON entries use `record_id` as the locator and have no page. Oversize sections are split with token overlap and retain the original locator. Scanned tables and OCR remain outside the pilot scope.

## Update or remove documents

- For a replacement, retain the `source_id`, update the file and its version in the manifest, then run `ingest`. A JSON catalog's internal `source_id` and `version` must match the manifest.
- To change source access, edit the manifest's `roles` and rerun ingestion. Sources must have at least one recognized role.
- To remove a source, remove its manifest entry and rerun ingestion. The manifest describes the complete desired repository. A listed file that is missing is reported as a failure.
- An unchanged file and unchanged metadata are skipped. If a source fails, the command returns a nonzero status, reports the failed source IDs and errors, and preserves the previous successful snapshot. Correct the inputs and rerun the command.

Use `--db` before the subcommand for a separate database. The manifest is optional for the default pilot. Alternate manifest paths are passed to `ingest`, and source file paths are resolved relative to that manifest.

```powershell
python -m knowledge_repository --db data/experiment.sqlite3 ingest --manifest phase-2/sources.json
```

The manifest is the intake boundary. The Phase 1 evaluation files remain outside it.

Run `ingest` once on an existing pilot index after upgrading the extractor. Switching PDF chunk settings also reindexes the affected PDF files. The standard settings are 220 tokens with 20 tokens of overlap. Use a separate database for experiments. See the [chunking comparison](../phase-4/README.md#pdf-chunking-comparison).

## Verified results

The populated pilot index contains four sources and 22 passages. Verification checked PDF and catalog locators, unit-length vectors, semantic search, role changes, and archived source filtering. Concurrent ingestion and an unchanged rerun preserved the passage count. A temporary index also verified updated content replacing older content, removed records and sources disappearing, and a failed source rolling back the entire batch.
