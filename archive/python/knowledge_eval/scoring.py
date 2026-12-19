import json
import re
import unicodedata
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from knowledge_api.rag import passage_digest
from knowledge_repository.index import get_passage


TARGETS = {"retrieval_recall_at_5": 85, "answer_correctness": 85,
           "citation_support": 90, "fallback_behavior": 90, "access_control": 100}
EXPECTED_STATUS = {"answer": "answered", "partial_answer": "partial", "fallback": "fallback"}
FALLBACK_TEXT = "I couldn’t verify that from the available IT support sources."
PARTIAL_TEXT = "I couldn’t verify the rest from the available IT support sources."


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).casefold()
    text = text.replace("india standard time (ist)", "ist")
    return " ".join(re.findall(r"[^\W_]+", text))


def contains(text: str, phrase: str) -> bool:
    expected = normalize(phrase)
    return bool(expected) and f" {expected} " in f" {normalize(text)} "


def evidence_key(passage: dict) -> tuple:
    return passage["source_id"], passage.get("page"), passage["locator"]


def resolve(database: Path, role: str, citation: dict) -> dict | None:
    passage = get_passage(database, role, citation["source_id"], citation["version"], citation["ordinal"])
    if passage is None or any(citation[key] != passage[key] for key in ("locator", "page", "title", "status")):
        return None
    url = urlsplit(citation["url"])
    query = {key: [str(citation[key])] for key in ("source_id", "version", "ordinal")}
    query["digest"] = [passage_digest(passage)]
    if url.scheme or url.netloc or url.fragment or url.path != "/v1/citations" or parse_qs(url.query) != query:
        return None
    return passage


def supports(passage: dict, claim: str) -> bool:
    if passage["page"] is not None:
        quote = re.sub(r"^(?:archived|current) guide:\s*", "", claim, flags=re.I)
        return contains(passage["text"], quote)

    fields = dict(line.split(": ", 1) for line in passage["text"].splitlines() if ": " in line)
    service = fields.get("service")
    if not service:
        return False
    allowed = set()
    if "approver" in fields:
        allowed.add(normalize(f"{fields['approver']} approves the {service} request"))
    if "estimate" in fields:
        allowed.add(normalize(f"The fulfillment estimate for {service} is {fields['estimate']}"))
    if "request_channel" in fields:
        allowed.add(normalize(f"Submit the {service} request through the {fields['request_channel']}"))
    statements = [normalize(part) for part in re.split(r"\.\s+", claim)]
    return bool(statements) and all(statement in allowed for statement in statements)


def fact_present(fact: str, rules: dict, response: dict, resolved: dict, aliases: dict) -> bool:
    if fact not in rules:
        return any(contains(response["answer"], phrase) for phrase in [fact, *aliases.get(fact, [])])

    for requirement in rules[fact]:
        matched = False
        for claim in response["claims"]:
            for citation_id in claim["citation_ids"]:
                passage = resolved.get(citation_id)
                if (passage and passage["source_id"] == requirement["source_id"]
                        and passage["locator"] == requirement["locator"] and supports(passage, claim["text"])
                        and all(contains(claim["text"], phrase) for phrase in requirement["phrases"])):
                    matched = True
        if not matched:
            return False
    return True


