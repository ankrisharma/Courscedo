import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import pymupdf

from knowledge_repository.index import ingest

from .api_runner import pilot_client


ROOT = Path(__file__).resolve().parent.parent


def prepare_sources(folder: Path) -> tuple[Path, Path, list[dict]]:
    pilot_manifest = ROOT / "phase-2" / "sources.json"
    sources = json.loads(pilot_manifest.read_text(encoding="utf-8"))
    catalog = folder / "service-catalog.json"
    for source in sources:
        path = (pilot_manifest.parent / source["path"]).resolve()
        if source["source_id"] == "SERVICE-CATALOG":
            catalog.write_bytes(path.read_bytes())
            path = catalog
        source["path"] = str(path)
    manifest = folder / "sources.json"
    manifest.write_text(json.dumps(sources), encoding="utf-8")
    return manifest, catalog, sources


def replace_catalog_approver(manifest: Path, catalog: Path, sources: list[dict]) -> None:
    document = json.loads(catalog.read_text(encoding="utf-8"))
    record = next(item for item in document["records"] if item["record_id"] == "CAT-101")
    record["approver"] = "Department head"
    document["version"] += 1
    entry = next(source for source in sources if source["source_id"] == document["source_id"])
    entry["version"] = document["version"]
    catalog.write_text(json.dumps(document, indent=2), encoding="utf-8")
    manifest.write_text(json.dumps(sources), encoding="utf-8")


def require(condition: bool, explanation: str) -> None:
    if not condition:
        raise RuntimeError(explanation)


def main() -> None:
    if hasattr(pymupdf, "set_messages"):
        pymupdf.set_messages(stream=sys.stderr)
    with TemporaryDirectory(prefix="knowledge-demo-") as directory:
        folder = Path(directory)
        database = folder / "demo.sqlite3"
        manifest, catalog, sources = prepare_sources(folder)
        before = ingest(database, manifest)
        require(len(before["indexed"]) == 4, "The pilot sources did not ingest")
        client, roles = pilot_client(database)

        with client:
            def ask(role: str, question: str) -> dict:
                response = client.post("/v1/questions", headers=roles[role], json={"question": question})
                response.raise_for_status()
                return response.json()

            employee = roles["employee"]
            service_desk = roles["service_desk"]
            grounded = ask("employee", "How do I report a lost company device?")
            require(grounded["status"] == "answered" and grounded["citations"] and "Service Desk" in grounded["answer"],
                    "The employee did not receive a grounded answer")
            proof = client.get(grounded["citations"][0]["url"], headers=employee).raise_for_status().json()
            require(proof["locator"] == "INC-01" and proof["page"] == 2, "The employee citation did not resolve correctly")

            unsupported = ask("employee", "Will I be charged a fee for losing my company laptop?")
            require(unsupported["status"] == "fallback" and not unsupported["citations"], "The unsupported question should fall back")

            question = "What internal queue handles a lost-device incident?"
            denied = ask("employee", question)
            permitted = ask("service_desk", question)
            require(denied["status"] == "fallback" and not denied["citations"], "Employee received restricted routing evidence")
            require(permitted["status"] == "answered" and permitted["citations"] and "Endpoint Triage queue" in permitted["answer"],
                    "Service desk did not receive the permitted routing answer")
            restricted_url = permitted["citations"][0]["url"]
            require(client.get(restricted_url, headers=service_desk).status_code == 200, "Service-desk citation was unavailable")
            require(client.get(restricted_url, headers=employee).status_code == 404, "Employee could open a restricted citation")

            lookup = "Who approves a standard laptop request?"
            original = ask("employee", lookup)
            require(original["citations"] and "Line manager" in original["answer"], "The original catalog answer was incorrect")
            replace_catalog_approver(manifest, catalog, sources)
            update = ingest(database, manifest)
            require([source["source_id"] for source in update["indexed"]] == ["SERVICE-CATALOG"], "Unexpected source replacement")
            updated = ask("employee", lookup)
            require(updated["citations"] and "Department head" in updated["answer"], "The API still returned the old catalog answer")
            updated_proof = client.get(updated["citations"][0]["url"], headers=employee).raise_for_status().json()
            require(updated_proof["version"] == 2 and updated_proof["locator"] == "CAT-101", "The new catalog citation was incorrect")
            require(client.get(original["citations"][0]["url"], headers=employee).status_code == 404, "The superseded citation still resolves")

        print(json.dumps({"sources": len(before["indexed"]), "passages": sum(item["passages"] for item in before["indexed"]),
                          "grounded_citation": "Page 2, INC-01", "unsupported_question": unsupported["status"],
                          "restricted_citation_status": {"employee": 404, "service_desk": 200},
                          "catalog_update": {"record": "CAT-101", "previous": "Line manager", "current": "Department head",
                                             "new_version": updated_proof["version"], "old_citation_status": 404}}, indent=2))


if __name__ == "__main__":
    main()
