import hashlib
import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from hmac import compare_digest
from pathlib import Path
from urllib.parse import urlencode

from knowledge_repository.index import get_passage, related_sections, search

from .generation import FOCUSED_SYSTEM, SYSTEM, get_generator
from .guardrails import contains_instruction, unsafe_passage
from .observability import RequestTrace


FALLBACK = "I couldn’t verify that from the available IT support sources."
HISTORICAL = re.compile(r"\b(?:historical|version\s+1|previous (?:guide|version)|superseded)\b", re.I)
CURRENT = re.compile(r"\b(?:current(?:ly)?|today|now|compar\w*)\b", re.I)
INTERNAL = re.compile(r"\b(?:internal (?:queue|team|routing|response target)|response target|handoff|handing off|hand off|acknowledg\w*|assign\w* .*? queue)\b", re.I)
LIVE = re.compile(r"\b(?:in stock|inventory count|(?:actual|current|latest|live) status|status of (?:my |the )?(?:equipment )?request [A-Z]+-\d+)\b", re.I)
SPLIT_QUESTION = re.compile(r",?\s+and\s+(?=(?:how|what|where|which|when|who)\b)", re.I)
FULFILLMENT = re.compile(r"\b(?:fulfillment|turnaround)\b", re.I)
FEE_REQUEST = re.compile(r"\b(?:fees?|fines?|penalt(?:y|ies)|pricing|be charged|how much\b.*?\bcost)\b", re.I)
FEE_EVIDENCE = re.compile(r"\b(?:fees?|fines?|penalt(?:y|ies)|pricing|pric(?:e|es)|charg(?:e|es|ed))\b", re.I)
EQUIPMENT_ACTIONS = (
    re.compile(r"\b(?:recycl\w*|dispos\w*|discard\w*|get rid of)\b", re.I),
    re.compile(r"\b(?:return\w*|drop[- ]?off|hand(?:ing)? (?:it )?back)\b", re.I),
)
CATALOG_FIELDS = {
    "approver": re.compile(
        r"\b(?:who\s+(?:(?:can|must|should|will)\s+)?(?:approv\w*|authoriz\w*)|"
        r"(?:whose|which) approval|approver|approval (?:is )?required|(?:need|require) approval)\b", re.I),
    "estimate": re.compile(r"\b(?:fulfillment|estimate|how (?:long|soon)|turnaround|business days)\b", re.I),
    "request_channel": re.compile(
        r"\b(?:request channel|which (?:form|portal)|(?:where|how)\s+"
        r"(?:(?:do|can|should|could|would)\s+(?:i|we|employees?)\s+|to\s+)?"
        r"(?:request|submit|apply|order|get|obtain))\b", re.I),
}


@dataclass(frozen=True)
class RagProfile:
    system: str
    lexical_weight: float = 0.0
    cutoff: float = 0.32
    require_escalation_evidence: bool = False
    expand_queries: bool = False


PROFILES = {
    "baseline": RagProfile(SYSTEM),
    "prompt": RagProfile(FOCUSED_SYSTEM),
    "hybrid": RagProfile(FOCUSED_SYSTEM, lexical_weight=0.24, cutoff=0.28, require_escalation_evidence=True),
    "tuned": RagProfile(FOCUSED_SYSTEM, lexical_weight=0.24, cutoff=0.28,
                        require_escalation_evidence=True, expand_queries=True),
}
DEFAULT_PROFILE = "tuned"


