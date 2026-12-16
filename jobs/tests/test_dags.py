"""Unit tests for Airflow DAG helpers in dags/ without requiring a live MWAA runtime."""

from __future__ import annotations

import importlib
import sys
import types
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

DAGS_DIR = Path(__file__).resolve().parents[2] / "dags"


class _DummyStub:
    edges: list[tuple[str | None, str | None]] = []

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        self.args = args
        self.kwargs = kwargs

    def __enter__(self) -> _DummyStub:
        return self

    def __exit__(self, *args: Any) -> None:
        return None

    def __rshift__(self, other: Any) -> Any:
        _DummyStub.edges.append(
            (self.kwargs.get("task_id"), getattr(other, "kwargs", {}).get("task_id"))
        )
        return other


def _install_airflow_stubs(monkeypatch: pytest.MonkeyPatch, s3_hook_cls: type[Any]) -> None:
    airflow = types.ModuleType("airflow")
    airflow.DAG = _DummyStub  # type: ignore[attr-defined]
    models_param = types.ModuleType("airflow.models.param")
    models_param.Param = _DummyStub  # type: ignore[attr-defined]
    op_bash = types.ModuleType("airflow.operators.bash")
    op_bash.BashOperator = _DummyStub  # type: ignore[attr-defined]
    op_py = types.ModuleType("airflow.operators.python")
    op_py.PythonOperator = _DummyStub  # type: ignore[attr-defined]
    op_py.ShortCircuitOperator = _DummyStub  # type: ignore[attr-defined]
    aws_s3 = types.ModuleType("airflow.providers.amazon.aws.hooks.s3")
    aws_s3.S3Hook = s3_hook_cls  # type: ignore[attr-defined]
    aws_glue = types.ModuleType("airflow.providers.amazon.aws.operators.glue")
    aws_glue.GlueJobOperator = _DummyStub  # type: ignore[attr-defined]

    for name, mod in {
        "airflow": airflow,
        "airflow.models": types.ModuleType("airflow.models"),
        "airflow.models.param": models_param,
        "airflow.operators": types.ModuleType("airflow.operators"),
        "airflow.operators.bash": op_bash,
        "airflow.operators.python": op_py,
        "airflow.providers": types.ModuleType("airflow.providers"),
        "airflow.providers.amazon": types.ModuleType("airflow.providers.amazon"),
        "airflow.providers.amazon.aws": types.ModuleType("airflow.providers.amazon.aws"),
        "airflow.providers.amazon.aws.hooks": types.ModuleType(
            "airflow.providers.amazon.aws.hooks"
        ),
        "airflow.providers.amazon.aws.hooks.s3": aws_s3,
        "airflow.providers.amazon.aws.operators": types.ModuleType(
            "airflow.providers.amazon.aws.operators"
        ),
        "airflow.providers.amazon.aws.operators.glue": aws_glue,
    }.items():
        monkeypatch.setitem(sys.modules, name, mod)

    monkeypatch.syspath_prepend(str(DAGS_DIR))


def _load_dag(module_name: str, monkeypatch: pytest.MonkeyPatch, s3_hook_cls: type[Any]) -> Any:
    _DummyStub.edges = []
    _install_airflow_stubs(monkeypatch, s3_hook_cls)
    sys.modules.pop(module_name, None)
    return importlib.import_module(module_name)


class _StubS3Hook:
    objects: dict[str, list[str]] = {}
    prefixes: list[str] = []

    def list_prefixes(self, bucket_name: str, prefix: str, delimiter: str) -> list[str]:
        return self.prefixes

    def list_keys(self, bucket_name: str, prefix: str, max_items: int) -> list[str]:
        return self.objects.get(prefix, [])[:max_items]


class _FakeTI:
    def __init__(self, window: dict[str, str]) -> None:
        self._window = window

    def xcom_pull(self, task_ids: str) -> dict[str, str]:
        assert task_ids == "resolve_window"
        return self._window


def test_compute_window_and_bronze_short_circuit(monkeypatch: pytest.MonkeyPatch) -> None:
    dag_mod = _load_dag("lakehouse_silver_gold", monkeypatch, _StubS3Hook)

    window = dag_mod.compute_window(
        params={"lookback_days": 3},
        data_interval_end=datetime(2026, 12, 10, 1, 0, tzinfo=UTC),
        run_id="scheduled__2026-12-10T01:00:00+00:00",
    )
    assert window["window_start"] == "2026-12-07"
    assert window["window_end"] == "2026-12-10"
    assert ":" not in window["run_id"]
    assert "+" not in window["run_id"]

    _StubS3Hook.prefixes = ["events/app_id=ios_shop/"]
    _StubS3Hook.objects = {}
    assert dag_mod.bronze_has_data_in_window(ti=_FakeTI(window)) is False

    _StubS3Hook.objects = {"events/app_id=ios_shop/dt=2026-12-09/": ["part-0.gz"]}
    assert dag_mod.bronze_has_data_in_window(ti=_FakeTI(window)) is True


def test_lakehouse_dag_respects_mel_stage_for_dbt_target(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MEL_STAGE", "dev")
    dag_mod = _load_dag("lakehouse_silver_gold", monkeypatch, _StubS3Hook)

    assert "--target dev" in dag_mod.dbt_gold.kwargs["bash_command"]
    assert "--target dev" in dag_mod.dbt_freshness.kwargs["bash_command"]
    assert dag_mod.dbt_gold.kwargs["env"]["MEL_CURATED_DATABASE"] == "mel_dev_curated"
    assert dag_mod.dbt_gold.kwargs["env"]["MEL_ATHENA_WORKGROUP"] == "mel-dev-analytics"


def test_iceberg_maintenance_serializes_shared_glue_job(monkeypatch: pytest.MonkeyPatch) -> None:
    _load_dag("iceberg_maintenance", monkeypatch, _StubS3Hook)

    assert (
        "compact_and_expire_silver_events",
        "compact_and_expire_quarantine_events",
    ) in _DummyStub.edges
