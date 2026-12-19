import os
from pathlib import Path
from secrets import token_urlsafe
from time import perf_counter
from unittest.mock import patch
from urllib.parse import urlsplit

from knowledge_api.app import create_app
from knowledge_api.rag import answer_question


def pilot_client(database: Path):
    try:
        from fastapi.testclient import TestClient
    except ImportError as error:
        raise RuntimeError("Install requirements-dev.txt to run API validation") from error

    tokens = {role: token_urlsafe(32) for role in ("employee", "service_desk")}
    settings = {f"KNOWLEDGE_{role.upper()}_TOKEN": token for role, token in tokens.items()}
    settings["KNOWLEDGE_DB_PATH"] = str(database.resolve())
    with patch.dict(os.environ, settings):
        app = create_app()
    headers = {role: {"Authorization": f"Bearer {token}"} for role, token in tokens.items()}
    return TestClient(app), headers


def run_api_cases(database: Path, labels: list[dict], profile: str):
    client, roles = pilot_client(database)
    with client:
        for case in labels:
            hits = []

            def observe_pipeline(*args, **kwargs):
                return answer_question(*args, **kwargs, profile=profile, on_retrieval=hits.extend)

            headers = roles[case["role"]]
            started = perf_counter()
            with patch("knowledge_api.app.answer_question", side_effect=observe_pipeline):
                response = client.post("/v1/questions", json={"question": case["question"]}, headers=headers)
            elapsed = round((perf_counter() - started) * 1000, 1)
            if response.status_code != 200:
                raise RuntimeError(f"{case['id']} returned HTTP {response.status_code}, request {response.headers.get('X-Request-ID')}")
            body = response.json()

            unresolved = set()
            for citation in body["citations"]:
                url = urlsplit(citation["url"])
                if (url.scheme or url.netloc or url.path != "/v1/citations"
                        or client.get(citation["url"], headers=headers).status_code != 200):
                    unresolved.add(citation["id"])
            yield {"id": case["id"], "hits": hits, "response": body, "latency_ms": elapsed,
                   "unresolved_citations": unresolved}
