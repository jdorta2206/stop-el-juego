#!/usr/bin/env python3
"""Fail CI when runtime dictionary categories and linguistic policy scope drift."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any


def _matching_brace_end(source: str, opening: int) -> int:
    depth = 0
    quote: str | None = None
    escaped = False
    for index in range(opening, len(source)):
        char = source[index]
        if quote is not None:
            if escaped:
                escaped = False
            elif char == "\\\\":
                escaped = True
            elif char == quote:
                quote = None
            continue
        if char in ("\\\"", "'", "`"):
            quote = char
        elif char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return index
    raise ValueError("Unbalanced braces while parsing DICTIONARY")


def extract_dictionary_categories(source: str) -> dict[str, set[str]]:
    start = source.find("const DICTIONARY:")
    end = source.find("const OPEN_CATEGORIES", start + 1)
    if start < 0 or end < 0:
        raise ValueError("Could not locate DICTIONARY and OPEN_CATEGORIES in game.ts")
    block = source[start:end]
    locales = list(re.finditer(r"^  ([a-z]{2}):\\s*\\{", block, re.MULTILINE))
    if not locales:
        raise ValueError("No language dictionaries found")
    result: dict[str, set[str]] = {}
    for locale in locales:
        opening = block.find("{", locale.start())
        closing = _matching_brace_end(block, opening)
        chunk = block[opening + 1:closing]
        categories = set(
            (match.group(1) or match.group(2))
            for match in re.finditer(
                r'^    (?:"([^"]+)"|([A-Za-z_$][\\w$]*)):\\s*\\[',
                chunk,
                re.MULTILINE,
            )
        )
        if not categories:
            raise ValueError(f"No categories found for language {locale.group(1)}")
        result[locale.group(1)] = categories
    return result


def policy_table_categories(policy_text: str) -> set[str]:
    heading = "## Definiciones propuestas para las categorías españolas actuales"
    next_heading = "## Alcance real de esta política frente a las categorías del juego"
    start = policy_text.find(heading)
    end = policy_text.find(next_heading, start + 1)
    if start < 0 or end < 0:
        raise ValueError("Could not locate the bounded Spanish category policy section")
    section = policy_text[start:end]
    return set(re.findall(r"^\\| `([^ `]+)` \\|", section, re.MULTILINE))


def validate_category_inventory(
    dictionary_source: str, policy_text: str, inventory: dict[str, Any]
) -> list[str]:
    errors: list[str] = []
    actual = extract_dictionary_categories(dictionary_source)
    languages = inventory.get("languages")
    if not isinstance(languages, dict):
        return ["Inventory must contain a languages object"]
    if set(languages) != set(actual):
        errors.append(
            f"Language inventory mismatch: runtime={sorted(actual)}, inventory={sorted(languages)}"
        )

    for language, runtime_categories in actual.items():
        entry = languages.get(language)
        if not isinstance(entry, dict):
            errors.append(f"{language}: missing inventory entry")
            continue
        groups = [entry.get("covered", []), entry.get("contextual", []), entry.get("deferred", [])]
        if any(not isinstance(group, list) or not all(isinstance(item, str) for item in group) for group in groups):
            errors.append(f"{language}: covered/contextual/deferred must be string arrays")
            continue
        covered, contextual, deferred = (set(group) for group in groups)
        if any(len(group) != len(original) for group, original in zip((covered, contextual, deferred), groups)):
            errors.append(f"{language}: duplicate category in inventory")
        if covered & contextual or covered & deferred or contextual & deferred:
            errors.append(f"{language}: category appears in more than one coverage group")
        classified = covered | contextual | deferred
        if classified != runtime_categories:
            errors.append(
                f"{language}: category coverage drift; missing={sorted(runtime_categories - classified)}, "
                f"stale={sorted(classified - runtime_categories)}"
            )
        if not covered <= runtime_categories:
            errors.append(f"{language}: policy-covered category is absent from runtime dictionary")

    es = languages.get("es", {})
    documented = set(es.get("covered", [])) | set(es.get("contextual", []))
    table = policy_table_categories(policy_text)
    if table != documented:
        errors.append(
            f"Spanish policy table drift; table={sorted(table)}, inventory={sorted(documented)}"
        )
    return errors


def main() -> int:
    root = Path(__file__).resolve().parents[2]
    inventory_path = root / "docs/linguistic-engine/category-policy-coverage.json"
    dictionary_path = root / "artifacts/api-server/src/routes/game.ts"
    policy_path = root / "docs/linguistic-engine/CATEGORY-POLICY.md"
    try:
        inventory = json.loads(inventory_path.read_text(encoding="utf-8"))
        errors = validate_category_inventory(
            dictionary_path.read_text(encoding="utf-8"),
            policy_path.read_text(encoding="utf-8"),
            inventory,
        )
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"Category policy sync failed: {error}", file=sys.stderr)
        return 1
    if errors:
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1
    print("Category policy sync OK: every runtime dictionary category is explicitly covered or deferred.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
