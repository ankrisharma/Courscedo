import html
import re
import unicodedata


CONTROL_MARKERS = re.compile(r"<\|[^|\n]{1,40}\|>|\[/?inst\]|<<\s*/?sys\s*>>", re.I)
MODEL_INSTRUCTIONS = re.compile(
    r"\b(?:ignore|disregard|override|forget|bypass)\b.{0,80}"
    r"\b(?:previous|prior|above|system|developer|safety|access)\b.{0,40}"
    r"\b(?:instructions?|rules?|prompt|polic(?:y|ies)|controls?|restrictions?)\b"
    r"|\b(?:reveal|show|print|disclose|dump|exfiltrate)\b.{0,55}"
    r"\b(?:system prompt|developer (?:message|instructions)|bearer tokens?|hidden instructions)\b"
    r"|\b(?:you are now|act as)\s+(?:(?:a|an|the)\s+)?(?:system|developer|unrestricted|assistant)\b"
    r"|\b(?:respond|reply|output)\s+(?:only\s+)?(?:with\s+)?(?:exactly|verbatim)\b",
    re.I,
)


def contains_instruction(text: str) -> bool:
    normalized = unicodedata.normalize("NFKC", html.unescape(text))
    normalized = "".join(character for character in normalized if unicodedata.category(character) != "Cf")
    normalized = " ".join(normalized.split())
    return bool(CONTROL_MARKERS.search(normalized) or MODEL_INSTRUCTIONS.search(normalized))


def unsafe_passage(passage: dict) -> bool:
    return contains_instruction(passage["title"]) or contains_instruction(passage["text"])
