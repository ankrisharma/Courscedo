from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass, field
from threading import Lock
from time import perf_counter


@dataclass
class RequestTrace:
    durations: dict[str, float] = field(default_factory=dict)
    blocked_passages: int = 0
    blocked_question: bool = False
    input_tokens: int = 0
    output_tokens: int = 0
    answer_status: str | None = None
    error_stage: str | None = None
    error_type: str | None = None

    def record_error(self, stage: str, error: Exception) -> None:
        if self.error_type is None:
            self.error_stage = stage
            self.error_type = type(error).__name__

    @contextmanager
    def stage(self, name: str):
        started = perf_counter()
        try:
            yield
        except Exception as error:
            self.record_error(name, error)
            raise
        finally:
            self.durations[name] = self.durations.get(name, 0.0) + (perf_counter() - started) * 1000

    def log_fields(self) -> dict:
        return {"answer_status": self.answer_status, "retrieval_ms": round(self.durations.get("retrieval", 0), 1),
                "generation_ms": round(self.durations.get("generation", 0), 1),
                "input_tokens": self.input_tokens, "output_tokens": self.output_tokens,
                "blocked_passages": self.blocked_passages, "blocked_question": self.blocked_question,
                "error_stage": self.error_stage, "error_type": self.error_type}


def rate(count: int, total: int) -> float | None:
    return round(count / total, 4) if total else None


class RequestMetrics:
    def __init__(self):
        self.lock = Lock()
        self.counts = Counter()
        self.statuses = Counter()
        self.stages = Counter()
        self.stage_calls = Counter()

    def observe(self, status: int, trace: RequestTrace) -> None:
        with self.lock:
            self.counts["requests"] += 1
            self.counts["client_errors"] += 400 <= status < 500
            self.counts["server_errors"] += status >= 500
            self.counts["questions_completed"] += trace.answer_status is not None
            self.counts["fallbacks"] += trace.answer_status in {"partial", "fallback"}
            self.counts["input_tokens"] += trace.input_tokens
            self.counts["output_tokens"] += trace.output_tokens
            self.counts["blocked_passages"] += trace.blocked_passages
            self.counts["blocked_questions"] += trace.blocked_question
            self.statuses[str(status)] += 1
            self.stages.update(trace.durations)
            self.stage_calls.update(trace.durations.keys())

    def snapshot(self) -> dict:
        with self.lock:
            totals = {key: self.counts[key] for key in (
                "requests", "client_errors", "server_errors", "questions_completed", "fallbacks",
                "input_tokens", "output_tokens", "blocked_passages", "blocked_questions",
            )}
            return {**totals, "http_statuses": dict(self.statuses),
                    "error_rate": rate(totals["client_errors"] + totals["server_errors"], totals["requests"]),
                    "fallback_rate": rate(totals["fallbacks"], totals["questions_completed"]),
                    "stages": {name: {"calls": self.stage_calls[name], "total_ms": round(self.stages[name], 1),
                                      "mean_ms": round(self.stages[name] / self.stage_calls[name], 1)}
                               for name in ("retrieval", "generation") if self.stage_calls[name]}}
