import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import pymupdf

from knowledge_eval.api_runner import pilot_client
from knowledge_repository.embeddings import Chunking
from knowledge_repository.index import ingest, inspect_chunking, inspect_index, search


ROOT = Path(__file__).resolve().parent.parent


def draw_table_pdf(path: Path) -> None:
    with pymupdf.open() as document:
        page = document.new_page()
        page.insert_text((62, 62), "VIS-01 Visitor collection instructions")
        page.insert_text((62, 80), "Bring your visitor badge when collecting equipment.")
        for y in (110, 140, 170, 200):
            page.draw_line((60, y), (405, y))
        for x in (60, 220, 405):
            page.draw_line((x, 110), (x, 200))
        for y, (item, location) in zip((130, 160, 190), (
            ("Item", "Collection desk"), ("Orion scanner", "North lobby"), ("Visitor headset", "South lobby"),
        ), strict=True):
            page.insert_text((70, y), item)
            page.insert_text((230, y), location)
        document.save(path)


class AuditFixesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.database = Path(folder.name) / "pilot.sqlite3"
        ingest(cls.database, ROOT / "phase-2/sources.json")

    def test_catalog_routes_request_return_and_recycling_differently(self):
        client, roles = pilot_client(self.database)
        with client:
            def ask(question):
                return client.post("/v1/questions", headers=roles["employee"],
                                   json={"question": question}).raise_for_status().json()

            request = ask("Where can I request a standard laptop?")
            self.assertEqual(request["citations"][0]["locator"], "CAT-101")
            self.assertIn("Equipment Request portal", request["answer"])
            returned = ask("Where do I return a standard laptop?")
            self.assertEqual(returned["status"], "answered")
            self.assertEqual(returned["citations"][0]["locator"], "EQ-01")
            self.assertIn("walk-up IT desk", returned["answer"])
            recycled = ask("Where do I recycle an external monitor?")
            self.assertEqual(recycled["status"], "fallback")
            self.assertEqual(recycled["citations"], [])

    def test_pdf_table_preserves_headers_rows_and_citation(self):
        with TemporaryDirectory() as name:
            folder = Path(name)
            pdf, manifest, database = (folder / filename for filename in ("table.pdf", "sources.json", "work.sqlite3"))
            draw_table_pdf(pdf)
            manifest.write_text(json.dumps([{"source_id": "VISITOR", "title": "Visitor equipment",
                                             "path": pdf.name, "version": 1, "status": "current",
                                             "roles": ["service_desk"]}]), encoding="utf-8")
            ingest(database, manifest)
            hits = search(database, "Where can I collect an Orion scanner?", "service_desk")
            by_locator = {item["locator"]: item for item in hits}
            self.assertEqual(set(by_locator), {"VIS-01", "table-1-1-row-1", "table-1-1-row-2"})
            self.assertNotIn("North lobby", by_locator["VIS-01"]["text"])
            row = by_locator["table-1-1-row-1"]
            self.assertEqual(row["text"], "Item: Orion scanner | Collection desk: North lobby")
            self.assertEqual(row["page"], 1)
            client, roles = pilot_client(database)
            with client, patch("knowledge_api.rag.get_generator") as load_generator:
                def select(_question, candidates, **_kwargs):
                    return next(i for i, hit in enumerate(candidates) if hit["locator"] == row["locator"])

                load_generator.return_value.select.side_effect = select
                reply = client.post("/v1/questions", headers=roles["service_desk"],
                                    json={"question": "Where can I collect an Orion scanner?"}).raise_for_status().json()
                url = reply["citations"][0]["url"]
                self.assertEqual(client.get(url, headers=roles["service_desk"]).json()["text"], row["text"])
                self.assertEqual(client.get(url, headers=roles["employee"]).status_code, 404)

    def test_reingestion_tracks_chunking_and_replaces_passages(self):
        with TemporaryDirectory() as name:
            database = Path(name) / "chunks.sqlite3"
            manifest = ROOT / "phase-2/sources.json"
            ingest(database, manifest)
            initial = sum(row["passages"] for row in inspect_index(database))
            short = Chunking(32, 8)
            updated = ingest(database, manifest, chunking=short)
            self.assertEqual(updated["unchanged"], ["SERVICE-CATALOG"])
            self.assertEqual(inspect_chunking(database), short)
            self.assertGreater(sum(row["passages"] for row in inspect_index(database)), initial)
            self.assertEqual(len(ingest(database, manifest, chunking=short)["unchanged"]), 4)
            ingest(database, manifest)
            self.assertEqual(sum(row["passages"] for row in inspect_index(database)), initial)
