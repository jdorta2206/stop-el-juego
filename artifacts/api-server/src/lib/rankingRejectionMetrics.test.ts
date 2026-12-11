import { afterEach, describe, expect, it, vi } from "vitest";
import { getRankingRejectionCounts, recordRankingRejection } from "./rankingRejectionMetrics";

describe("ranking rejection metrics", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("counts rejection reasons without including request or player data", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = getRankingRejectionCounts();
    const previous = before.score_voucher_required ?? 0;

    expect(recordRankingRejection("score_voucher_required")).toBe(previous + 1);
    expect(recordRankingRejection("score_voucher_required")).toBe(previous + 2);
    expect(recordRankingRejection("invalid_score_voucher")).toBe(
      (before.invalid_score_voucher ?? 0) + 1,
    );

    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0][0]).toBe("[ranking.rejection]");
    expect(warn.mock.calls[0][1]).toContain('"reason":"score_voucher_required"');
    expect(warn.mock.calls[0][1]).not.toContain("playerId");
  });
});
