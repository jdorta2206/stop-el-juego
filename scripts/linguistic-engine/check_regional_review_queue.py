#!/usr/bin/env python3
"""Fail closed if the regional research queue can be mistaken for approved runtime data."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any


def validate_queue(queue: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    if queue.get("schemaVersion") != 1:
        errors.append("schemaVersion must be 1")
    if queue.get("status") != "research-only":
        errors.append("status must remain research-only")
    rules = queue.get("rules")
    if not isinstance(rules, dict):
        return errors + ["rules must be an object"]
    for key in ("localeIsProvenanceOnly", "unknownDoesNotScore"):
        if rules.get(key) is not True:
            errors.append(f"rules.{key} must be true")
    for key in ("lexicalApprovalRequired", "categoryApprovalRequired", "sourceLicenseCleared", "runtimeImportAllowed"):
        if rules.get(key) is not False:
            errors.append(f"rules.{key} must remain false")

    candidates = queue.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        return errors + ["candidates must be a non-empty array"]

    seen: set[str] = set()
    required = ("form", "inventoryLocale", "inventoryCase", "source", "documentedSenses",
                "lexicalApproval", "categoryApproval", "licenseStatus", "reviewStatus", "nextAction")
    for index, candidate in enumerate(candidates):
        prefix = f"candidates[{index}]"
        if not isinstance(candidate, dict):
            errors.append(f"{prefix} must be an object")
            continue
        for key in required:
            if key not in candidate:
                errors.append(f"{prefix}.{key} is required")
        form = candidate.get("form")
        if not isinstance(form, str) or not form.strip():
            errors.append(f"{prefix}.form must be a non-empty string")
        else:
            normalized = form.casefold()
            if normalized in seen:
                errors.append(f"{prefix}.form duplicates another candidate")
            seen.add(normalized)
        for key in ("lexicalApproval", "categoryApproval"):
            if candidate.get(key) is not False:
                errors.append(f"{prefix}.{key} must remain false")
        source = candidate.get("source")
        if not isinstance(source, dict) or not isinstance(source.get("url"), str) or not source["url"].startswith("https://"):
            errors.append(f"{prefix}.source.url must be an HTTPS URL")
        senses = candidate.get("documentedSenses")
        if not isinstance(senses, list) or not senses:
            errors.append(f"{prefix}.documentedSenses must be a non-empty array")
        elif any(not isinstance(sense, dict) or not isinstance(sense.get("summary"), str) or not sense["summary"].strip() for sense in senses):
            errors.append(f"{prefix}.documentedSenses entries need a non-empty summary")
        if not isinstance(candidate.get("licenseStatus"), str) or not candidate["licenseStatus"].strip():
            errors.append(f"{prefix}.licenseStatus must explain the licensing state")
        if not isinstance(candidate.get("nextAction"), str) or not candidate["nextAction"].strip():
            errors.append(f"{prefix}.nextAction must be non-empty")
    return errors


def main() -> int:
    root = Path(__file__).resolve().parents[2]
    path = root / "docs/linguistic-engine/regional-review-queue.json"
    try:
        queue = json.loads(path.read_text(encoding="utf-8"))
        errors = validate_queue(queue)
    except (OSError, json.JSONDecodeError) as error:
        print(f"Regional review queue validation failed: {error}", file=sys.stderr)
        return 1
    if errors:
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1
    print("Regional review queue OK: research-only; no lexical/category approval or runtime import.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
