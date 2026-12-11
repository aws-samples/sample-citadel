"""CIT-708: no fallback site builds an inference-profile id through the old 'us' default."""
import os
import pathlib

import pytest

_REPO = pathlib.Path(__file__).resolve().parents[3]
_SITES = [
    "arbiter/supervisor/index.py",
    "arbiter/fabricator/index.py",
    "arbiter/eval_judge/index.py",
    "service/agent_intake_single/config.py",
    "service/agent_intake_single/tools/extract.py",
]


def _production_python_files():
    for root in ("arbiter", "service"):
        for path in (_REPO / root).rglob("*.py"):
            parts = path.parts
            if "__tests__" in parts or "tests" in parts or "node_modules" in parts:
                continue
            if path.name.startswith("test_"):
                continue
            yield path


def test_cross_region_prefix_is_gone_from_production_code():
    offenders = [
        str(p.relative_to(_REPO))
        for p in _production_python_files()
        if "cross_region_prefix" in p.read_text(encoding="utf-8")
    ]
    assert offenders == []


@pytest.mark.parametrize("site", _SITES)
def test_each_fallback_site_builds_its_id_through_bootstrap_model_id(site):
    assert "bootstrap_model_id(" in (_REPO / site).read_text(encoding="utf-8")


def test_judge_bootstrap_default_for_unlisted_region_is_not_us(monkeypatch):
    monkeypatch.setenv("AWS_REGION", "us-gov-west-1")
    monkeypatch.delenv("MODEL_CONFIG_TABLE", raising=False)
    monkeypatch.delenv("MODEL_CATALOG_TABLE", raising=False)
    monkeypatch.setenv("EVENT_BUS_NAME", "fake-bus")
    monkeypatch.setenv("REPLAY_BUCKET_PARAM", "/citadel/eval-replay-bucket-test")
    import eval_judge.index as ej

    resolved = ej._resolve_judge_model()
    assert not resolved.model_id.startswith("us.")
    assert resolved.model_id == "global.anthropic.claude-sonnet-4-6"
