import json
from pathlib import Path, PureWindowsPath
from tempfile import TemporaryDirectory
from threading import Lock
from time import perf_counter
from typing import Annotated, Literal
from urllib.parse import parse_qs, urlsplit

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter, ValidationError
from python_multipart.exceptions import MultipartParseError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from knowledge_repository.index import IngestionError, ingest
from knowledge_repository.sources import ROLES

from .observability import RequestTrace
from .rag import answer_question, citation_evidence


MAX_UPLOAD_BYTES = 12 * 1024 * 1024
MAX_DOCUMENTS = 5
MAX_CASES = 10
UPLOAD_INGESTION_LOCK = Lock()
Status = Literal["answered", "partial", "fallback", "conflict"]


class DocumentCase(BaseModel):
    model_config = ConfigDict(extra="forbid")

    question: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=600)]
    expected_status: Status
    expected_text: Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)] = ""
    role: Literal["employee", "service_desk"] = "employee"


CASE_LIST = TypeAdapter(Annotated[list[DocumentCase], Field(min_length=1, max_length=MAX_CASES)])
REQUEST_SCHEMA = {
    "requestBody": {
        "required": True,
        "content": {"multipart/form-data": {"schema": {
            "type": "object",
            "required": ["cases"],
            "properties": {
                "cases": {"type": "string", "description": "JSON array of cases with question, expected_status, "
                          "optional expected_text, and optional role (defaults to employee).",
                          "example": '[{"question":"Who approves a standard laptop request?",'
                                     '"expected_status":"answered","role":"employee"}]'},
                "documents": {"type": "array", "items": {"type": "string", "format": "binary"},
                              "maxItems": MAX_DOCUMENTS, "description": "PDFs or JSON service catalogs. "
                              "Omit to run against the pilot index."},
            },
        }}},
    },
}


class UploadLimit(MultiPartException):
    pass


async def run_document_tests(request: Request, pilot_database: Path) -> dict:
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "multipart/form-data":
        raise HTTPException(415, "Send cases and optional documents as multipart form data.")

    async def bounded_stream():
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > MAX_UPLOAD_BYTES:
                raise UploadLimit("Keep the entire request under 12 MiB.")
            yield chunk

    parser = MultiPartParser(request.headers, bounded_stream(), max_files=MAX_DOCUMENTS, max_fields=1)
    try:
        form = await parser.parse()
    except UploadLimit as error:
        raise HTTPException(413, error.message) from error
    except (MultiPartException, MultipartParseError) as error:
        raise HTTPException(400, "Use one cases field and up to five documents.") from error

    try:
        cases_field = form.get("cases")
        uploads = form.getlist("documents")
        if not isinstance(cases_field, str) or any(key not in {"cases", "documents"} for key in form):
            raise HTTPException(422, "Provide a cases field containing a JSON array.")
        if any(not isinstance(upload, UploadFile) for upload in uploads):
            raise HTTPException(422, "Attach each document as a file.")
        try:
            cases = CASE_LIST.validate_json(cases_field)
        except ValidationError as error:
            issue = error.errors(include_input=False)[0]
            location = ".".join(str(part) for part in issue["loc"])
            detail = f"Cases ({location}): {issue['msg']}" if location else issue["msg"]
            raise HTTPException(422, detail) from error
        return await run_in_threadpool(evaluate, pilot_database, uploads, cases, request.state.trace)
    finally:
        await form.close()


