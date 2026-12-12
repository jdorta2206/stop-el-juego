import test from "node:test";
import assert from "node:assert/strict";
import {
  validateLexicalAttestation,
  validateLexicalSource,
  type LexicalAttestationRecord,
  type LexicalSourceRecord,
} from "./source-registry";

const source: LexicalSourceRecord = {
  sourceId: "source-es-419",
  title: "Reviewed Latin American Spanish source",
  provider: "Fixture publisher",
  referenceUrl: "https://example.org/es-419",
  licenseId: "MIT",
  licenseUrl: "https://example.org/license",
  attribution: "Fixture attribution",
  language: "es",
  locale: "es-419",
  edition: "2026",
  retrievedAt: "2026-11-28T10:00:00Z",
  reviewStatus: "approved",
  commercialUse: true,
  modification: true,
  redistribution: true,
  shareAlike: false,
  thirdPartyContent: "none-known",
  reviewedBy: "source-reviewer",
  reviewedAt: "2026-11-28T10:05:00Z",
  approvalReference: "LEGAL-FIXTURE-419",
};

const lexical: LexicalAttestationRecord = {
  recordId: "lex-fixture-419",
  sourceId: source.sourceId,
  form: "che",
  normalizedForm: "che",
  language: "es",
  locale: "es-419",
  citationLocator: "entry:che",
  reviewStatus: "approved",
  reviewedBy: "lexical-reviewer",
  reviewedAt: "2026-11-28T10:10:00Z",
};

test("source registry accepts the es-419 Spanish macro-region", () => {
  assert.deepEqual(validateLexicalSource(source), { valid: true });
});

test("lexical attestation preserves es-419 provenance", () => {
  assert.deepEqual(validateLexicalAttestation(lexical, [source]), { valid: true });
});

test("es-419 evidence cannot be relabeled as another source locale", () => {
  assert.deepEqual(
    validateLexicalAttestation({ ...lexical, locale: "es-ES" }, [source]),
    { valid: false, errors: ["source_language_locale_mismatch"] },
  );
});
