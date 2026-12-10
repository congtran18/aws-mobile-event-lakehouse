"""Command line entry point for local lake batch checks, Parquet export, and reconciliation."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from mel_jobs.lake import LakeQualityError, daily_distinct_counts, export_parquet
from mel_jobs.reconcile import DEFAULT_MAX_LOSS_RATIO, ReconcileCount, find_loss


def _load_counts(path: Path) -> list[ReconcileCount]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return [
            ReconcileCount(app_id=row["app_id"], dt=row["dt"], count=row["count"]) for row in raw
        ]
    except (OSError, KeyError, TypeError, json.JSONDecodeError) as exc:
        raise LakeQualityError(f"invalid counts file {path}: {exc}") from exc


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="mel-jobs", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    counts = sub.add_parser("counts", help="print distinct events per app and UTC day")
    counts.add_argument("input", type=Path, help="JSON lines file or directory from the lake")

    export = sub.add_parser("export", help="write deduplicated, partitioned ZSTD Parquet")
    export.add_argument("input", type=Path, help="JSON lines file or directory from the lake")
    export.add_argument("output", type=Path, help="empty directory to write into")

    reconcile = sub.add_parser("reconcile", help="compare accepted vs landed counts")
    reconcile.add_argument("accepted", type=Path, help="JSON array of accepted daily counts")
    reconcile.add_argument("landed", type=Path, help="JSON array of landed distinct daily counts")
    reconcile.add_argument("--max-loss-ratio", type=float, default=DEFAULT_MAX_LOSS_RATIO)

    args = parser.parse_args(argv)
    try:
        if args.command == "counts":
            for row in daily_distinct_counts(args.input):
                print(f"{row.app_id}\t{row.dt.isoformat()}\t{row.distinct_events}")
        elif args.command == "export":
            written = export_parquet(args.input, args.output)
            print(f"wrote {written} rows to {args.output}")
        else:
            findings = find_loss(
                _load_counts(args.accepted),
                _load_counts(args.landed),
                args.max_loss_ratio,
            )
            if findings:
                for item in findings:
                    print(
                        f"{item.app_id}\t{item.dt}\taccepted={item.accepted}\t"
                        f"landed={item.landed}\tlost={item.lost}\tratio={item.loss_ratio:.4%}",
                        file=sys.stderr,
                    )
                return 2
            print("reconciliation passed: no loss above threshold")
    except (LakeQualityError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
