import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from knowledge_eval.api_runner import pilot_client
from knowledge_repository.index import ingest


ROOT = Path(__file__).resolve().parent.parent
SOURCES = ROOT / "phase-1" / "sources"
LAPTOP = {"question": "Who approves a standard laptop request?", "expected_status": "answered",
          "expected_text": "line manager", "role": "employee"}
LOST_DEVICE = {"question": "How do I report a lost company device?", "expected_status": "answered",
               "role": "employee"}


def multipart(cases, *documents):
    return [("cases", (None, json.dumps(cases))), *[
        ("documents", (name, content)) for name, content in documents
    ]]


class DocumentTests(TestCase):
    @classmethod
    def setUpClass(cls):
        workspace = TemporaryDirectory()
        cls.addClassCleanup(workspace.cleanup)
        cls.database = Path(workspace.name) / "pilot.sqlite3"
        ingest(cls.database, ROOT / "phase-2" / "sources.json")

    def test_pdf_and_catalog_use_the_pipeline_and_resolve_evidence(self):
        catalog = json.loads((SOURCES / "service-catalog.json").read_text(encoding="utf-8"))
        catalog["records"][0]["approver"] = "Pilot test approver"
        cases = [
            {**LAPTOP, "expected_text": "PILOT  TEST APPROVER"},
            LOST_DEVICE,
            {**LAPTOP, "expected_status": "fallback"},
            {"question": "Are standard laptops in stock right now?", "expected_status": "fallback"},
        ]
        files = multipart(cases, ("service-catalog.json", json.dumps(catalog)),
                          ("guide.pdf", (SOURCES / "employee-it-guide-v2.pdf").read_bytes()))
        client, roles = pilot_client(self.database)
        with client:
            response = client.post("/v1/document-tests", files=files, headers=roles["service_desk"])
            self.assertEqual(response.status_code, 200, response.text)
            report = response.json()
            self.assertEqual((report["source"], report["passed"], report["failed"], report["error"]),
                             ("uploads", 3, 1, 0))
            self.assertEqual(len(report["documents"]), 2)
            self.assertEqual(report["cases"][0]["evidence"][0]["locator"], "CAT-101")
            self.assertEqual(report["cases"][1]["evidence"][0]["page"], 2)
            self.assertEqual(len(report["cases"][2]["failures"]), 2)
            pilot_answer = client.post("/v1/questions", json={"question": LAPTOP["question"]},
                                       headers=roles["employee"]).json()["answer"]
            self.assertIn("Line manager", pilot_answer)
            self.assertNotIn("Pilot test approver", pilot_answer)

    def test_pilot_and_role_permissions(self):
        restricted = {"question": "Which internal queue handles the handoff?",
                      "expected_status": "fallback", "role": "employee"}
        client, roles = pilot_client(self.database)
        with client:
            for status, headers in ((401, {}), (403, roles["employee"]), (200, roles["service_desk"])):
                response = client.post("/v1/document-tests", files=multipart([LAPTOP, restricted]), headers=headers)
                self.assertEqual(response.status_code, status, response.text)
            report = response.json()
            self.assertEqual(report["source"], "pilot")
            self.assertEqual(report["passed"], 2)
            self.assertEqual(report["cases"][1]["evidence"], [])

    def test_invalid_test_requests(self):
        client, roles = pilot_client(self.database)
        headers = roles["service_desk"]
        with client:
            for files in (multipart([]), multipart([LAPTOP] * 11),
                          multipart([LAPTOP], ("broken.pdf", b"invalid PDF")),
                          multipart([LAPTOP], ("invalid.json", b"{}"))):
                response = client.post("/v1/document-tests", files=files, headers=headers)
                self.assertEqual(response.status_code, 422, response.text)
            with patch("knowledge_api.document_tests.MAX_UPLOAD_BYTES", 1024):
                response = client.post("/v1/document-tests", headers=headers,
                                       files=multipart([LAPTOP], ("large.pdf", b" " * 1024)))
            self.assertEqual(response.status_code, 413, response.text)
