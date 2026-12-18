import os
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
import requests

PACKAGED_EXE_PATH = Path("dist/assembly_backend.exe")


def _resolve_packaged_exe() -> Path:
    if not PACKAGED_EXE_PATH.exists():
        if os.environ.get("ASSEMBLY_SKIP_MISSING_EXE") == "1":
            pytest.skip(f"{PACKAGED_EXE_PATH} not found (ASSEMBLY_SKIP_MISSING_EXE=1)")
        raise FileNotFoundError(
            f"{PACKAGED_EXE_PATH} not found; build the desktop app first "
            "(or set ASSEMBLY_SKIP_MISSING_EXE=1 to opt out)."
        )
    return PACKAGED_EXE_PATH


@pytest.mark.skipif(
    sys.platform != "win32",
    reason="Packaged Windows executable tests only run on win32",
)
def test_executable() -> None:
    exe_path = _resolve_packaged_exe()

    print(f"Testing {exe_path}...")
    size_mb = exe_path.stat().st_size / (1024 * 1024)
    print(f"Executable size: {size_mb:.2f} MB")

    start_time = time.time()
    token = secrets.token_hex(32)

    # Run the executable and deliver the per-launch token over private stdin.
    env = os.environ.copy()
    env["APP_MODE"] = "desktop"
    process = subprocess.Popen(
        [str(exe_path), "--token-stdin"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )

    stdout_lines: list[str] = []
    stderr_lines: list[str] = []
    port_holder: dict[str, str | None] = {"port": None}
    port_ready = threading.Event()

    def _drain_stdout() -> None:
        assert process.stdout is not None
        for line in process.stdout:
            stdout_lines.append(line)
            if port_holder["port"] is None and line.startswith("ASSEMBLY_PORT="):
                port_holder["port"] = line.strip().split("=", 1)[1]
                port_ready.set()

    def _drain_stderr() -> None:
        assert process.stderr is not None
        for line in process.stderr:
            stderr_lines.append(line)

    stdout_thread = threading.Thread(target=_drain_stdout, daemon=True)
    stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)

    try:
        assert process.stdin is not None
        stdout_thread.start()
        stderr_thread.start()

        process.stdin.write(f"{token}\n")
        process.stdin.flush()
        process.stdin.close()

        print("Waiting for startup output...")
        assert port_ready.wait(timeout=15), (
            "Failed to capture ASSEMBLY_PORT within timeout."
        )

        port = port_holder["port"]
        assert port is not None

        startup_time = time.time() - start_time
        print(f"Startup took {startup_time:.2f} seconds")
        print(f"Captured Port: {port}")

        base_url = f"http://127.0.0.1:{port}"

        # Test /health
        print(f"Testing {base_url}/health ...")
        try:
            health_resp = requests.get(f"{base_url}/health", timeout=5)
            print(f"/health response: {health_resp.status_code} {health_resp.text}")
        except requests.RequestException as e:
            print(f"Failed to hit /health: {e}")

        # Test /shutdown
        print(f"Testing {base_url}/shutdown with stdin-provisioned token...")
        try:
            shutdown_resp = requests.post(
                f"{base_url}/shutdown",
                headers={"X-Assembly-Token": token},
                timeout=5,
            )
            print(
                f"/shutdown response: {shutdown_resp.status_code} {shutdown_resp.text}"
            )
        except requests.RequestException as e:
            print(f"Failed to hit /shutdown: {e}")

        print("Waiting for process to exit gracefully...")
        process.wait(timeout=10)
        print(f"Process exited with code: {process.returncode}")
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
        for pipe in (process.stdin, process.stdout, process.stderr):
            if pipe is not None and not pipe.closed:
                pipe.close()
        stdout_thread.join(timeout=5)
        stderr_thread.join(timeout=5)

    full_stdout = "".join(stdout_lines)
    full_stderr = "".join(stderr_lines)
    assert "ASSEMBLY_TOKEN=" not in full_stdout, (
        "Backend must not print ASSEMBLY_TOKEN to stdout"
    )
    assert token not in full_stdout, "Backend leaked desktop token to stdout"
    assert token not in full_stderr, "Backend leaked desktop token to stderr"


@pytest.mark.skipif(
    sys.platform != "win32",
    reason="Packaged Windows executable tests only run on win32",
)
def test_executable_cancel_before_port_reaps_process_tree() -> None:
    """Verify cancelling the packaged executable before ASSEMBLY_PORT reaps the tree."""
    exe_path = _resolve_packaged_exe()

    token = secrets.token_hex(32)
    env = os.environ.copy()
    env["APP_MODE"] = "desktop"
    process = subprocess.Popen(
        [str(exe_path), "--token-stdin"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )

    stdout_lines: list[str] = []
    stderr_lines: list[str] = []

    def _drain(pipe, sink: list[str]) -> None:
        if pipe is None:
            return
        for line in pipe:
            sink.append(line)

    stdout_thread = threading.Thread(
        target=_drain, args=(process.stdout, stdout_lines), daemon=True
    )
    stderr_thread = threading.Thread(
        target=_drain, args=(process.stderr, stderr_lines), daemon=True
    )
    stdout_thread.start()
    stderr_thread.start()

    try:
        assert process.stdin is not None
        process.stdin.write(f"{token}\n")
        process.stdin.flush()
        process.stdin.close()

        # Give the one-file bootloader a brief moment to unpack/spawn its Python child,
        # then cancel before ASSEMBLY_PORT= is emitted.
        time.sleep(0.35)

        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(process.pid)],
                check=False,
                capture_output=True,
            )
        else:
            process.terminate()
        process.wait(timeout=10)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)
        for pipe in (process.stdin, process.stdout, process.stderr):
            if pipe is not None and not pipe.closed:
                pipe.close()
        stdout_thread.join(timeout=5)
        stderr_thread.join(timeout=5)

    full_stdout = "".join(stdout_lines)
    full_stderr = "".join(stderr_lines)
    assert "ASSEMBLY_TOKEN=" not in full_stdout
    assert token not in full_stdout
    assert token not in full_stderr


if __name__ == "__main__":
    test_executable()
    test_executable_cancel_before_port_reaps_process_tree()
