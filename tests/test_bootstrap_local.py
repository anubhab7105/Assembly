"""Unit tests for the local Assembly bootstrap script."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import SimpleNamespace

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "bootstrap_local.py"
SPEC = importlib.util.spec_from_file_location("assembly_bootstrap", SCRIPT)
assert SPEC is not None and SPEC.loader is not None

bootstrap = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bootstrap)


def test_prerequisites_accept_supported_versions(monkeypatch):
    monkeypatch.setattr(bootstrap.shutil, "which", lambda name: f"/fake/{name}")
    monkeypatch.setattr(
        bootstrap.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(stdout="v22.1.0"),
    )

    bootstrap.check_prerequisites()


def test_prerequisites_reject_old_node(monkeypatch):
    monkeypatch.setattr(bootstrap.shutil, "which", lambda name: f"/fake/{name}")
    monkeypatch.setattr(
        bootstrap.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(stdout="v18.0.0"),
    )

    with pytest.raises(bootstrap.BootstrapError, match="Node.js 20"):
        bootstrap.check_prerequisites()


def test_python_dependencies_refresh_when_requirements_change(monkeypatch, tmp_path):
    requirements = tmp_path / "requirements.txt"
    requirements.write_text("fastapi==1.0\n", encoding="utf-8")

    monkeypatch.setattr(bootstrap, "PYTHON_REQUIREMENTS", requirements)
    monkeypatch.setattr(bootstrap, "STATE_FILE", tmp_path / "state.json")

    calls = []
    monkeypatch.setattr(
        bootstrap, "run", lambda command, **kwargs: calls.append(command)
    )

    python = tmp_path / "python"
    bootstrap.install_python_dependencies(python)
    assert len(calls) == 1

    bootstrap.install_python_dependencies(python)
    assert len(calls) == 1

    requirements.write_text("fastapi==2.0\n", encoding="utf-8")
    bootstrap.install_python_dependencies(python)
    assert len(calls) == 2


def test_frontend_dependencies_refresh_when_lockfile_changes(monkeypatch, tmp_path):
    frontend = tmp_path / "frontend"
    frontend.mkdir()

    package = frontend / "package.json"
    lockfile = frontend / "package-lock.json"

    package.write_text('{"name":"test"}', encoding="utf-8")
    lockfile.write_text('{"lockfileVersion":3}', encoding="utf-8")

    monkeypatch.setattr(bootstrap, "FRONTEND", frontend)
    monkeypatch.setattr(bootstrap, "FRONTEND_PACKAGE", package)
    monkeypatch.setattr(bootstrap, "FRONTEND_LOCK", lockfile)
    monkeypatch.setattr(bootstrap, "STATE_FILE", tmp_path / "state.json")

    calls = []
    monkeypatch.setattr(bootstrap, "run_npm", lambda args: calls.append(args))

    bootstrap.install_frontend_dependencies()
    assert calls == [["ci", "--legacy-peer-deps"]]

    (frontend / "node_modules").mkdir()
    bootstrap.install_frontend_dependencies()
    assert len(calls) == 1

    lockfile.write_text('{"lockfileVersion":4}', encoding="utf-8")
    bootstrap.install_frontend_dependencies()
    assert len(calls) == 2


def test_migration_failure_is_not_silently_ignored(monkeypatch):
    def fail_run(command, **kwargs):
        raise bootstrap.BootstrapError("migration failed")

    monkeypatch.setattr(bootstrap, "run", fail_run)

    with pytest.raises(bootstrap.BootstrapError, match="migration failed"):
        bootstrap.run_migrations(Path("python"))


def test_run_npm_excludes_provider_credentials(monkeypatch):
    credentials = (
        "GEMINI_API_KEY",
        "GROQ_API_KEY",
        "CEREBRAS_API_KEY",
        "OPENROUTER_API_KEY",
        "HUGGINGFACE_API_KEY",
        "TAVILY_API_KEY",
        "MISTRAL_API_KEY",
        "NVIDIA_API_KEY",
    )

    for key in credentials:
        monkeypatch.setenv(key, "test-secret")

    monkeypatch.setenv("CUSTOM_INSTALL_SETTING", "preserved")
    monkeypatch.setattr(bootstrap.shutil, "which", lambda name: f"/fake/{name}")

    captured = {}
    monkeypatch.setattr(
        bootstrap,
        "run",
        lambda command, **kwargs: captured.update(kwargs),
    )

    bootstrap.run_npm(["ci", "--legacy-peer-deps"])

    env = captured["env"]

    for key in credentials:
        assert key not in env

    assert env["CUSTOM_INSTALL_SETTING"] == "preserved"
    assert env["PATH"] == bootstrap.os.environ["PATH"]
