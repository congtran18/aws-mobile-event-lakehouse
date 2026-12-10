"""Load the shared lake schema contract from packages/event-contract."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class LakeColumn:
    name: str
    lake_type: str


@dataclass(frozen=True)
class LakeSchemaContract:
    schema_version: int
    partition_keys: tuple[str, ...]
    required_fields: tuple[str, ...]
    columns: tuple[LakeColumn, ...]
    bronze_json_columns: tuple[LakeColumn, ...]


def _find_contract_path() -> Path:
    override = os.environ.get("MEL_LAKE_SCHEMA_PATH")
    if override:
        path = Path(override)
        if path.is_file():
            return path
        raise FileNotFoundError(f"MEL_LAKE_SCHEMA_PATH does not exist: {path}")

    current = Path(__file__).resolve()
    for parent in current.parents:
        candidate = parent / "packages" / "event-contract" / "lake-schema.json"
        if candidate.is_file():
            return candidate
        sibling = parent / "lake-schema.json"
        if sibling.is_file():
            return sibling
    raise FileNotFoundError("could not locate packages/event-contract/lake-schema.json")


def load_lake_schema(path: Path | None = None) -> LakeSchemaContract:
    """Read the shared lake schema contract so Python jobs cannot drift from TypeScript."""
    target = path if path is not None else _find_contract_path()
    payload = json.loads(target.read_text(encoding="utf-8"))
    return LakeSchemaContract(
        schema_version=int(payload["schemaVersion"]),
        partition_keys=tuple(payload["partitionKeys"]),
        required_fields=tuple(payload["requiredFields"]),
        columns=tuple(LakeColumn(c["name"], c["type"]) for c in payload["columns"]),
        bronze_json_columns=tuple(
            LakeColumn(c["name"], c["type"]) for c in payload["bronzeJsonColumns"]
        ),
    )
