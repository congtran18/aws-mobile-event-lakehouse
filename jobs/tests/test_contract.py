"""Keeps the Python column list in step with the TypeScript lake contract.

`packages/event-contract/src/lake.ts` is the single source of the lake layout. This test
reads that file and fails if the Python copy in `mel_jobs.lake` drifts from it. It needs the
repository checkout, which CI always has.
"""

from __future__ import annotations

import re
from pathlib import Path

from mel_jobs.lake import LAKE_JSON_COLUMNS

LAKE_TS = Path(__file__).resolve().parents[2] / "packages" / "event-contract" / "src" / "lake.ts"

# TypeScript type in lake.ts -> type the JSON reader needs. `properties` is read as JSON and
# converted to MAP(VARCHAR, VARCHAR) on export.
TS_TO_JSON_READ = {
    "int": "INTEGER",
    "string": "VARCHAR",
    "map<string,string>": "JSON",
}

ENTRY = re.compile(r"\{\s*name:\s*'(\w+)',\s*type:\s*'([^']+)'\s*\}")


def test_lake_json_columns_match_the_typescript_contract() -> None:
    entries = ENTRY.findall(LAKE_TS.read_text(encoding="utf-8"))
    assert entries, "no column entries parsed from lake.ts; the file layout changed"

    expected = {name: TS_TO_JSON_READ[kind] for name, kind in entries}
    # app_id is a partition key, so lake.ts lists it outside LAKE_COLUMNS.
    expected["app_id"] = "VARCHAR"

    assert expected == LAKE_JSON_COLUMNS
