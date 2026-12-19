import argparse
import hashlib
import json
import sqlite3
import sys
from dataclasses import asdict
from pathlib import Path
from statistics import median
from time import perf_counter

from knowledge_api import generation
from knowledge_api.rag import DEFAULT_PROFILE, PROFILES, answer_question
from knowledge_repository import embeddings
from knowledge_repository.index import inspect_chunking, inspect_index

from .scoring import TARGETS, compare, score_case, summarize


ROOT = Path(__file__).resolve().parent.parent


def load_evaluation(split: str) -> tuple[list[dict], dict, str]:
    labels = (ROOT / "phase-1" / "evaluation" / f"{split}.json").read_bytes()
    rubric = (ROOT / "phase-4" / "rubric.json").read_bytes()
    rules = json.loads(rubric)
    fingerprint = hashlib.sha256(labels + b"\0" + rubric)
    if split == "held-out":
        addendum = (ROOT / "phase-6" / "held-out-rubric.json").read_bytes()
        rules.update(json.loads(addendum))
        fingerprint.update(b"\0" + addendum)
    return json.loads(labels), rules, fingerprint.hexdigest()


def run_cases(database: Path, labels: list[dict], profile: str):
    for case in labels:
        hits = []
        started = perf_counter()
        response = answer_question(database, case["question"], case["role"], profile=profile, on_retrieval=hits.extend)
        yield {"id": case["id"], "hits": hits, "response": response,
               "latency_ms": round((perf_counter() - started) * 1000, 1)}


def build_report(database: Path, split: str, profile: str, labels: list[dict], rubric: dict,
                 evaluation_hash: str, rows, *, through_api: bool = False) -> dict:
    results = []
    for case, row in zip(labels, rows, strict=True):
        if row["id"] != case["id"]:
            raise ValueError(f"Result order mismatch at {case['id']}")
        scored = score_case(database, case, row["hits"], row["response"], rubric, row.get("unresolved_citations"))
        scored["latency_ms"] = row["latency_ms"]
        results.append(scored)

    metrics = summarize(results)
    for key, detail in metrics.items():
        detail["target_percent"] = TARGETS[key]
        detail["met"] = 100 * detail["passed"] >= TARGETS[key] * detail["total"] if detail["total"] else None

    categories = sorted({case["category"] for case in results})
    by_category = {}
    for category in categories:
        group = [item for item in results if item["category"] == category]
        by_category[category] = {"passed_cases": sum(item["passed"] for item in group),
                                 "total_cases": len(group), "metrics": summarize(group)}

    settings = PROFILES[profile]
    return {
        "split": split, "profile": profile, "evaluation_hash": evaluation_hash,
        "transport": "authenticated_api" if through_api else "pipeline",
        "configuration": {"prompt_sha256": hashlib.sha256(settings.system.encode()).hexdigest(),
                          "lexical_weight": settings.lexical_weight, "cutoff": settings.cutoff,
                          "require_escalation_evidence": settings.require_escalation_evidence,
                          "expand_queries": settings.expand_queries,
                          "pdf_chunking": asdict(inspect_chunking(database)),
                          "embedding_model": f"{embeddings.MODEL_ID}@{embeddings.MODEL_REVISION}",
                          "generation_model": f"{generation.MODEL_ID}@{generation.REVISION}"},
        "index": inspect_index(database), "metrics": metrics, "by_category": by_category,
        "median_latency_ms": median(item["latency_ms"] for item in results), "cases": results,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Evaluate retrieval and grounded answers for the pilot.")
    parser.add_argument("--db", type=Path, default=ROOT / "data" / "knowledge.sqlite3")
    parser.add_argument("--split", choices=("development", "held-out"), default="development",
                        help="Use development for tuning. Reserve held-out for final validation.")
    parser.add_argument("--profile", choices=PROFILES, default=DEFAULT_PROFILE)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--compare", type=Path, help="Show metric deltas and case-level changes versus a saved report")
    parser.add_argument("--through-api", action="store_true", help="Exercise authenticated question and citation endpoints")
    parser.add_argument("--check-targets", action="store_true", help="Exit nonzero if a proposed target is unmet")
    parser.add_argument("--check-regressions", action="store_true", help="Exit nonzero on a regression against --compare")
    args = parser.parse_args()
    if args.check_regressions and args.compare is None:
        parser.error("--check-regressions requires --compare")

    output = args.output or ROOT / "data" / f"evaluation-{args.split}-{args.profile}.json"
    if args.compare is not None and output.resolve() == args.compare.resolve():
        parser.error("Use a different --output path to preserve the comparison report")
    try:
        reference = json.loads(args.compare.read_text(encoding="utf-8")) if args.compare else None
        labels, rubric, digest = load_evaluation(args.split)
        if reference is not None and reference["evaluation_hash"] != digest:
            raise ValueError("Comparison requires the same case set and scoring rubric")
        if args.through_api:
            from .api_runner import run_api_cases
            rows = run_api_cases(args.db, labels, args.profile)
        else:
            rows = run_cases(args.db, labels, args.profile)
        report = build_report(args.db, args.split, args.profile, labels, rubric, digest, rows,
                              through_api=args.through_api)
        if reference is not None:
            report["comparison"] = compare(report, reference)
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    except (OSError, ValueError, KeyError, RuntimeError, sqlite3.Error) as error:
        print(f"Evaluation error: {error}", file=sys.stderr)
        return 2

    print(json.dumps({"profile": args.profile, "split": args.split, "report": str(output),
                      "metrics": report["metrics"], "comparison": report.get("comparison")}, indent=2))
    regressions = report.get("comparison", {}).get("regressions", {})
    missed_targets = any(detail["met"] is not True for detail in report["metrics"].values())
    deltas = report.get("comparison", {}).get("metric_delta_points", {})
    had_regressions = any(regressions.values()) or any(delta is not None and delta < 0 for delta in deltas.values())
    if (args.check_targets and missed_targets) or (args.check_regressions and had_regressions):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
