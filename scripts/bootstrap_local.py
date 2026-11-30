"""Prepare the local Assembly web workspace for development."""

from __future__ import annotations

import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import venv
from collections.abc import Sequence
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FRONTEND = ROOT / "frontend"
VENV_DIR = ROOT / ".venv"
STATE_FILE = VENV_DIR / ".assembly-bootstrap-state.json"

PYTHON_REQUIREMENTS = ROOT / "requirements.txt"
FRONTEND_PACKAGE = FRONTEND / "package.json"
FRONTEND_LOCK = FRONTEND / "package-lock.json"


class BootstrapError(RuntimeError):
    """Raised when local setup cannot be completed."""


def log(message: str) -> None:
    print(f"[Assembly setup] {message}", flush=True)


def run(
    command: Sequence[str],
    *,
    cwd: Path = ROOT,
    env: dict[str, str] | None = None,
) -> None:
    log(f"Running: {' '.join(command)}")
    try:
        subprocess.run(
            list(command),
            cwd=cwd,
            env=env,
            check=True,
        )
    except subprocess.CalledProcessError as exc:
        raise BootstrapError(
            f"Command failed with exit code {exc.returncode}: "
            f"{' '.join(command)}"
        ) from exc
    except OSError as exc:
        raise BootstrapError(f"Could not run command: {exc}") from exc


def check_prerequisites() -> None:
    if sys.version_info < (3, 11):  # noqa: UP036 - bootstrap must reject unsupported interpreters.
        raise BootstrapError(
            "Python 3.11 or newer is required. "
            f"Current version: {platform.python_version()}"
        )

    node = shutil.which("node")
    npm = shutil.which("npm") or shutil.which("npm.cmd")

    if not node:
        raise BootstrapError(
            "Node.js was not found. Install Node.js 20 or newer "
            "and reopen your terminal."
        )

    if not npm:
        raise BootstrapError(
            "npm was not found. Install Node.js with npm included."
        )

    try:
        node_result = subprocess.run(
            [node, "--version"],
            capture_output=True,
            text=True,
            check=True,
        )
        version_text = node_result.stdout.strip().lstrip("v")
        major_text, minor_text = version_text.split(".")[:2]
        node_version = (int(major_text), int(minor_text))
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        raise BootstrapError(f"Could not determine Node.js version: {exc}") from exc

    if node_version < (20, 9):
        raise BootstrapError(
            "Node.js 20.9.0 or newer is required. "
            f"Found: {node_result.stdout.strip()}"
        )

    log(f"Python {platform.python_version()} detected.")
    log(f"Node.js {node_result.stdout.strip()} detected.")
    log("npm detected.")


def python_executable() -> Path:
    if os.name == "nt":
        return VENV_DIR / "Scripts" / "python.exe"
    return VENV_DIR / "bin" / "python"


def ensure_venv() -> Path:
    executable = python_executable()

    if not executable.exists():
        log("Creating project virtual environment (.venv)...")
        try:
            venv.EnvBuilder(with_pip=True).create(VENV_DIR)
        except (OSError, subprocess.CalledProcessError) as exc:
            raise BootstrapError(f"Could not create .venv: {exc}") from exc

    if not executable.exists():
        raise BootstrapError(
            "Virtual environment creation failed: Python executable is missing."
        )

    return executable


def fingerprint(paths: Sequence[Path]) -> str:
    digest = hashlib.sha256()

    for path in paths:
        if not path.is_file():
            raise BootstrapError(f"Required dependency file is missing: {path}")

        digest.update(path.name.encode("utf-8"))
        digest.update(path.read_bytes())

    return digest.hexdigest()


def read_state() -> dict[str, str]:
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return {
                str(key): str(value)
                for key, value in data.items()
            }
    except (OSError, json.JSONDecodeError):
        pass

    return {}


def write_state(state: dict[str, str]) -> None:
    temporary = STATE_FILE.with_suffix(".tmp")

    try:
        temporary.write_text(
            json.dumps(state, indent=2),
            encoding="utf-8",
        )
        temporary.replace(STATE_FILE)
    except OSError as exc:
        raise BootstrapError(
            f"Could not save dependency state: {exc}"
        ) from exc


def install_python_dependencies(python: Path) -> None:
    current_hash = fingerprint([PYTHON_REQUIREMENTS])
    state = read_state()

    if state.get("python_requirements") == current_hash:
        log("Python dependency manifest unchanged; skipping installation.")
        return

    log("Installing Python application dependencies...")
    run(
        [
            str(python),
            "-m",
            "pip",
            "install",
            "-r",
            str(PYTHON_REQUIREMENTS),
        ]
    )

    state["python_requirements"] = current_hash
    write_state(state)


def run_npm(arguments: Sequence[str]) -> None:
    if not shutil.which("npm") and not shutil.which("npm.cmd"):
        raise BootstrapError("npm could not be located.")

    if os.name == "nt":
        command = ["cmd.exe", "/d", "/c", "npm", *arguments]
    else:
        npm = shutil.which("npm")
        if not npm:
            raise BootstrapError("npm could not be located.")
        command = [npm, *arguments]

    env = os.environ.copy()

    for key_name in (
        "GEMINI_API_KEY",
        "GROQ_API_KEY",
        "CEREBRAS_API_KEY",
        "OPENROUTER_API_KEY",
        "HUGGINGFACE_API_KEY",
        "TAVILY_API_KEY",
        "MISTRAL_API_KEY",
        "NVIDIA_API_KEY",
    ):
        env.pop(key_name, None)

    run(command, cwd=FRONTEND, env=env)


def install_frontend_dependencies() -> None:
    current_hash = fingerprint([FRONTEND_PACKAGE, FRONTEND_LOCK])
    state = read_state()

    if (
        state.get("frontend_dependencies") == current_hash
        and (FRONTEND / "node_modules").is_dir()
    ):
        log("Frontend dependency manifests unchanged; skipping installation.")
        return

    log("Installing frontend dependencies with npm ci...")
    run_npm(["ci", "--legacy-peer-deps"])

    state["frontend_dependencies"] = current_hash
    write_state(state)


def run_migrations(python: Path) -> None:
    log("Applying local database migrations...")

    env = os.environ.copy()
    env["APP_MODE"] = "dev"
    env["APP_ENV"] = "development"

    run(
        [str(python), "-m", "alembic", "upgrade", "head"],
        env=env,
    )


def main() -> int:
    try:
        log("Checking prerequisites...")
        check_prerequisites()

        python = ensure_venv()
        install_python_dependencies(python)
        install_frontend_dependencies()
        run_migrations(python)

        log("Local setup completed successfully.")
        return 0

    except BootstrapError as exc:
        print(f"\nERROR: {exc}", file=sys.stderr, flush=True)
        print(
            "Setup did not complete. Fix the issue above and run the launcher again.",
            file=sys.stderr,
            flush=True,
        )
        return 1

    except KeyboardInterrupt:
        print("\nSetup interrupted by user.", file=sys.stderr, flush=True)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())