#!/usr/bin/env python3
"""Run the host-side tests (no device or network) with a bounded worker pool."""

from __future__ import annotations

import argparse
import ast
import concurrent.futures
import pathlib
import subprocess
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
TIMEOUT_SECONDS = 900
DEFAULT_SHARD_WEIGHT = 0.25

# Start the slowest suites first so they overlap with the short ones.
SLOW_FIRST = (
    "scripts/dromart-mi86/test_enable_adb.py",
    "scripts/pf1007l-boot/test-firewall.py",
    "scripts/a33-uboot/test_data_patch.py",
    "scripts/test-frameo159k-boot.py",
    "scripts/aimor-network-adb/test-macos-redirect.py",
)

# Approximate isolated durations (seconds) for balancing CI shards. Unknown
# units get DEFAULT_SHARD_WEIGHT; add or update heavy entries when tests change.
SHARD_WEIGHTS = {
    "dashboard/kiosk/test-lifecycle.py": 0.7,
    "dashboard/kiosk/test-navigation.py": 0.5,
    "scripts/a33-uboot/test_data_patch.py::GeneratedScriptTests.test_every_successful_device_or_payload_command_can_fail_closed": 16.9,
    "scripts/a33-uboot/test_data_patch.py::GeneratedScriptTests.test_generated_install_restore_and_partial_undo": 1.9,
    "scripts/a33-uboot/test_data_patch.py::GeneratedScriptTests.test_null_console_failure_never_enters_writer": 1.3,
    "scripts/a33-uboot/test_data_patch.py::GeneratedScriptTests.test_readback_mismatch_stops_before_next_range": 2.1,
    "scripts/a33-uboot/test_data_patch.py::GeneratedScriptTests.test_unknown_range_prevents_all_writes": 0.6,
    "scripts/aimor-network-adb/test-dns.py::DNSTests.test_real_udp_and_tcp_loopback": 1.1,
    "scripts/aimor-network-adb/test-macos-redirect.py::Redirect.test_bad_readback_cleans_anchor_without_resetting_states": 0.7,
    "scripts/aimor-network-adb/test-macos-redirect.py::Redirect.test_failures_never_report_success": 2.0,
    "scripts/aimor-network-adb/test-macos-redirect.py::Redirect.test_rejects_invalid_peers_before_sudo": 0.6,
    "scripts/aimor-network-adb/test-macos-redirect.py::Redirect.test_selected_frame_only_and_scoped_cleanup": 0.6,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_concurrent_changes_are_preserved_without_installing_keys": 6.0,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_failed_rollback_is_reported_and_snapshot_is_retained": 9.2,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_fingerprint_mismatch_empty_and_read_failure_stop_before_snapshot": 0.8,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_fingerprint_requires_exact_match": 0.7,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_invalid_supplied_key_and_symlink_target_fail_before_install": 2.0,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_non_root_stops_before_configuration_changes": 0.6,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_post_mutation_failures_restore_all_three_key_baselines": 36.4,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_rollback_preserves_nondefault_owner_mode_and_label": 8.7,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_rollback_restores_original_stopped_daemon": 8.5,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_snapshot_sync_failure_does_not_mutate_configuration": 5.5,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_standalone_and_busybox_base64_fallbacks": 7.6,
    "scripts/dromart-mi86/test_enable_adb.py::EnableAdbTests.test_success_from_absent_empty_and_existing_keys": 8.0,
    "scripts/dromart-mi86/test_home.py::PersistentHomeTests.test_root_and_shell_cannot_mutate": 0.6,
    "scripts/dromart-mi86/test_home.py::PersistentHomeTests.test_set_requires_system_uid_and_exact_home_filter": 0.6,
    "scripts/dromart-mi86/test_home.py::PersistentHomeTests.test_wrong_missing_or_unreadable_fingerprint_cannot_mutate": 0.7,
    "scripts/pf1007l-boot/test-firewall.py::FirewallTest.test_allowed_and_denied_packets": 2.6,
    "scripts/pf1007l-boot/test-firewall.py::FirewallTest.test_detects_and_repairs_input_body_and_precedence_changes": 6.4,
    "scripts/pf1007l-boot/test-firewall.py::FirewallTest.test_empty_adb_range_blocks_preexisting_adb": 2.5,
    "scripts/pf1007l-boot/test-firewall.py::FirewallTest.test_invalid_configuration_does_not_touch_firewall": 0.7,
    "scripts/pf1007l-boot/test-firewall.py::FirewallTest.test_missing_family_or_state_support_preserves_rules": 1.3,
    "scripts/pf1007l-boot/test-firewall.py::FirewallTest.test_old_cleanup_failure_keeps_verified_new_policy": 11.4,
    "scripts/pf1007l-boot/test-firewall.py::FirewallTest.test_replacement_and_every_activation_failure": 32.6,
    "scripts/pf1007l-boot/test-firewall.py::FirewallTest.test_rollback_delete_failure_retains_referenced_chain_and_reports": 10.2,
    "scripts/test-backup-flash.py::BackupTests.test_mock_cases": 2.0,
    "scripts/test-extract-partitions.py::ExtractTests.test_integrity_and_failures": 0.6,
    "scripts/test-frameo159k-boot.py::BuilderTests.test_adb_public_key_validation": 1.7,
    "scripts/test-frameo159k-boot.py::BuilderTests.test_archive_validation": 1.6,
    "scripts/test-frameo159k-boot.py::BuilderTests.test_key_mode_ownership_and_preserved_archive": 1.6,
    "scripts/test-frameo159k-boot.py::BuilderTests.test_production_pins_and_required_property_input": 1.8,
    "scripts/test-frameo159k-boot.py::BuilderTests.test_property_guards_fail_before_creating_output": 1.6,
    "scripts/test-frameo159k-boot.py::BuilderTests.test_split_payload_metadata_and_bidirectional_reconstruction": 1.7,
    "scripts/test-frameo159k-boot.py::BuilderTests.test_split_payload_rejects_partial_or_outside_changes": 1.7,
    "scripts/test-frameo159k-boot.py::DocumentedRecipeTests.test_recipe_install_and_undo_verify_ramdisk_before_header": 2.9,
    "scripts/test-frameo159k-boot.py::DocumentedRecipeTests.test_recipe_rejects_corrupt_payloads_and_bounds_without_writes": 2.3,
    "scripts/test-frameo159k-boot.py::DocumentedRecipeTests.test_recipe_rejects_unknown_or_short_current_image_without_writes": 3.0,
    "scripts/test-frameo159k-boot.py::DocumentedRecipeTests.test_recipe_withholds_header_after_ramdisk_failure": 4.7,
}


