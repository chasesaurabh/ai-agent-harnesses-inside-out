"""Bracket a local Qwen study with the NVIDIA board's cumulative energy counter.

Tested with Windows x64, NVIDIA NVML and Python 3.11 (standard library only).
The model server must already be listening. Run from the companion root.
"""
import argparse
import ctypes
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import subprocess
import sys
import time


def moment():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def checked(code, operation):
    if code != 0:
        raise RuntimeError(f"{operation} failed with NVML status {code}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trace", required=True, type=Path)
    parser.add_argument("--measurement", required=True, type=Path)
    parser.add_argument("--device", type=int, default=0)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--reference-seconds", type=float, default=15)
    args = parser.parse_args()
    if (not 1 <= args.repeats <= 30 or not math.isfinite(args.reference_seconds)
            or not 1 <= args.reference_seconds <= 300 or args.device < 0):
        parser.error("Invalid repeat count, reference duration or device index.")
    if args.trace.resolve() == args.measurement.resolve() or args.trace.exists() or args.measurement.exists():
        parser.error("Choose distinct, new output files.")
    nvml = ctypes.CDLL("nvml.dll")
    checked(nvml.nvmlInit_v2(), "initialize")
    try:
        handle = ctypes.c_void_p()
        checked(nvml.nvmlDeviceGetHandleByIndex_v2(args.device, ctypes.byref(handle)), "select device")
        name = ctypes.create_string_buffer(96)
        checked(nvml.nvmlDeviceGetName(handle, name, len(name)), "device name")

        def sample():
            energy = ctypes.c_ulonglong()
            checked(nvml.nvmlDeviceGetTotalEnergyConsumption(handle, ctypes.byref(energy)), "energy counter")
            return {"utc": moment(), "counterMillisJoules": energy.value, "clockNs": time.monotonic_ns()}

        def interval(start, end):
            elapsed = (end["clockNs"] - start["clockNs"]) / 1e9
            delta = end["counterMillisJoules"] - start["counterMillisJoules"]
            if elapsed <= 0 or delta < 0:
                raise RuntimeError("Invalid measurement interval or GPU counter reset.")
            return {"startUtc": start["utc"], "endUtc": end["utc"], "startMilliJoules": start["counterMillisJoules"],
                    "endMilliJoules": end["counterMillisJoules"], "elapsedSeconds": elapsed,
                    "boardWh": delta / 3_600_000, "meanBoardWatts": delta / (1000 * elapsed)}

        reference_start = sample()
        time.sleep(args.reference_seconds)
        reference = interval(reference_start, sample())
        start = sample()
        result = subprocess.run(["node", "providers/cli.ts", "live", "qwen", "Qwen/Qwen3-4B",
                                 "--mcp", "--stage-scoped", "--repeats", str(args.repeats), "--out", str(args.trace)])
        measured = interval(start, sample())
        if result.returncode not in (0, 2):
            raise RuntimeError(f"Study failed to produce a complete batch, status {result.returncode}")
        batch = json.loads(args.trace.read_text(encoding="utf-8"))
        successes = sum(record["trial"]["complete"] for record in batch["runs"])
        record = {"method": "NVML cumulative whole-board energy counter", "device": name.value.decode(),
                  "deviceIndex": args.device, "traceFile": args.trace.name, "preRunReference": reference,
                  "runWindow": measured, "attempts": len(batch["runs"]), "successfulTasks": successes,
                  "boardWhPerSuccessfulTask": measured["boardWh"] / successes if successes else None}
        with args.measurement.open("x", encoding="utf-8") as output:
            json.dump(record, output, indent=2)
            output.write("\n")
        print(json.dumps(record, indent=2))
        return result.returncode
    finally:
        nvml.nvmlShutdown()


if __name__ == "__main__":
    sys.exit(main())