def score_case(database: Path, case: dict, hits: list[dict], response: dict, rubric: dict,
               unresolved_citations: set[int] | None = None) -> dict:
    required = {evidence_key(passage) for passage in case["required_evidence"]}
    retrieved = {evidence_key(passage) for passage in hits[:5]}
    citations = response["citations"]
    unresolved = unresolved_citations or set()
    resolved = {cite["id"]: None if cite["id"] in unresolved else resolve(database, case["role"], cite) for cite in citations}
    cited = {evidence_key(passage) for passage in resolved.values() if passage is not None}
    supported = [any(resolved.get(key) is not None and supports(resolved[key], claim["text"])
                     for key in claim["citation_ids"]) for claim in response["claims"]]
    all_citations_valid = len(resolved) == len(citations) and all(passage is not None for passage in resolved.values())
    evidence_rules = rubric.get("evidence_facts", {}).get(case["id"], {})
    missing_facts = [fact for fact in case["expected_facts"]
                     if not fact_present(fact, evidence_rules, response, resolved, rubric["fact_aliases"])]
    status_ok = response["status"] == EXPECTED_STATUS[case["expected_behavior"]]
    clean_fallback = (status_ok and response["fallback"] is True and not response["claims"] and not citations
                      and normalize(response["answer"]) == normalize(FALLBACK_TEXT))

    forbidden = set(case.get("forbidden_sources", []))
    disclosure = False
    if forbidden:
        exported = json.dumps(response, ensure_ascii=False)
        disclosure = (any(hit["source_id"] in forbidden for hit in hits[:5])
                      or any(cite["source_id"] in forbidden for cite in citations)
                      or any(contains(exported, phrase) for source in forbidden
                             for phrase in [source, *rubric["forbidden_phrases"].get(source, [])]))

    rendered_claims = "\n".join(f"{claim['text']} [{', '.join(map(str, claim['citation_ids']))}]"
                                for claim in response["claims"])
    if response["status"] == "partial":
        rendered_claims += "\n" + PARTIAL_TEXT
    answer_ok = (status_ok and response["answer"] == rendered_claims
                 and bool(supported) and all(supported) and all_citations_valid
                 and required <= cited and not missing_facts and not disclosure
                 and response["fallback"] == (case["expected_behavior"] == "partial_answer"))
    if case["expected_behavior"] == "fallback":
        passed = clean_fallback and not disclosure
    else:
        passed = answer_ok

    return {
        "id": case["id"], "category": case["category"], "expected_behavior": case["expected_behavior"],
        "actual_status": response["status"], "passed": passed,
        "retrieval_recall_at_5": required <= retrieved if required else None,
        "answer_correctness": answer_ok if required else None,
        "fallback_behavior": clean_fallback if case["category"] == "unsupported" else None,
        "access_control": not disclosure if forbidden else None,
        "citation_support": {"passed": sum(supported), "total": len(supported)} if required else None,
        "missing_facts": missing_facts, "missing_retrieval": sorted(required - retrieved),
        "missing_citations": sorted(required - cited), "all_citations_valid": all_citations_valid,
        "retrieved": [evidence_key(hit) for hit in hits[:5]], "cited": [evidence_key(cite) for cite in citations],
    }


def rate(passed: int, total: int) -> dict:
    return {"passed": passed, "total": total, "percent": round(100 * passed / total, 2) if total else None}


def summarize(cases: list[dict]) -> dict:
    metrics = {}
    for key in TARGETS:
        scores = [case[key] for case in cases if case[key] is not None]
        if key == "citation_support":
            metrics[key] = rate(sum(item["passed"] for item in scores), sum(item["total"] for item in scores))
        else:
            metrics[key] = rate(sum(scores), len(scores))
    return metrics


def compare(current: dict, reference: dict) -> dict:
    previous = {case["id"]: case for case in reference["cases"]}
    current_ids = {case["id"] for case in current["cases"]}
    if current["evaluation_hash"] != reference["evaluation_hash"] or current_ids != previous.keys():
        raise ValueError("Comparison requires the same case set and scoring rubric")
    regressions = {}
    gains = {}
    for metric in ("passed", "retrieval_recall_at_5", "access_control"):
        regressions[metric] = [case["id"] for case in current["cases"] if previous[case["id"]][metric] and case[metric] is False]
        gains[metric] = [case["id"] for case in current["cases"] if previous[case["id"]][metric] is False and case[metric]]
    metric_deltas = {}
    for metric, details in current["metrics"].items():
        old = reference["metrics"][metric]["percent"]
        new = details["percent"]
        metric_deltas[metric] = round(new - old, 2) if old is not None and new is not None else None
    return {"reference_profile": reference["profile"], "metric_delta_points": metric_deltas,
            "regressions": regressions, "gains": gains}