def passage_digest(passage: dict) -> str:
    fields = ("source_id", "version", "ordinal", "page", "locator", "text")
    payload = json.dumps([passage[field] for field in fields], ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def citation(passage: dict, number: int) -> dict:
    location = {key: passage[key] for key in ("source_id", "version", "ordinal")}
    href = "/v1/citations?" + urlencode({**location, "digest": passage_digest(passage)})
    return {"id": number, "title": passage["title"], "page": passage["page"],
            "locator": passage["locator"], "status": passage["status"], **location, "url": href}


def citation_evidence(
    database: Path, role: str, source_id: str, version: int, ordinal: int, digest: str, trace: RequestTrace,
) -> dict | None:
    passage = get_passage(database, role, source_id, version, ordinal)
    if passage is None or not compare_digest(digest, passage_digest(passage)):
        return None
    if unsafe_passage(passage):
        trace.blocked_passages += 1
        return None
    return passage


def catalog_answer(question: str, passages: list[dict]) -> tuple[dict, str] | None:
    words = set(re.findall(r"\w+", question.casefold()))
    if words & {"visitor", "visitors"}:
        words.add("guest")
    fields = [field for field, pattern in CATALOG_FIELDS.items() if pattern.search(question)]
    for passage in passages:
        if passage["page"] is not None or not fields:
            continue
        record = dict(line.split(": ", 1) for line in passage["text"].splitlines() if ": " in line)
        service = record.get("service", "")
        service_words = set(re.findall(r"\w+", service.casefold())) - {"access"}
        if not service_words or not service_words <= words or not all(field in record for field in fields):
            continue

        messages = {
            "approver": f"{record.get('approver')} approves the {service.lower()} request.",
            "estimate": f"The fulfillment estimate for {service.lower()} is {record.get('estimate')}.",
            "request_channel": f"Submit the {service.lower()} request through the {record.get('request_channel')}.",
        }
        return passage, " ".join(messages[field] for field in fields)
    return None


def excerpt(passage: dict) -> str:
    if passage["page"] is not None and passage["text"].startswith(passage["locator"] + " "):
        return passage["text"].removeprefix(passage["locator"] + " ")
    return passage["text"]


def expand_query(query: str) -> str:
    # Normalize common descriptions of a recovered device or a ticket submission.
    expanded = re.sub(r"\b(?:turns? up again|shows? up again|is found again)\b", "is recovered", query, flags=re.I)
    expanded = re.sub(r"\bwhat information goes in\b", "what information should I include when I submit", expanded, flags=re.I)
    return expanded


def safe_passages(passages: list[dict], trace: RequestTrace) -> list[dict]:
    safe = [passage for passage in passages if not unsafe_passage(passage)]
    trace.blocked_passages += len(passages) - len(safe)
    return safe


def comparison_pair(passages: list[dict]) -> list[tuple[dict, str]]:
    if not passages:
        return []
    topic = passages[0]["locator"]
    current = next((passage for passage in passages if passage["locator"] == topic and passage["status"] == "current"), None)
    archived = next((passage for passage in passages if passage["locator"] == topic and passage["status"] == "archived"), None)
    if not archived or not current or current["source_id"] == archived["source_id"] or topic.startswith(("page-", "table-")):
        return []
    return [(passage, f"{passage['status'].capitalize()} guide: {excerpt(passage)}") for passage in (archived, current)]


def select_evidence(
    database: Path, query: str, role: str, profile: RagProfile, on_retrieval: Callable[[list[dict]], None] | None,
    trace: RequestTrace,
) -> tuple[list[tuple[dict, str]], str]:
    if LIVE.search(query) and not re.search(r"\b(?:how|where)\b.*\b(?:check|track|find)\b", query, re.I):
        return [], "fallback"

    historical = bool(HISTORICAL.search(query))
    compare = historical and bool(CURRENT.search(query))
    retrieval_query = expand_query(query) if profile.expand_queries else query
    if compare:
        retrieval_query = re.sub(r"\bwhat hours (?:were listed|apply)\b", "what hours is the Service Desk open",
                                 retrieval_query, flags=re.I)
    with trace.stage("retrieval"):
        hits = search(database, retrieval_query, role, limit=8, include_archived=historical,
                      lexical_weight=profile.lexical_weight)
        hits = safe_passages(hits, trace)
    if on_retrieval is not None:
        on_retrieval(hits[:5])
    if historical and not compare:
        hits = [hit for hit in hits if hit["status"] == "archived"]

    requests_fee = bool(FEE_REQUEST.search(query))
    equipment_action = next((action for action in EQUIPMENT_ACTIONS if action.search(query)), None)
    lookup = catalog_answer(query, hits) if not requests_fee and equipment_action is None else None
    if lookup:
        return [lookup], "answered"
    if FULFILLMENT.search(query):
        return [], "fallback"

    candidates = [hit for hit in hits if hit["page"] is not None and hit["score"] >= profile.cutoff]
    if equipment_action is not None:
        candidates = [hit for hit in candidates if equipment_action.search(hit["text"])]
    if requests_fee:
        candidates = [hit for hit in candidates if FEE_EVIDENCE.search(hit["text"])]
    if profile.require_escalation_evidence and re.search(r"\bescalat\w*\b", query, re.I):
        candidates = [hit for hit in candidates if re.search(r"\bescalat\w*\b", hit["text"], re.I)]
    candidates = candidates[:4]
    if not candidates:
        return [], "fallback"
    if compare:
        paired = comparison_pair(candidates)
        if paired:
            return paired, "answered"
    with trace.stage("generation"):
        choice = get_generator().select(query, candidates, system=profile.system, trace=trace)
    if choice is None:
        return [], "fallback"

    hit = candidates[choice]
    related = []
    if not hit["locator"].startswith(("page-", "table-")):
        with trace.stage("retrieval"):
            related = safe_passages(related_sections(database, role, hit["locator"], include_archived=compare), trace)
    alternatives = [other for other in related if other["source_id"] != hit["source_id"] and other["text"] != hit["text"]]
    if compare:
        paired = comparison_pair([hit, *alternatives])
        return (paired, "answered") if paired else ([(hit, excerpt(hit))], "partial")

    conflicting = [other for other in alternatives if hit["status"] == other["status"] == "current"]
    return [(item, excerpt(item)) for item in [hit, *conflicting]], "conflict" if conflicting else "answered"


def answer_question(
    database: Path, question: str, role: str, *, profile: str | None = None,
    on_retrieval: Callable[[list[dict]], None] | None = None, trace: RequestTrace | None = None,
) -> dict:
    trace = trace if trace is not None else RequestTrace()
    trace.blocked_question = contains_instruction(question)
    clauses = [] if trace.blocked_question else SPLIT_QUESTION.split(question, maxsplit=2)
    allowed = [clause for clause in clauses if not (role == "employee" and INTERNAL.search(clause))]
    selected, status = select_evidence(database, " and ".join(allowed), role, PROFILES[profile or DEFAULT_PROFILE],
                                       on_retrieval, trace) if allowed else ([], "fallback")
    if status == "answered" and len(allowed) != len(clauses):
        status = "partial"

    citations = [citation(passage, number) for number, (passage, _) in enumerate(selected, 1)]
    claims = [{"text": text, "citation_ids": [number]} for number, (_, text) in enumerate(selected, 1)]

    answer = "\n".join(f"{claim['text']} [{claim['citation_ids'][0]}]" for claim in claims)
    if status == "conflict":
        answer = "I found differing guidance in the available current sources.\n" + answer
    elif status == "fallback":
        answer = FALLBACK
    elif status == "partial":
        answer += "\nI couldn’t verify the rest from the available IT support sources."

    trace.answer_status = status
    return {"answer": answer, "status": status, "fallback": status in {"partial", "fallback"},
            "claims": claims, "citations": citations}
