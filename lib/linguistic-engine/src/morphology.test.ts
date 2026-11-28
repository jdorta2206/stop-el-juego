import test from "node:test";
import assert from "node:assert/strict";
import {
  validateMorphologicalAttestation,
  type MorphologicalAttestationRecord,
} from "./morphology";
import type { LexicalAttestationRecord, LexicalSourceRecord } from "./source-registry";

const source: LexicalSourceRecord = {
  sourceId: "source-es-ES",
  title: "Reviewed Spanish morphology fixture",
  provider: "Fixture publisher",
  referenceUrl: "https://example.org/es-es",
  licenseId: "MIT",
  licenseUrl: "https://example.org/license",
  attribution: "Fixture attribution",
  language: "es",
  locale: "es-ES",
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
  approvalReference: "LEGAL-FIXTURE-ES",
};

const lexicalRecords: LexicalAttestationRecord[] = [
  {
    recordId: "form-cantamos",
    sourceId: source.sourceId,
    form: "cantamos",
    normalizedForm: "cantamos",
    language: "es",
    locale: "es-ES",
    citationLocator: "entry:cantar#present-first-plural",
    reviewStatus: "approved",
    reviewedBy: "lexical-reviewer",
    reviewedAt: "2026-11-28T10:10:00Z",
  },
  {
    recordId: "lemma-cantar",
    sourceId: source.sourceId,
    form: "cantar",
    normalizedForm: "cantar",
    language: "es",
    locale: "es-ES",
    citationLocator: "entry:cantar#infinitive",
    reviewStatus: "approved",
    reviewedBy: "lexical-reviewer",
    reviewedAt: "2026-11-28T10:11:00Z",
  },
];

const morphology: MorphologicalAttestationRecord = {
  recordId: "morph-cantamos-cantar",
  formRecordId: "form-cantamos",
  lemmaRecordId: "lemma-cantar",
  sourceId: source.sourceId,
  language: "es",
  locale: "es-ES",
  grammaticalFeatures: [
    "pos:verb", "number:plural", "person:first",
    "tense:present", "mood:indicative",
  ],
  citationLocator: "entry:cantar#present-first-plural",
  reviewStatus: "approved",
  reviewedBy: "morphology-reviewer",
  reviewedAt: "2026-11-28T10:15:00Z",
};

test("accepts an explicitly reviewed surface-form to lemma relationship", () => {
  assert.deepEqual(
    validateMorphologicalAttestation(morphology, lexicalRecords, [source]),
    { valid: true },
  );
});

test("rejects an unattested surface form or lemma", () => {
  const result = validateMorphologicalAttestation(
    { ...morphology, formRecordId: "missing-form" },
    lexicalRecords,
    [source],
  );
  assert.equal(result.valid, false);
  if (!result.valid) assert.ok(result.errors.includes("surface_form_record_missing_or_ambiguous"));
});

test("rejects pending lexical evidence even when morphology is approved", () => {
  const pendingForm = lexicalRecords.map((record) =>
    record.recordId === "form-cantamos" ? { ...record, reviewStatus: "pending" as const } : record,
  );
  const result = validateMorphologicalAttestation(morphology, pendingForm, [source]);
  assert.equal(result.valid, false);
  if (!result.valid) assert.ok(result.errors.includes("surface_form_not_approved"));
});

test("rejects a morphology source from a different locale", () => {
  const result = validateMorphologicalAttestation(
    { ...morphology, locale: "es-419" },
    lexicalRecords,
    [source],
  );
  assert.equal(result.valid, false);
  if (!result.valid) assert.ok(result.errors.includes("morphology_source_not_approved_for_locale"));
});

test("rejects unsupported grammatical features instead of guessing", () => {
  const result = validateMorphologicalAttestation(
    { ...morphology, grammaticalFeatures: ["pos:verb", "tense:maybe"] },
    lexicalRecords,
    [source],
  );
  assert.equal(result.valid, false);
  if (!result.valid) assert.ok(result.errors.includes("unsupported_grammatical_feature"));
});

test("requires explicit clitic identity and valid verb mood", () => {
  const missingIdentity = validateMorphologicalAttestation(
    {
      ...morphology,
      grammaticalFeatures: ["pos:verb", "mood:imperative", "form:clitic"],
    },
    lexicalRecords,
    [source],
  );
  assert.equal(missingIdentity.valid, false);
  if (!missingIdentity.valid) assert.ok(missingIdentity.errors.includes("clitic_form_requires_clitic_identity"));

  const invalidMood = validateMorphologicalAttestation(
    {
      ...morphology,
      grammaticalFeatures: ["pos:verb", "mood:indicative", "form:clitic", "clitic:me"],
    },
    lexicalRecords,
    [source],
  );
  assert.equal(invalidMood.valid, false);
  if (!invalidMood.valid) assert.ok(invalidMood.errors.includes("clitic_not_allowed_with_this_mood"));
});

test("rejects a surface form and lemma that point to the same lexical record", () => {
  const result = validateMorphologicalAttestation(
    { ...morphology, lemmaRecordId: "form-cantamos" },
    lexicalRecords,
    [source],
  );
  assert.equal(result.valid, false);
  if (!result.valid) assert.ok(result.errors.includes("surface_form_and_lemma_must_be_distinct_records"));
});


test("rejects pending and rejected morphology attestations", () => {
  for (const reviewStatus of ["pending", "rejected"] as const) {
    const result = validateMorphologicalAttestation(
      { ...morphology, reviewStatus },
      lexicalRecords,
      [source],
    );
    assert.equal(result.valid, false);
    if (!result.valid) assert.ok(result.errors.includes("morphology_not_approved"));
  }
});

test("rejects contradictory grammatical dimensions", () => {
  const result = validateMorphologicalAttestation(
    {
      ...morphology,
      grammaticalFeatures: ["pos:verb", "number:singular", "number:plural", "mood:indicative"],
    },
    lexicalRecords,
    [source],
  );
  assert.equal(result.valid, false);
  if (!result.valid) assert.ok(result.errors.includes("conflicting_number_features"));
});
