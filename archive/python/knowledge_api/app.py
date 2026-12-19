import json
import logging
import os
from hmac import compare_digest
from pathlib import Path
from time import perf_counter
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, StringConstraints

from .document_tests import REQUEST_SCHEMA, DocumentCase, Status, run_document_tests
from .observability import RequestMetrics, RequestTrace
from .rag import answer_question, citation_evidence


ROOT = Path(__file__).resolve().parent.parent
UI = Path(__file__).resolve().parent / "web"
LOGGER = logging.getLogger("uvicorn.error.knowledge")
BEARER = HTTPBearer(auto_error=False)
UI_POLICY = "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'"


class Question(BaseModel):
    model_config = ConfigDict(extra="forbid")

    question: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=600)]


class Claim(BaseModel):
    text: str
    citation_ids: list[int]


class Citation(BaseModel):
    id: int
    source_id: str
    title: str
    version: int
    status: Literal["current", "archived"]
    ordinal: int
    page: int | None
    locator: str
    url: str


class Answer(BaseModel):
    answer: str
    status: Literal["answered", "partial", "fallback", "conflict"]
    fallback: bool
    claims: list[Claim]
    citations: list[Citation]


class Passage(BaseModel):
    source_id: str
    title: str
    version: int
    status: Literal["current", "archived"]
    ordinal: int
    page: int | None
    locator: str
    text: str


class Evidence(Passage):
    id: int


class DocumentResult(DocumentCase):
    outcome: Literal["passed", "failed", "error"]
    status: Status | None
    answer: str | None
    evidence: list[Evidence]
    failures: list[str]
    duration_ms: float


class IndexedDocument(BaseModel):
    source_id: str
    filename: str
    passages: int


class DocumentReport(BaseModel):
    source: Literal["uploads", "pilot"]
    documents: list[IndexedDocument]
    cases: list[DocumentResult]
    passed: int
    failed: int
    error: int
    duration_ms: float


def create_app() -> FastAPI:
    database = Path(os.environ.get("KNOWLEDGE_DB_PATH", str(ROOT / "data" / "knowledge.sqlite3")))
    tokens = {role: os.environ.get(f"KNOWLEDGE_{role.upper()}_TOKEN", "").strip().encode()
              for role in ("employee", "service_desk")}
    if any(len(token) < 32 for token in tokens.values()) or len(set(tokens.values())) != 2:
        raise ValueError("Configure two distinct pilot bearer tokens of at least 32 bytes")

    app = FastAPI(title="IT Support Knowledge Assistant", version="0.5.0")
    metrics = RequestMetrics()
    app.mount("/assets", StaticFiles(directory=UI), name="assets")

    @app.middleware("http")
    async def observe(request: Request, call_next):
        request_id = uuid4().hex
        trace = RequestTrace()
        request.state.trace = trace
        started = perf_counter()
        path = request.scope["path"]
        try:
            response = await call_next(request)
        except Exception as error:
            trace.record_error("response", error)
            response = JSONResponse({"detail": "The knowledge assistant is temporarily unavailable"}, status_code=500)

        response.headers["X-Request-ID"] = request_id
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        if path == "/" or path.startswith("/assets/"):
            response.headers["Content-Security-Policy"] = UI_POLICY
        if path == "/" or path.startswith("/v1/"):
            response.headers["Cache-Control"] = "no-store"
        if path.startswith("/v1/") and path != "/v1/metrics":
            metrics.observe(response.status_code, trace)
            route = getattr(request.scope.get("route"), "path", "unmatched")
            event = {"request_id": request_id, "route": route, "status_code": response.status_code,
                     "duration_ms": round((perf_counter() - started) * 1000, 1), **trace.log_fields()}
            LOGGER.log(logging.WARNING if response.status_code >= 500 else logging.INFO, json.dumps(event))
        return response

    @app.get("/", include_in_schema=False)
    def interface():
        return FileResponse(UI / "index.html")

    def authenticate(credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(BEARER)]) -> str:
        provided = credentials.credentials.encode() if credentials else b""
        for role, token in tokens.items():
            if compare_digest(provided, token):
                return role
        raise HTTPException(status_code=401, detail="Valid bearer token required", headers={"WWW-Authenticate": "Bearer"})

    @app.get("/v1/session")
    def session(role: Annotated[str, Depends(authenticate)]) -> dict:
        return {"role": role}

    @app.get("/v1/metrics")
    def request_metrics(role: Annotated[str, Depends(authenticate)]) -> dict:
        if role != "service_desk":
            raise HTTPException(status_code=403, detail="Service desk access required")
        return metrics.snapshot()

    @app.post("/v1/questions", response_model=Answer)
    def ask(body: Question, request: Request, role: Annotated[str, Depends(authenticate)]) -> dict:
        trace = request.state.trace
        try:
            return answer_question(database, body.question, role, trace=trace)
        except Exception as error:
            trace.record_error("question", error)
            raise HTTPException(status_code=503, detail="The knowledge assistant is temporarily unavailable") from error

    @app.post("/v1/document-tests", response_model=DocumentReport, openapi_extra=REQUEST_SCHEMA)
    async def document_tests(request: Request, role: Annotated[str, Depends(authenticate)]) -> dict:
        if role != "service_desk":
            raise HTTPException(status_code=403, detail="Service desk access required")
        return await run_document_tests(request, database)

    @app.get("/v1/citations", response_model=Passage)
    def resolve(
        request: Request,
        role: Annotated[str, Depends(authenticate)],
        source_id: Annotated[str, Query(min_length=1, max_length=160)],
        version: Annotated[int, Query(ge=1)],
        ordinal: Annotated[int, Query(ge=1)],
        digest: Annotated[str, Query(pattern=r"^[0-9a-f]{64}$")],
    ) -> dict:
        trace = request.state.trace
        try:
            passage = citation_evidence(database, role, source_id, version, ordinal, digest, trace)
        except Exception as error:
            trace.record_error("citation", error)
            raise HTTPException(status_code=503, detail="The knowledge assistant is temporarily unavailable") from error
        if passage is None:
            raise HTTPException(status_code=404, detail="Citation not found")
        return passage

    return app
