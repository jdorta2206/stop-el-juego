import { describe, expect, it } from "vitest";
import { shouldStopPlayRenewal } from "./playBillingService";

describe("shouldStopPlayRenewal", () => {
  it("requests cancellation for an active auto-renewing subscription", () => {
    expect(shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      autoRenewingPlan: { autoRenewEnabled: true },
    })).toBe(true);
  });

  it("does not cancel a subscription whose renewal is already disabled", () => {
    expect(shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      autoRenewingPlan: { autoRenewEnabled: false },
    })).toBe(false);
  });

  it("does not call the cancellation API for prepaid plans", () => {
    expect(shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      prepaidPlan: { allowExtendAfterTime: true },
    })).toBe(false);
  });

  it("does not cancel terminal subscriptions", () => {
    expect(shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_CANCELED",
      autoRenewingPlan: { autoRenewEnabled: true },
    })).toBe(false);
    expect(shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_EXPIRED",
    })).toBe(false);
  });

  it("fails closed when Google returns an unknown plan shape", () => {
    expect(() => shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    })).toThrow("unsupported subscription plan state");
  });
});
