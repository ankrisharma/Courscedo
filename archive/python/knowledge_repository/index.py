import math
import re
import sqlite3
from collections import Counter
from contextlib import closing
from pathlib import Path

import numpy as np

from .embeddings import INDEX_FORMAT, Chunking, get_embedder
from .sources import ROLES, load_sources, read_passages


SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
    source_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    path TEXT NOT NULL,
    version INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('current', 'archived')),
    fingerprint TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS access_roles (
    source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    PRIMARY KEY (role, source_id)
);
CREATE INDEX IF NOT EXISTS access_roles_by_source ON access_roles(source_id);
CREATE TABLE IF NOT EXISTS passages (
    source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    locator TEXT NOT NULL,
    page INTEGER,
    text TEXT NOT NULL,
    embedding BLOB NOT NULL CHECK (length(embedding) = 1536),
    PRIMARY KEY (source_id, ordinal)
);
"""
COMMON_WORDS = frozenset("a an and are can do does for from how i in is it me my of on or should the to was were what when where which who will with you your".split())


class IngestionError(RuntimeError):
    def __init__(self, failures: list[dict]):
        self.failures = failures
        super().__init__("Ingestion did not commit. Correct the failed sources and run it again.")


def connect(database: Path, *, read_only: bool = False) -> sqlite3.Connection:
    target = database.resolve().as_uri() + "?mode=ro" if read_only else str(database)
    connection = sqlite3.connect(target, uri=read_only, timeout=60)
    connection.execute("PRAGMA foreign_keys = ON")
    connection.row_factory = sqlite3.Row
    return connection


def check_index_format(connection: sqlite3.Connection) -> None:
    result = connection.execute("SELECT value FROM settings WHERE key = 'index_format'").fetchone()
    if not result or result[0] != INDEX_FORMAT:
        raise ValueError("Incompatible or uninitialized vector index. Ingest into a new database path.")


def ingest(database: Path, manifest: Path, *, chunking: Chunking = Chunking()) -> dict:
    database.parent.mkdir(parents=True, exist_ok=True)
    summary = {"indexed": [], "unchanged": [], "removed": []}
    with closing(connect(database)) as connection:
        connection.executescript(SCHEMA)
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("INSERT OR IGNORE INTO settings VALUES ('index_format', ?)", (INDEX_FORMAT,))
            check_index_format(connection)
            sources = load_sources(manifest)
            previous = dict(connection.execute("SELECT source_id, fingerprint FROM sources").fetchall())
            failures = []

            for source in sources:
                try:
                    payload = source.path.read_bytes()
                    source_chunking = chunking if source.path.suffix.lower() == ".pdf" else Chunking()
                    fingerprint = source.fingerprint(payload, source_chunking.size, source_chunking.overlap)
                    if previous.get(source.source_id) == fingerprint:
                        summary["unchanged"].append(source.source_id)
                        continue

                    sections = read_passages(source, payload)
                    chunks = []
                    vectors = []
                    if sections:
                        embedder = get_embedder()
                        chunks = [(section, text) for section in sections
                                  for text in embedder.split(section.text, source_chunking)]
                        vectors = embedder.encode([text for _, text in chunks])
                except Exception as error:
                    failures.append({"source_id": source.source_id, "path": str(source.path), "error": str(error)})
                    continue

                connection.execute("DELETE FROM sources WHERE source_id = ?", (source.source_id,))
                connection.execute(
                    "INSERT INTO sources VALUES (?, ?, ?, ?, ?, ?)",
                    (source.source_id, source.title, str(source.path), source.version, source.status, fingerprint),
                )
                connection.executemany(
                    "INSERT INTO access_roles (source_id, role) VALUES (?, ?)",
                    ((source.source_id, role) for role in source.roles),
                )
                connection.executemany(
                    "INSERT INTO passages VALUES (?, ?, ?, ?, ?, ?)",
                    ((source.source_id, ordinal, section.locator, section.page, text, vector.tobytes())
                     for ordinal, ((section, text), vector) in enumerate(zip(chunks, vectors, strict=True), 1)),
                )
                summary["indexed"].append({"source_id": source.source_id, "passages": len(chunks)})

            if failures:
                raise IngestionError(failures)

            removed = sorted(previous.keys() - {source.source_id for source in sources})
            connection.executemany("DELETE FROM sources WHERE source_id = ?", ((item,) for item in removed))
            connection.executemany("INSERT OR REPLACE INTO settings VALUES (?, ?)", (
                ("pdf_chunk_size", str(chunking.size)), ("pdf_chunk_overlap", str(chunking.overlap)),
            ))
            summary["removed"] = removed
    return summary


def inspect_chunking(database: Path) -> Chunking:
    with closing(connect(database, read_only=True)) as connection:
        check_index_format(connection)
        values = dict(connection.execute("SELECT key, value FROM settings WHERE key LIKE 'pdf_chunk_%'"))
    if "pdf_chunk_size" not in values:
        return Chunking()
    return Chunking(int(values["pdf_chunk_size"]), int(values["pdf_chunk_overlap"]))


def inspect_index(database: Path) -> list[dict]:
    with closing(connect(database, read_only=True)) as connection:
        check_index_format(connection)
        return [dict(row) for row in connection.execute("""
            SELECT s.source_id, s.title, s.version, s.status, count(p.ordinal) AS passages
            FROM sources s LEFT JOIN passages p USING (source_id)
            GROUP BY s.source_id ORDER BY s.source_id
        """)]


def lexical_scores(query: str, passages: list[dict]) -> list[float]:
    terms = set(re.findall(r"\w+", query.casefold())) - COMMON_WORDS
    matches = [terms & set(re.findall(r"\w+", passage["text"].casefold())) for passage in passages]
    frequencies = Counter(term for matched in matches for term in matched)
    weights = {term: math.log1p(len(passages) / (1 + frequencies[term])) for term in sorted(terms)}
    total = sum(weights.values()) or 1
    return [sum(weights[term] for term in sorted(matched)) / total for matched in matches]


def search(database: Path, query: str, role: str, *, limit: int = 5, include_archived: bool = False,
           lexical_weight: float = 0.0) -> list[dict]:
    if role not in ROLES:
        raise ValueError("Unknown repository access role")
    if not query.strip() or limit < 1:
        raise ValueError("A non-empty query and a positive result limit are required")

    with closing(connect(database, read_only=True)) as connection:
        check_index_format(connection)
        candidates = connection.execute("""
            SELECT s.source_id, s.title, s.version, s.status,
                   p.ordinal, p.page, p.locator, p.text, p.embedding
            FROM access_roles a JOIN sources s USING (source_id) JOIN passages p USING (source_id)
            WHERE a.role = ? AND (s.status = 'current' OR ?)
        """, (role, include_archived)).fetchall()

    if not candidates:
        return []
    embedder = get_embedder()
    query_vector = embedder.encode(list(embedder.split(query))).mean(axis=0)
    norm = np.linalg.norm(query_vector)
    if norm:
        query_vector /= norm
    ranked = []
    for candidate in candidates:
        result = dict(candidate)
        vector = np.frombuffer(result.pop("embedding"), dtype="<f4")
        result["score"] = float(vector @ query_vector)
        ranked.append(result)
    if lexical_weight:
        for hit, lexical_score in zip(ranked, lexical_scores(query, ranked), strict=True):
            hit["score"] = (1 - lexical_weight) * hit["score"] + lexical_weight * lexical_score
    ranked.sort(key=lambda hit: (-hit["score"], hit["source_id"], hit["ordinal"]))
    return ranked[:limit]


def get_passage(database: Path, role: str, source_id: str, version: int, ordinal: int) -> dict | None:
    if role not in ROLES:
        raise ValueError("Unknown repository access role")

    with closing(connect(database, read_only=True)) as connection:
        check_index_format(connection)
        row = connection.execute("""
            SELECT s.source_id, s.title, s.version, s.status,
                   p.ordinal, p.page, p.locator, p.text
            FROM access_roles a JOIN sources s USING (source_id) JOIN passages p USING (source_id)
            WHERE a.role = ? AND s.source_id = ? AND s.version = ? AND p.ordinal = ?
        """, (role, source_id, version, ordinal)).fetchone()
    return dict(row) if row else None


def related_sections(database: Path, role: str, locator: str, *, include_archived: bool = False) -> list[dict]:
    if role not in ROLES:
        raise ValueError("Unknown repository access role")

    with closing(connect(database, read_only=True)) as connection:
        check_index_format(connection)
        rows = connection.execute("""
            SELECT s.source_id, s.title, s.version, s.status,
                   p.ordinal, p.page, p.locator, p.text
            FROM access_roles a JOIN sources s USING (source_id) JOIN passages p USING (source_id)
            WHERE a.role = ? AND (s.status = 'current' OR ?)
                AND p.locator = ? AND p.page IS NOT NULL
            ORDER BY s.version DESC, s.source_id, p.ordinal
        """, (role, include_archived, locator)).fetchall()
    return [dict(row) for row in rows]
