import { afterEach, describe, expect, it, vi } from "vitest";
import { getRankingRejectionCounts, recordRankingRejection } from "./rankingRejectionMetrics";

describe("ranking rejection metrics", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    "score_voucher_required",
    "invalid_score_voucher",
    "other_validation",
    "request_validation",
    "score_persistence_error",
  ] as const)("increments the %s counter and logs only aggregate data", (reason) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const previous = getRankingRejectionCounts()[reason] ?? 0;

    expect(recordRankingRejection(reason)).toBe(previous + 1);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toBe("[ranking.rejection]");
    expect(warn.mock.calls[0][1]).toBe(JSON.stringify({ reason, count: previous + 1 }));
    expect(warn.mock.calls[0][1]).not.toMatch(/playerId|sessionId|token|ipAddress/i);
  });
});
