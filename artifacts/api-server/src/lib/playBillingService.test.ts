import { describe, expect, it, vi } from "vitest";
import type { androidpublisher_v3 } from "googleapis";
import {
  shouldStopPlayRenewal,
  stopPlaySubscriptionRenewalsForSubscriptions,
} from "./playBillingService";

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


describe("stopPlaySubscriptionRenewalsForSubscriptions", () => {
  function createClient(
    get: (args: { packageName: string; token: string }) => Promise<{ data: Record<string, unknown> }>,
    cancel: (args: {
      packageName: string;
      token: string;
      requestBody: { cancellationContext: { cancellationType: string } };
    }) => Promise<unknown> = async () => ({}),
  ) {
    return {
      purchases: {
        subscriptionsv2: {
          get: vi.fn(get),
          cancel: vi.fn(cancel),
        },
      },
    } as unknown as androidpublisher_v3.Androidpublisher;
  }

  it("reads the current Google state and cancels an active renewal with the user-requested reason", async () => {
    const client = createClient(async () => ({
      data: {
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        lineItems: [{ autoRenewingPlan: { autoRenewEnabled: true } }],
      },
    }));
    const result = await stopPlaySubscriptionRenewalsForSubscriptions(
      [{ purchaseToken: "active-token" }],
      "app.stop.example",
      client,
    );

    expect(result).toEqual({ canceled: 1, skipped: 0 });
    expect(client.purchases.subscriptionsv2.get).toHaveBeenCalledWith({
      packageName: "app.stop.example",
      token: "active-token",
    });
    expect(client.purchases.subscriptionsv2.cancel).toHaveBeenCalledWith({
      packageName: "app.stop.example",
      token: "active-token",
      requestBody: {
        cancellationContext: { cancellationType: "USER_REQUESTED_STOP_RENEWALS" },
      },
    });
  });

  it("skips prepaid plans and subscriptions with renewal disabled", async () => {
    const client = createClient(async ({ token }) => ({
      data: token === "prepaid"
        ? {
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
            lineItems: [{ prepaidPlan: { allowExtendAfterTime: true } }],
          }
        : {
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
            lineItems: [{ autoRenewingPlan: { autoRenewEnabled: false } }],
          },
    }));
    const result = await stopPlaySubscriptionRenewalsForSubscriptions(
      [{ purchaseToken: "prepaid" }, { purchaseToken: "renewal-off" }],
      "app.stop.example",
      client,
    );

    expect(result).toEqual({ canceled: 0, skipped: 2 });
    expect(client.purchases.subscriptionsv2.get).toHaveBeenCalledTimes(2);
    expect(client.purchases.subscriptionsv2.cancel).not.toHaveBeenCalled();
  });

  it("fails closed when the Google state lookup fails", async () => {
    const client = createClient(async () => {
      throw new Error("Google unavailable");
    });

    await expect(stopPlaySubscriptionRenewalsForSubscriptions(
      [{ purchaseToken: "active-token" }],
      "app.stop.example",
      client,
    )).rejects.toThrow("Google unavailable");
    expect(client.purchases.subscriptionsv2.cancel).not.toHaveBeenCalled();
  });

  it("fails closed when Google rejects the cancellation", async () => {
    const client = createClient(
      async () => ({
        data: {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          lineItems: [{ autoRenewingPlan: { autoRenewEnabled: true } }],
        },
      }),
      async () => {
        throw new Error("Cancellation rejected");
      },
    );

    await expect(stopPlaySubscriptionRenewalsForSubscriptions(
      [{ purchaseToken: "active-token" }],
      "app.stop.example",
      client,
    )).rejects.toThrow("Cancellation rejected");
  });

  it("stops processing later tokens after an earlier cancellation fails", async () => {
    const client = createClient(
      async () => ({
        data: {
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          lineItems: [{ autoRenewingPlan: { autoRenewEnabled: true } }],
        },
      }),
      async () => {
        throw new Error("Cancellation rejected");
      },
    );

    await expect(stopPlaySubscriptionRenewalsForSubscriptions(
      [{ purchaseToken: "first" }, { purchaseToken: "second" }],
      "app.stop.example",
      client,
    )).rejects.toThrow("Cancellation rejected");
    expect(client.purchases.subscriptionsv2.get).toHaveBeenCalledTimes(1);
    expect(client.purchases.subscriptionsv2.cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects a stored subscription with a missing token", async () => {
    const client = createClient(async () => ({ data: {} }));

    await expect(stopPlaySubscriptionRenewalsForSubscriptions(
      [{ purchaseToken: null }],
      "app.stop.example",
      client,
    )).rejects.toThrow("missing its purchase token");
    expect(client.purchases.subscriptionsv2.get).not.toHaveBeenCalled();
  });
});
