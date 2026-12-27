#!/usr/bin/env python3
"""Run the host-side tests (no device or network) with a bounded worker pool."""

from __future__ import annotations

import argparse
import concurrent.futures
import pathlib
import subprocess
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
TIMEOUT_SECONDS = 900

# Start the slowest suites first so they overlap with the short ones.
SLOW_FIRST = (
    "scripts/dromart-mi86/test_enable_adb.py",
    "scripts/pf1007l-boot/test-firewall.py",
    "scripts/a33-uboot/test_data_patch.py",
    "scripts/test-frameo159k-boot.py",
    "scripts/aimor-network-adb/test-macos-redirect.py",
)


def discover_tests() -> list[str]:
    tests = set()
    for base in (ROOT / "dashboard" / "kiosk", ROOT / "scripts"):
        for path in base.rglob("*.py"):
            if path.name.startswith(("test-", "test_")):
                tests.add(path.relative_to(ROOT).as_posix())
    return sorted(tests, key=lambda test: (
        SLOW_FIRST.index(test) if test in SLOW_FIRST else len(SLOW_FIRST), test))


def run_test(test: str) -> dict:
    started = time.monotonic()
    try:
        result = subprocess.run(
            [sys.executable, test],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=TIMEOUT_SECONDS,
        )
        returncode = result.returncode
        output = result.stdout + result.stderr
    except subprocess.TimeoutExpired as exc:
        returncode = 124
        stdout = exc.stdout or ""
        stderr = exc.stderr or ""
        if isinstance(stdout, bytes):
            stdout = stdout.decode(errors="replace")
        if isinstance(stderr, bytes):
            stderr = stderr.decode(errors="replace")
        output = stdout + stderr + f"\nTIMEOUT after {TIMEOUT_SECONDS}s"
    return {
        "test": test,
        "returncode": returncode,
        "duration": time.monotonic() - started,
        "output": output,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--jobs", type=int, default=4, help="parallel test processes (default: 4)")
    args = parser.parse_args()
    if args.jobs < 1:
        parser.error("--jobs must be at least 1")

    tests = discover_tests()
    if not tests:
        print("No host tests found", file=sys.stderr)
        return 1

    wall_start = time.monotonic()
    results = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futures = {pool.submit(run_test, test): test for test in tests}
        for future in concurrent.futures.as_completed(futures):
            result = future.result()
            results[result["test"]] = result
            state = "PASS" if result["returncode"] == 0 else "FAIL"
            print(f"{state} {result['duration']:6.1f}s {result['test']}", flush=True)
    wall = time.monotonic() - wall_start

    failures = [result for result in results.values() if result["returncode"] != 0]
    if failures:
        print("\nFailed test output:")
        for result in sorted(failures, key=lambda item: item["test"]):
            print(f"\n=== {result['test']} (exit {result['returncode']}) ===")
            print(result["output"][-8000:])

    total = sum(result["duration"] for result in results.values())
    print(f"\n{len(results) - len(failures)}/{len(results)} tests passed")
    print(f"Sum of test times: {total:.1f}s")
    print(f"Wall time: {wall:.1f}s")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
