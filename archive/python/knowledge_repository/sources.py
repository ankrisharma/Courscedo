import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path

import pymupdf


ROLES = {"employee", "service_desk"}
SECTION = re.compile(r"^([A-Z]{2,}-\d+)[ \t]+(.+)", re.MULTILINE)


@dataclass(frozen=True)
class Source:
    source_id: str
    title: str
    path: Path
    version: int
    status: str
    roles: tuple[str, ...]

    def fingerprint(self, payload: bytes, chunk_size: int, overlap: int) -> str:
        metadata = [self.source_id, self.title, self.path.as_posix(), self.version,
                    self.status, self.roles, chunk_size, overlap, "pdf-tables-v1"]
        digest = hashlib.sha256(json.dumps(metadata).encode("utf-8"))
        digest.update(payload)
        return digest.hexdigest()


@dataclass(frozen=True)
class Passage:
    locator: str
    page: int | None
    text: str


def load_sources(manifest: Path) -> list[Source]:
    entries = json.loads(manifest.read_text(encoding="utf-8"))
    if not isinstance(entries, list):
        raise ValueError("The source manifest must contain a list of sources")

    sources = {}
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("Each source manifest entry must be an object")
        source_id = entry.get("source_id")
        title = entry.get("title")
        filename = entry.get("path")
        version = entry.get("version")
        status = entry.get("status")
        roles = entry.get("roles")
        if not all(isinstance(value, str) and value.strip() for value in (source_id, title, filename)):
            raise ValueError("Every source requires a source_id, title, and path")
        if source_id in sources:
            raise ValueError(f"Duplicate source ID {source_id}")
        if type(version) is not int or version < 1 or status not in ("current", "archived"):
            raise ValueError(f"{source_id}: invalid version or status")
        if not isinstance(roles, list) or not roles or any(
            not isinstance(role, str) or role not in ROLES for role in roles
        ):
            raise ValueError(f"{source_id}: missing or invalid access roles")

        path = (manifest.parent / filename).resolve()
        if path.suffix.lower() not in (".pdf", ".json"):
            raise ValueError(f"{source_id}: supported source formats are PDF and JSON")
        sources[source_id] = Source(source_id, title, path, version, status, tuple(sorted(set(roles))))
    return list(sources.values())


def read_passages(source: Source, payload: bytes) -> list[Passage]:
    if source.path.suffix.lower() == ".json":
        return read_catalog(source, payload)

    passages = []
    with pymupdf.open(stream=payload, filetype="pdf") as document:
        for page_number, page in enumerate(document, 1):
            tables = page.find_tables().tables
            text = page.get_text(sort=True)
            if tables:
                boxes = [pymupdf.Rect(box) for table in tables for box in (table.bbox, table.header.bbox)]
                text_lines = {}
                for x0, y0, x1, y1, word, block, line, _ in page.get_text("words", sort=True):
                    center = pymupdf.Point((x0 + x1) / 2, (y0 + y1) / 2)
                    if not any(box.contains(center) for box in boxes):
                        text_lines.setdefault((block, line), []).append(word)
                text = "\n".join(" ".join(words) for words in text_lines.values())
            lines = (line.strip() for line in text.splitlines())
            text = "\n".join(line for line in lines if not line.startswith(f"{source.source_id}  |"))
            sections = list(SECTION.finditer(text))
            if sections:
                for index, section in enumerate(sections):
                    end = sections[index + 1].start() if index + 1 < len(sections) else len(text)
                    cleaned = " ".join(text[section.start():end].split())
                    passages.append(Passage(section[1], page_number, cleaned))
            elif text.strip():
                passages.append(Passage(f"page-{page_number}", page_number, " ".join(text.split())))
            for table_number, table in enumerate(tables, 1):
                rows = table.extract()
                if not table.header.external:
                    rows = rows[1:]
                for row_number, row in enumerate(rows, 1):
                    fields = []
                    for column, value in enumerate(row):
                        if value and value.strip():
                            header = table.header.names[column] or f"Column {column + 1}"
                            fields.append(f"{' '.join(header.split())}: {' '.join(value.split())}")
                    if fields:
                        locator = f"table-{page_number}-{table_number}-row-{row_number}"
                        passages.append(Passage(locator, page_number, " | ".join(fields)))
    if not passages:
        raise ValueError("PDF contains no extractable text")
    return passages


def read_catalog(source: Source, payload: bytes) -> list[Passage]:
    catalog = json.loads(payload)
    if not isinstance(catalog, dict) or not isinstance(catalog.get("records"), list):
        raise ValueError("Catalog must contain a records array")
    version = catalog.get("version")
    if catalog.get("source_id") != source.source_id or type(version) is not int or version != source.version:
        raise ValueError("Catalog source ID and version must match the manifest")

    passages = []
    record_ids = set()
    for record in catalog["records"]:
        identifier = record.get("record_id") if isinstance(record, dict) else None
        if not isinstance(identifier, str) or not identifier.strip() or identifier in record_ids:
            raise ValueError("Each catalog record requires a unique, non-empty record_id")
        record_ids.add(identifier)
        fields = [f"{key}: {value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)}"
                  for key, value in record.items()]
        passages.append(Passage(identifier, None, "\n".join(fields)))
    return passages