def index_uploads(folder: Path, database: Path, uploads: list[UploadFile]) -> list[dict]:
    entries = []
    filenames = {}
    for index, upload in enumerate(uploads, 1):
        name = PureWindowsPath(upload.filename or "").name
        suffix = Path(name).suffix.lower()
        if suffix not in {".pdf", ".json"}:
            raise HTTPException(422, f"{name or 'File'}: use a PDF or JSON service catalog.")
        payload = upload.file.read()
        if not payload:
            raise HTTPException(422, f"{name}: the file is empty.")

        source_id, version = f"UPLOAD-PDF-{index}", 1
        if suffix == ".json":
            try:
                catalog = json.loads(payload)
            except (ValueError, RecursionError) as error:
                raise HTTPException(422, f"{name}: invalid JSON catalog.") from error
            source_id = catalog.get("source_id") if isinstance(catalog, dict) else None
            version = catalog.get("version") if isinstance(catalog, dict) else None
            if (not isinstance(source_id, str) or not source_id.strip() or len(source_id) > 160
                    or type(version) is not int or not 1 <= version <= 2**63 - 1
                    or not isinstance(catalog.get("records"), list) or not catalog["records"]):
                raise HTTPException(422, f"{name}: the catalog needs a source ID, positive version, and records.")
        if source_id in filenames:
            raise HTTPException(422, f"{name}: source ID already used by {filenames[source_id]}.")

        path = folder / f"document-{index}{suffix}"
        path.write_bytes(payload)
        filenames[source_id] = name
        entries.append({"source_id": source_id, "title": name, "version": version, "status": "current",
                        "roles": sorted(ROLES), "path": path.name})

    manifest = folder / "sources.json"
    manifest.write_text(json.dumps(entries), encoding="utf-8")
    try:
        with UPLOAD_INGESTION_LOCK:
            indexed = ingest(database, manifest)["indexed"]
    except IngestionError as error:
        failed = ", ".join(filenames[item["source_id"]] for item in error.failures)
        raise HTTPException(422, f"Could not index {failed}. Check that PDFs contain selectable text and "
                            "catalog records have unique record IDs.") from error
    return [{**item, "filename": filenames[item["source_id"]]} for item in indexed]


def evaluate(pilot_database: Path, uploads: list[UploadFile], cases: list[DocumentCase], trace: RequestTrace) -> dict:
    started = perf_counter()
    with TemporaryDirectory(prefix="knowledge-documents-") as directory:
        folder = Path(directory)
        database = folder / "test.sqlite3" if uploads else pilot_database
        documents = index_uploads(folder, database, uploads) if uploads else []
        results = [evaluate_case(database, case, trace) for case in cases]
        counts = {outcome: sum(case["outcome"] == outcome for case in results)
                  for outcome in ("passed", "failed", "error")}
        return {"source": "uploads" if uploads else "pilot", "documents": documents, "cases": results,
                **counts, "duration_ms": round((perf_counter() - started) * 1000, 1)}


def evaluate_case(database: Path, case: DocumentCase, request_trace: RequestTrace) -> dict:
    started = perf_counter()
    trace = RequestTrace()
    result = case.model_dump()
    failures = []
    try:
        answer = answer_question(database, case.question, case.role, trace=trace)
        evidence = []
        for item in answer["citations"]:
            digest = parse_qs(urlsplit(item["url"]).query)["digest"][0]
            source = citation_evidence(database, case.role, item["source_id"], item["version"],
                                       item["ordinal"], digest, trace)
            if source is None:
                failures.append(f"Citation {item['id']} could not be verified.")
            else:
                evidence.append({"id": item["id"], **source})
        if answer["status"] != case.expected_status:
            failures.append(f"Expected {case.expected_status} but received {answer['status']}.")
        if case.expected_text and normalize(case.expected_text) not in normalize(answer["answer"]):
            failures.append("The answer did not contain the expected text.")
        result.update(outcome="failed" if failures else "passed", status=answer["status"],
                      answer=answer["answer"], evidence=evidence)
    except Exception as error:
        request_trace.record_error(trace.error_stage or "document_test", error)
        failures = ["The pipeline could not complete this case."]
        result.update(outcome="error", status=None, answer=None, evidence=[])
    return {**result, "failures": failures, "duration_ms": round((perf_counter() - started) * 1000, 1)}


def normalize(value: str) -> str:
    return " ".join(value.casefold().split())
