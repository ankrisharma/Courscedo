# Phase 3 — Grounded question-answering API

The API retrieves role-scoped passages from the Phase 2 repository. It uses a local [Qwen2.5-0.5B-Instruct ONNX model](https://huggingface.co/xiaoyao9184/Qwen2.5-0.5B-Instruct-onnx-genai) to select evidence for document questions. The API builds the answer from the selected excerpt and returns a citation for each claim. Catalog lookups render the requested fields directly from a matched record.

## Start the API

Run these commands in PowerShell from the project root. The two generated tokens are local pilot credentials. Keep a copy of the credential you will use with the API before starting the server. The startup command binds to loopback.

```powershell
python -m pip install -r requirements.txt
python -m knowledge_repository ingest
$env:KNOWLEDGE_EMPLOYEE_TOKEN = python -c "import secrets; print(secrets.token_urlsafe(32))"
$env:KNOWLEDGE_SERVICE_DESK_TOKEN = python -c "import secrets; print(secrets.token_urlsafe(32))"
python -m uvicorn knowledge_api.app:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log
```

Set `KNOWLEDGE_DB_PATH` to use a different SQLite repository. The first document question downloads the pinned generation model and tokenizer, about 875 MB. The model and embeddings run on the local CPU, and later calls use the downloaded cache. Configure each caller with its bearer token. The server derives the caller role from that token.

The OpenAPI documentation is available at `http://127.0.0.1:8000/docs`. Authorize with a token from the setup shell and send a body like this to `POST /v1/questions`.

```json
{
  "question": "Who approves a standard laptop request?"
}
```

## Response and citations

The response contains `answer`, `status`, `fallback`, `claims`, and `citations`. Each claim includes the IDs of its citations. Citation objects include the source ID, version, title, page if applicable, locator, and a relative `url`. Open the URL with the same bearer token to get the indexed passage. A nonexistent, inaccessible, or changed passage returns 404. Requests without a valid credential return 401.

| Status | Behavior |
| --- | --- |
| `answered` | Returns grounded evidence with citations. |
| `partial` | Returns the verifiable portion with citations and identifies that the rest could not be verified. |
| `fallback` | Gives a generic insufficient-evidence response with no citations. |
| `conflict` | Shows differing guidance with citations to the relevant accessible current sections. |

Current documents take precedence by default. Explicit historical questions can use the archived guide. Historical comparisons can cite both versions. The pilot detects differing guidance when accessible documents share an explicit section ID. Catalog queries support single-record fields for approvals, request channels, and fulfillment estimates. Equipment returns and disposal require matching procedure evidence. Live tickets, inventory counts, and cross-record calculations are outside the pilot scope.

The API uses the tuned profile documented in the [Phase 4 evaluation guide](../phase-4/README.md). The local model selects excerpts, so document answers preserve source wording. Bearer credentials represent the two pilot roles and can be replaced with an enterprise identity provider before deployment.

## Verified results

Ten API cases covered PDF answers, catalog lookups, generic fallbacks, restricted and partially answerable questions, and historical citations. Additional checks covered conflicting current sources, changed citation text, revoked access, and API startup and citation lookup over loopback HTTP.
