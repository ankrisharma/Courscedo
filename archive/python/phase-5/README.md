# Phase 5 — Chat interface, guardrails, and observability

## Run the pilot

From the project root in PowerShell, build the index and start the local app. The setup puts the generated employee credential on the clipboard for the chat connection dialog.

```powershell
python -m pip install -r requirements.txt
python -m knowledge_repository ingest
$env:KNOWLEDGE_EMPLOYEE_TOKEN = python -c "import secrets; print(secrets.token_urlsafe(32))"
$env:KNOWLEDGE_SERVICE_DESK_TOKEN = python -c "import secrets; print(secrets.token_urlsafe(32))"
Set-Clipboard -Value $env:KNOWLEDGE_EMPLOYEE_TOKEN
python -m uvicorn knowledge_api.app:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log
```

Open `http://127.0.0.1:8000/`, select **Connect**, and paste the credential. Ask **How do I report a lost company device?** and open citation **[1]**. It should show page 2, section `INC-01` of the current Employee IT Guide. An unsupported question displays a fallback, and a failed request displays its request ID when the server is reachable. Each question is evaluated independently. The chat and credential live in memory for the current page and are cleared on disconnect.

## Guardrails

- The server determines the pilot role from the configured bearer token and applies that role to retrieval and citation lookup. Employee and service desk tokens must be distinct.
- Retrieved PDF passages and catalog records are screened for recognizable instruction patterns and model control markers before reaching the model or answer. Related sections and direct citation requests are screened too. The model selects from numbered evidence, and the server assembles the response from eligible passages or exact catalog fields.
- The browser renders questions, answers, and source content as text. Citation requests stay on the same origin and pass through the authenticated citation endpoint.
- The injection screening is pattern-based. Keep source intake limited to approved files and treat the results as pilot verification. Authentication uses local role credentials.

## Diagnose a request

Use the `X-Request-ID` response header or the ID shown in the interface to find the corresponding JSON log event in the server output. For a database-open failure, the event includes HTTP status `503`, `error_stage` equal to `retrieval`, and `error_type` equal to `OperationalError`. This identifies the repository as the failing stage. The event contains timing and counters, while question text, retrieved text, credentials, and request query strings stay out of routine application logs. The startup command uses `--no-access-log` so Uvicorn leaves request logging to the application.

`GET /v1/metrics` accepts the service desk bearer credential and returns request counts, HTTP errors, fallback rate, retrieval and generation duration counts and means, generation input and output token totals, and guardrail block counts. Pass the configured service desk token to inspect the counters from another shell.

```powershell
$serviceDeskToken = Read-Host 'Service desk token'
Invoke-RestMethod http://127.0.0.1:8000/v1/metrics -Headers @{ Authorization = "Bearer $serviceDeskToken" }
```

Metrics are in memory per server process and reset on restart. Partial answers count toward the fallback rate. Catalog lookups and fallbacks that skip generation use zero generation tokens. Request trace events can be retained using the server's standard output.

## Verification commands

```powershell
python -m pip install -r requirements-dev.txt
python -m unittest discover -s tests -v
python -m knowledge_eval --compare phase-4/reference.json --check-targets --check-regressions
```

The automated suite tests caller and citation permissions, document-borne instructions in PDF and JSON passages, blocked question instructions, and request-ID diagnosis for a failed retrieval. The Phase 4 regression run checks that guardrails preserve the 30 development cases. The held-out set remains reserved for Phase 6.

Browser verification covered the desktop and mobile layout, valid and invalid credentials, loading, a live document answer, citation viewing, unsupported-question fallback, a simulated error with a request ID, and clearing the conversation on disconnect. Live requests also produced timing and generation-token metrics. All five automated checks passed, and the 30 development cases matched the Phase 4 reference with no regressions.
