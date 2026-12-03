import { describe, expect, it } from "vitest";
import { shouldStopPlayRenewal } from "./playBillingService";

describe("shouldStopPlayRenewal", () => {
  it("requests cancellation for an active auto-renewing subscription line item", () => {
    expect(shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      lineItems: [{ autoRenewingPlan: { autoRenewEnabled: true } }],
    })).toBe(true);
  });

  it("does not cancel a subscription whose renewal is already disabled", () => {
    expect(shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      lineItems: [{ autoRenewingPlan: { autoRenewEnabled: false } }],
    })).toBe(false);
  });

  it("does not call the cancellation API for prepaid plans", () => {
    expect(shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      lineItems: [{ prepaidPlan: { allowExtendAfterTime: true } }],
    })).toBe(false);
  });

  it("does not cancel terminal subscription states", () => {
    for (const subscriptionState of [
      "SUBSCRIPTION_STATE_CANCELED",
      "SUBSCRIPTION_STATE_EXPIRED",
      "SUBSCRIPTION_STATE_PENDING",
      "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED",
    ]) {
      expect(shouldStopPlayRenewal({
        subscriptionState,
        lineItems: [{ autoRenewingPlan: { autoRenewEnabled: true } }],
      })).toBe(false);
    }
  });

  it("supports multiple auto-renewing line items", () => {
    expect(shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      lineItems: [
        { autoRenewingPlan: { autoRenewEnabled: false } },
        { autoRenewingPlan: { autoRenewEnabled: true } },
      ],
    })).toBe(true);
  });

  it("fails closed when Google returns an unknown or incomplete plan shape", () => {
    expect(() => shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      lineItems: [],
    })).toThrow("unsupported subscription plan state");
    expect(() => shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      lineItems: [{ autoRenewingPlan: {} }],
    })).toThrow("unsupported auto-renewing plan state");
  });

  it("fails closed when Google returns mixed plan types", () => {
    expect(() => shouldStopPlayRenewal({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      lineItems: [
        { autoRenewingPlan: { autoRenewEnabled: true } },
        { prepaidPlan: { allowExtendAfterTime: true } },
      ],
    })).toThrow("mixed subscription plan types");
  });
});
