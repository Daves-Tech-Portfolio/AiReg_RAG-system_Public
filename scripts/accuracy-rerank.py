"""Offline cross-encoder experiment over the existing hybrid/RRF candidate list."""
import argparse
import hashlib
import json
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


def identity(row):
    return row["version"], row["provision"]


def assemble(rows, available):
    data = json.loads(Path(__file__).with_name("accuracy-links.json").read_text())
    by_id = {identity(row): row for row in available}
    seen, selected, remaining = set(), [], 8000
    for row in rows:
        related = data["links"].get(row["provision"], []) if row["version"] == data["edition"] else []
        group = [row, *(by_id.get((row["version"], target)) for _, target in related)]
        for item in filter(None, group):
            size = len(json.dumps(item, ensure_ascii=False, separators=(",", ":")).encode())
            if identity(item) in seen or size > remaining:
                continue
            remaining -= size
            seen.add(identity(item))
            selected.append(item)
            if len(selected) == 5:
                return selected
    return selected


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def run(source, model, tokenizer, variant):
    session_options = ort.SessionOptions()
    session_options.intra_op_num_threads = 2
    session = ort.InferenceSession(str(model), sess_options=session_options,
                                   providers=["CPUExecutionProvider"])
    input_names = {item.name for item in session.get_inputs()}
    encoder = Tokenizer.from_file(str(tokenizer))
    encoder.enable_truncation(max_length=512)
    encoder.enable_padding()
    provenance = {
        file.name: digest(file)
        for file in (model, tokenizer)
    }
    for line in source:
        item = json.loads(line)
        candidates = item["variants"][variant]["candidates"]
        exact = {identity(row) for row in item.get("exact", [])}
        start = time.perf_counter()
        ranked = []
        if candidates:
            encoded = encoder.encode_batch([(item["question"], row["text"]) for row in candidates])
            fields = {
                "input_ids": [pair.ids for pair in encoded],
                "attention_mask": [pair.attention_mask for pair in encoded],
                "token_type_ids": [pair.type_ids for pair in encoded],
            }
            scores = session.run(None, {
                name: np.asarray(fields[name], dtype=np.int64) for name in input_names
            })[0].reshape(-1)
            if len(scores) != len(candidates) or not np.isfinite(scores).all():
                raise ValueError("Invalid cross-encoder scores")
            ranked = sorted(zip(candidates, scores), key=lambda pair: (
                identity(pair[0]) not in exact, -float(pair[1])
            ))
        evidence = [row for row, _ in ranked][:5]
        item["variants"]["cross_encoder"] = {
            "candidates": candidates,
            "ranked": evidence,
            "assembled": assemble([row for row, _ in ranked], item.get("dependencyEvidence", [])),
            "elapsedMs": (time.perf_counter() - start) * 1000,
            "modelArtifacts": provenance,
        }
        print(json.dumps(item, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("captures", type=Path)
    parser.add_argument("model", type=Path)
    parser.add_argument("tokenizer", type=Path)
    parser.add_argument("--variant", default="exact_hybrid")
    args = parser.parse_args()
    with args.captures.open(encoding="utf-8") as source:
        run(source, args.model, args.tokenizer, args.variant)
