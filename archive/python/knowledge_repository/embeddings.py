from collections.abc import Iterable
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

import numpy as np
from huggingface_hub import snapshot_download, try_to_load_from_cache
from onnxruntime import InferenceSession
from tokenizers import Tokenizer


MODEL_ID = "sentence-transformers/all-MiniLM-L6-v2"
MODEL_REVISION = "1110a243fdf4706b3f48f1d95db1a4f5529b4d41"
DIMENSIONS = 384
INDEX_FORMAT = f"{MODEL_ID}@{MODEL_REVISION}:mean-l2-f32:chunks-v1"
MODEL_FILES = ("tokenizer.json", "onnx/model.onnx")


@dataclass(frozen=True)
class Chunking:
    size: int = 220
    overlap: int = 20

    def __post_init__(self):
        if not 0 <= self.overlap < self.size <= 220:
            raise ValueError("Chunk settings must satisfy 0 <= overlap < size <= 220")


def model_directory() -> Path:
    tokenizer = try_to_load_from_cache(MODEL_ID, MODEL_FILES[0], revision=MODEL_REVISION)
    if isinstance(tokenizer, str):
        cached = Path(tokenizer).parent
        if all((cached / filename).is_file() for filename in MODEL_FILES):
            return cached

    return Path(snapshot_download(MODEL_ID, revision=MODEL_REVISION, allow_patterns=list(MODEL_FILES)))


class Embedder:
    def __init__(self):
        model_dir = model_directory()
        self.tokenizer = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
        self.tokenizer.no_truncation()
        self.tokenizer.no_padding()
        self.session = InferenceSession(
            str(model_dir / "onnx/model.onnx"), providers=["CPUExecutionProvider"]
        )
        self.input_names = {item.name for item in self.session.get_inputs()}

    def split(self, text: str, chunking: Chunking = Chunking()) -> Iterable[str]:
        offsets = self.tokenizer.encode(text, add_special_tokens=False).offsets
        if len(offsets) <= chunking.size:
            yield text
            return

        for start in range(0, len(offsets), chunking.size - chunking.overlap):
            end = min(start + chunking.size, len(offsets))
            yield text[offsets[start][0]:offsets[end - 1][1]].strip()
            if end == len(offsets):
                break

    def encode(self, texts: list[str]) -> np.ndarray:
        if not texts:
            return np.empty((0, DIMENSIONS), dtype="<f4")

        batches = []
        for start in range(0, len(texts), 32):
            encoded = self.tokenizer.encode_batch(texts[start:start + 32])
            width = max(len(item.ids) for item in encoded)
            if width > 256:
                raise ValueError("Embedding input exceeds 256 tokens")

            inputs = {
                name: np.zeros((len(encoded), width), dtype=np.int64)
                for name in self.input_names
            }
            for row, item in enumerate(encoded):
                inputs["input_ids"][row, :len(item.ids)] = item.ids
                inputs["attention_mask"][row, :len(item.ids)] = 1
                if "token_type_ids" in inputs:
                    inputs["token_type_ids"][row, :len(item.ids)] = item.type_ids

            token_vectors = self.session.run(["last_hidden_state"], inputs)[0]
            mask = inputs["attention_mask"][..., None]
            means = (token_vectors * mask).sum(axis=1) / mask.sum(axis=1)
            vectors = means / np.linalg.norm(means, axis=1, keepdims=True)
            if vectors.shape != (len(encoded), DIMENSIONS) or not np.isfinite(vectors).all():
                raise ValueError("The embedding model returned invalid vectors")
            batches.append(vectors.astype("<f4"))

        return np.concatenate(batches)


@lru_cache(maxsize=1)
def get_embedder() -> Embedder:
    return Embedder()
