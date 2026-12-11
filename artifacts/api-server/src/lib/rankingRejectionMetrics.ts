export type RankingRejectionReason =
  | "score_voucher_required"
  | "invalid_score_voucher"
  | "other_validation"
  | "request_validation"
  | "score_persistence_error";

const rejectionCounts = new Map<RankingRejectionReason, number>();

/**
 * Records an aggregate rejection counter and emits a structured log line.
 * Never pass player identifiers, IP addresses, voucher contents, or request data.
 */
export function recordRankingRejection(reason: RankingRejectionReason): number {
  const count = (rejectionCounts.get(reason) ?? 0) + 1;
  rejectionCounts.set(reason, count);
  console.warn("[ranking.rejection]", JSON.stringify({ reason, count }));
  return count;
}

export function getRankingRejectionCounts(): Readonly<Partial<Record<RankingRejectionReason, number>>> {
  return Object.fromEntries(rejectionCounts) as Partial<Record<RankingRejectionReason, number>>;
}
