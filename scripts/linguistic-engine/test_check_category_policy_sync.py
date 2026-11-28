import json
import unittest

from check_category_policy_sync import validate_category_inventory


class CategoryPolicySyncTests(unittest.TestCase):
    def setUp(self):
        self.dictionary = """const DICTIONARY: Record<string, Record<string, string[]>> = {
  es: {
    animal: [],
    color: [],
    fruta: [],
  },
  en: {
    animal: [],
    color: [],
  },
};
const OPEN_CATEGORIES = {};
"""
        self.policy = """## Definiciones propuestas para las categorías españolas actuales

| Categoría |
|---|
| `animal` |
| `color` |

## Alcance real de esta política frente a las categorías del juego
"""
        self.inventory = {
            "languages": {
                "es": {"covered": ["animal", "color"], "contextual": [], "deferred": ["fruta"]},
                "en": {"covered": [], "contextual": [], "deferred": ["animal", "color"]},
            }
        }

    def test_accepts_complete_explicit_coverage(self):
        self.assertEqual(validate_category_inventory(self.dictionary, self.policy, self.inventory), [])

    def test_rejects_new_runtime_category_without_classification(self):
        source = self.dictionary.replace("    fruta: [],", "    fruta: [],\n    alimento: [],")
        errors = validate_category_inventory(source, self.policy, self.inventory)
        self.assertTrue(any("category coverage drift" in error and "alimento" in error for error in errors))

    def test_rejects_category_removed_from_runtime_but_left_in_inventory(self):
        source = self.dictionary.replace("    fruta: [],\n", "")
        errors = validate_category_inventory(source, self.policy, self.inventory)
        self.assertTrue(any("category coverage drift" in error and "fruta" in error for error in errors))

    def test_rejects_policy_table_drift(self):
        policy = self.policy.replace("| `color` |", "| `color` |\n| `fruta` |")
        errors = validate_category_inventory(self.dictionary, policy, self.inventory)
        self.assertTrue(any("policy table drift" in error for error in errors))

    def test_rejects_unclassified_language(self):
        inventory = json.loads(json.dumps(self.inventory))
        del inventory["languages"]["en"]
        errors = validate_category_inventory(self.dictionary, self.policy, inventory)
        self.assertTrue(any("Language inventory mismatch" in error for error in errors))


if __name__ == "__main__":
    unittest.main()
