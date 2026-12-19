import argparse
import json
import sqlite3
import sys
from pathlib import Path

import pymupdf

from .embeddings import Chunking
from .index import IngestionError, ingest, inspect_index, search
from .sources import ROLES


ROOT = Path(__file__).resolve().parent.parent


def main() -> int:
    parser = argparse.ArgumentParser(description="Build and inspect the IT support knowledge repository.")
    parser.add_argument("--db", type=Path, default=ROOT / "data" / "knowledge.sqlite3")
    actions = parser.add_subparsers(dest="action", required=True)
    sync = actions.add_parser("ingest", help="Synchronize the index from a source manifest")
    sync.add_argument("--manifest", type=Path, default=ROOT / "phase-2" / "sources.json")
    sync.add_argument("--pdf-chunk-size", type=int, default=220)
    sync.add_argument("--pdf-chunk-overlap", type=int, default=20)
    actions.add_parser("inspect", help="Show indexed source versions and passage counts")
    lookup = actions.add_parser("search", help="Run a role-filtered vector search")
    lookup.add_argument("query")
    lookup.add_argument("--role", required=True, choices=sorted(ROLES))
    lookup.add_argument("--limit", type=int, default=5)
    lookup.add_argument("--include-archived", action="store_true")
    args = parser.parse_args()

    try:
        if args.action == "ingest":
            if hasattr(pymupdf, "set_messages"):
                pymupdf.set_messages(stream=sys.stderr)
            result = ingest(args.db, args.manifest, chunking=Chunking(args.pdf_chunk_size, args.pdf_chunk_overlap))
        elif args.action == "inspect":
            result = inspect_index(args.db)
        else:
            result = search(args.db, args.query, args.role, limit=args.limit, include_archived=args.include_archived)
    except IngestionError as error:
        print(json.dumps({"error": str(error), "failed_sources": error.failures}, indent=2), file=sys.stderr)
        return 1
    except (OSError, ValueError, RuntimeError, sqlite3.Error) as error:
        print(f"Repository error: {error}", file=sys.stderr)
        return 1

    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
