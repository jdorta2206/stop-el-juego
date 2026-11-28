import copy
import unittest

from check_regional_review_queue import validate_queue


class RegionalReviewQueueTests(unittest.TestCase):
    def setUp(self):
        self.queue = {
            "schemaVersion": 1,
            "status": "research-only",
            "rules": {
                "localeIsProvenanceOnly": True,
                "lexicalApprovalRequired": False,
                "categoryApprovalRequired": False,
                "sourceLicenseCleared": False,
                "runtimeImportAllowed": False,
                "unknownDoesNotScore": True,
            },
            "candidates": [{
                "form": "natilla",
                "inventoryLocale": "es-CR",
                "inventoryCase": "lowercase",
                "source": {"provider": "Example", "title": "Example dictionary", "url": "https://example.org/natilla"},
                "documentedSenses": [{"summary": "Preparación culinaria", "region": ["Costa Rica"], "partOfSpeech": ["sustantivo"], "categoryFit": "alimento"}],
                "lexicalApproval": False,
                "categoryApproval": False,
                "licenseStatus": "rights reserved; runtime reuse not cleared",
                "reviewStatus": "needs-human-review",
                "nextAction": "Find a compatible source",
            }],
        }

    def test_accepts_research_only_queue(self):
        self.assertEqual(validate_queue(self.queue), [])

    def test_rejects_runtime_import_enablement(self):
        queue = copy.deepcopy(self.queue)
        queue["rules"]["runtimeImportAllowed"] = True
        self.assertTrue(any("runtimeImportAllowed" in error for error in validate_queue(queue)))

    def test_rejects_candidate_approval(self):
        queue = copy.deepcopy(self.queue)
        queue["candidates"][0]["lexicalApproval"] = True
        self.assertTrue(any("lexicalApproval" in error for error in validate_queue(queue)))

    def test_rejects_duplicate_forms_case_insensitively(self):
        queue = copy.deepcopy(self.queue)
        queue["candidates"].append(copy.deepcopy(queue["candidates"][0]))
        self.assertTrue(any("duplicates" in error for error in validate_queue(queue)))

    def test_rejects_non_https_source(self):
        queue = copy.deepcopy(self.queue)
        queue["candidates"][0]["source"]["url"] = "http://example.org/natilla"
        self.assertTrue(any("HTTPS" in error for error in validate_queue(queue)))

    def test_rejects_missing_region_or_part_of_speech(self):
        queue = copy.deepcopy(self.queue)
        queue["candidates"][0]["documentedSenses"][0]["region"] = []
        self.assertTrue(any(".region" in error for error in validate_queue(queue)))

    def test_rejects_missing_category_fit(self):
        queue = copy.deepcopy(self.queue)
        del queue["candidates"][0]["documentedSenses"][0]["categoryFit"]
        self.assertTrue(any("categoryFit" in error for error in validate_queue(queue)))

    def test_rejects_invalid_locale_provenance(self):
        queue = copy.deepcopy(self.queue)
        queue["candidates"][0]["inventoryLocale"] = "es"
        self.assertTrue(any("es-XX" in error for error in validate_queue(queue)))


if __name__ == "__main__":
    unittest.main()
