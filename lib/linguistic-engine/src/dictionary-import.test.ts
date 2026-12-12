import test from "node:test";
import assert from "node:assert/strict";
import { normalizeLexicalForm } from "./index";
import {
  buildDictionaryImportPlan,
  type DictionaryImportCandidate,
} from "./dictionary-import";
import type {
  CategoryAttestationRecord,
  LexicalAttestationRecord,
  LexicalSourceRecord,
} from "./source-registry";

const source: LexicalSourceRecord = {
  sourceId: "source-fixture",
  title: "Synthetic reviewed source",
  provider: "Fixture publisher",
  referenceUrl: "https://example.org/dictionary",
  licenseId: "MIT",
  licenseUrl: "https://example.org/license",
  attribution: "Synthetic fixture",
  language: "es",
  locale: "es-AR",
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
  approvalReference: "LEGAL-FIXTURE",
};

function lexical(recordId = "lex-carro", overrides: Partial<LexicalAttestationRecord> = {}): LexicalAttestationRecord {
  const form = overrides.form ?? "carro";
  return {
    recordId,
    sourceId: source.sourceId,
    form,
    normalizedForm: normalizeLexicalForm(form),
    language: "es",
    locale: "es-AR",
    citationLocator: `entry:${recordId}`,
    partOfSpeech: "noun",
    senseKey: "vehicle",
    reviewStatus: "approved",
    reviewedBy: "lexical-reviewer",
    reviewedAt: "2026-11-28T10:10:00Z",
    ...overrides,
  };
}

function category(
  recordId = "cat-carro",
  lexicalRecordId = "lex-carro",
  overrides: Partial<CategoryAttestationRecord> = {},
): CategoryAttestationRecord {
  return {
    recordId,
    lexicalRecordId,
    normalizedForm: "carro",
    categoryId: "objeto",
    citationLocator: `category:${recordId}`,
    reviewStatus: "approved",
    reviewedBy: "category-reviewer",
    reviewedAt: "2026-11-28T10:15:00Z",
    ...overrides,
  };
}

const candidate: DictionaryImportCandidate = {
  lexicalRecordId: "lex-carro",
  categoryRecordId: "cat-carro",
};

test("imports a candidate only with approved source, lexical and category evidence", () => {
  const plan = buildDictionaryImportPlan([candidate], [source], [lexical()], [category()]);
  assert.equal(plan.entries.length, 1);
  assert.equal(plan.entries[0].form, "carro");
  assert.deepEqual(plan.rejected, []);
});

test("rejects a lexical record that is pending review", () => {
  const plan = buildDictionaryImportPlan(
    [candidate], [source], [lexical("lex-carro", { reviewStatus: "pending", reviewedBy: undefined, reviewedAt: undefined })], [category()],
  );
  assert.equal(plan.entries.length, 0);
  assert.ok(plan.rejected[0].reasons.includes("lexical_evidence_not_approved"));
});

test("rejects a category record that is pending review", () => {
  const plan = buildDictionaryImportPlan(
    [candidate], [source], [lexical()], [category("cat-carro", "lex-carro", { reviewStatus: "pending", reviewedBy: undefined, reviewedAt: undefined })],
  );
  assert.equal(plan.entries.length, 0);
  assert.ok(plan.rejected[0].reasons.includes("category_evidence_not_approved"));
});

test("rejects category evidence attached to a different lexical record", () => {
  const other = lexical("lex-other", { citationLocator: "entry:other", form: "camion", normalizedForm: "camion", senseKey: "truck" });
  const otherCategory = category("cat-other", "lex-other", { normalizedForm: "camion" });
  const mismatchedCandidate = { lexicalRecordId: "lex-carro", categoryRecordId: "cat-other" };
  const plan = buildDictionaryImportPlan([mismatchedCandidate], [source], [lexical(), other], [otherCategory]);
  assert.equal(plan.entries.length, 0);
  assert.ok(plan.rejected[0].reasons.includes("category_does_not_reference_selected_lexical_record"));
});

test("blocks an approved/rejected conflict for the same curated sense", () => {
  const approved = lexical();
  const rejected = lexical("lex-carro-rejected", {
    citationLocator: "entry:carro-alt",
    reviewStatus: "rejected",
    reviewedBy: "lexical-reviewer",
    reviewedAt: "2026-11-28T10:20:00Z",
  });
  const plan = buildDictionaryImportPlan([candidate], [source], [approved, rejected], [category()]);
  assert.equal(plan.entries.length, 0);
  assert.ok(plan.rejected[0].reasons.includes("lexical_discrepancy_not_cleared"));
});

test("rejects a duplicate dictionary entry after the first candidate", () => {
  const plan = buildDictionaryImportPlan([candidate, candidate], [source], [lexical()], [category()]);
  assert.equal(plan.entries.length, 1);
  assert.ok(plan.rejected[0].reasons.includes("duplicate_dictionary_entry"));
});

test("fails closed when the cited source is not approved", () => {
  const unapprovedSource = { ...source, reviewStatus: "candidate" as const };
  const plan = buildDictionaryImportPlan([candidate], [unapprovedSource], [lexical()], [category()]);
  assert.equal(plan.entries.length, 0);
  assert.ok(plan.rejected[0].reasons.includes("lexical_corpus_integrity_failed"));
});