def discover_all_tests() -> list[str]:
    tests = set()
    for base in (ROOT / "dashboard" / "kiosk", ROOT / "scripts"):
        for path in base.rglob("*.py"):
            if path.name.startswith(("test-", "test_")):
                tests.add(path.relative_to(ROOT).as_posix())
    return sorted(tests)


def discover_tests() -> list[str]:
    return sorted(discover_all_tests(), key=lambda test: (
        SLOW_FIRST.index(test) if test in SLOW_FIRST else len(SLOW_FIRST), test))


def is_testcase_base(base: ast.expr) -> bool:
    return (
        (isinstance(base, ast.Attribute) and base.attr == "TestCase")
        or (isinstance(base, ast.Name) and base.id == "TestCase")
    )


def discover_units() -> list[dict]:
    """Return file or unittest-method units for sharding."""
    units = []
    for test in discover_all_tests():
        tree = ast.parse((ROOT / test).read_text(encoding="utf-8"))
        methods = []
        for node in tree.body:
            if isinstance(node, ast.ClassDef) and any(is_testcase_base(b) for b in node.bases):
                for item in node.body:
                    if isinstance(item, ast.FunctionDef) and item.name.startswith("test"):
                        methods.append({
                            "test": test,
                            "selector": f"{node.name}.{item.name}",
                            "label": f"{test}::{node.name}.{item.name}",
                        })
        if methods:
            units.extend(methods)
        else:
            units.append({"test": test, "selector": None, "label": test})
    return units


def unit_weight(unit: dict) -> float:
    return SHARD_WEIGHTS.get(unit["label"], SHARD_WEIGHTS.get(unit["test"], DEFAULT_SHARD_WEIGHT))


def assign_shards(units: list[dict], count: int) -> list[list[dict]]:
    shards = [[] for _ in range(count)]
    loads = [0.0] * count
    for unit in sorted(units, key=lambda item: (-unit_weight(item), item["label"])):
        index = min(range(count), key=lambda item: (loads[item], item))
        shards[index].append(unit)
        loads[index] += unit_weight(unit)
    for shard in shards:
        shard.sort(key=lambda item: item["label"])
    return shards


def parse_shard(value: str) -> tuple[int, int]:
    try:
        index_text, count_text = value.split("/", 1)
        index, count = int(index_text), int(count_text)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("--shard must be INDEX/COUNT, e.g. 0/12") from exc
    if count < 1 or not 0 <= index < count:
        raise argparse.ArgumentTypeError("--shard index must be 0 <= index < count")
    return index, count


def run_unit(unit: dict) -> dict:
    started = time.monotonic()
    command = [sys.executable, unit["test"]]
    if unit["selector"]:
        command.append(unit["selector"])
    try:
        result = subprocess.run(
            command,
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
        "test": unit["label"],
        "returncode": returncode,
        "duration": time.monotonic() - started,
        "output": output,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--jobs", type=int, default=None,
                        help="parallel test processes (default: 4, or 1 with --shard)")
    parser.add_argument("--shard", type=parse_shard, metavar="INDEX/COUNT",
                        help="run one balanced shard of unittest methods and test scripts")
    args = parser.parse_args()
    jobs = args.jobs if args.jobs is not None else (1 if args.shard else 4)
    if jobs < 1:
        parser.error("--jobs must be at least 1")

    if args.shard:
        index, count = args.shard
        all_units = discover_units()
        units = assign_shards(all_units, count)[index]
        print(f"Shard {index + 1}/{count}: {len(units)} of {len(all_units)} units", flush=True)
    else:
        units = [
            {"test": test, "selector": None, "label": test}
            for test in discover_tests()
        ]
    if not units:
        print("No host tests found", file=sys.stderr)
        return 1

    wall_start = time.monotonic()
    results = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
        futures = {pool.submit(run_unit, unit): unit for unit in units}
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
