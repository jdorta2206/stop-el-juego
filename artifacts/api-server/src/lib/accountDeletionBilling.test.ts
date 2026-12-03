import { describe, expect, it, vi } from "vitest";
import type { androidpublisher_v3 } from "googleapis";
import { stopPlaySubscriptionRenewalsForSubscriptions } from "./playBillingService";
import {
  AccountDeletionBillingError,
  runAccountDeletionBillingSteps,
  runAccountDeletionSteps,
  deleteStripeCustomerIfPresent,
} from "./accountDeletionBilling";

describe("account deletion billing sequence", () => {
  it("does not call Stripe when Google Play cannot confirm renewal cancellation", async () => {
    const stopGooglePlayRenewals = vi.fn().mockRejectedValue(new Error("Google unavailable"));
    const deleteStripeCustomer = vi.fn();

    await expect(runAccountDeletionBillingSteps({
      stopGooglePlayRenewals,
      deleteStripeCustomer,
    })).rejects.toMatchObject({
      name: "AccountDeletionBillingError",
      stage: "google_play",
    });

    expect(stopGooglePlayRenewals).toHaveBeenCalledOnce();
    expect(deleteStripeCustomer).not.toHaveBeenCalled();
  });

  it("does not complete billing sequence when Stripe deletion fails", async () => {
    const stopGooglePlayRenewals = vi.fn().mockResolvedValue(undefined);
    const deleteStripeCustomer = vi.fn().mockRejectedValue(new Error("Stripe unavailable"));

    await expect(runAccountDeletionBillingSteps({
      stopGooglePlayRenewals,
      deleteStripeCustomer,
    })).rejects.toMatchObject({
      name: "AccountDeletionBillingError",
      stage: "stripe",
    });

    expect(stopGooglePlayRenewals).toHaveBeenCalledOnce();
    expect(deleteStripeCustomer).toHaveBeenCalledOnce();
  });

  it("runs Google Play before Stripe when both steps succeed", async () => {
    const order: string[] = [];
    await runAccountDeletionBillingSteps({
      stopGooglePlayRenewals: async () => { order.push("google_play"); },
      deleteStripeCustomer: async () => { order.push("stripe"); },
    });
    expect(order).toEqual(["google_play", "stripe"]);
  });

  it("wraps failures with the original cause and stage", async () => {
    const cause = new Error("Google unavailable");
    try {
      await runAccountDeletionBillingSteps({
        stopGooglePlayRenewals: async () => { throw cause; },
        deleteStripeCustomer: async () => undefined,
      });
      throw new Error("Expected billing error");
    } catch (error) {
      expect(error).toBeInstanceOf(AccountDeletionBillingError);
      expect((error as AccountDeletionBillingError).cause).toBe(cause);
    }
  });
});


describe("account deletion local cleanup gate", () => {
  it("does not delete local account data when Google Play fails", async () => {
    const deleteLocalAccount = vi.fn();
    await expect(runAccountDeletionSteps({
      stopGooglePlayRenewals: vi.fn().mockRejectedValue(new Error("Google unavailable")),
      deleteStripeCustomer: vi.fn(),
      deleteLocalAccount,
    })).rejects.toMatchObject({ stage: "google_play" });
    expect(deleteLocalAccount).not.toHaveBeenCalled();
  });

  it("does not delete local account data when Stripe fails", async () => {
    const deleteLocalAccount = vi.fn();
    await expect(runAccountDeletionSteps({
      stopGooglePlayRenewals: vi.fn().mockResolvedValue(undefined),
      deleteStripeCustomer: vi.fn().mockRejectedValue(new Error("Stripe unavailable")),
      deleteLocalAccount,
    })).rejects.toMatchObject({ stage: "stripe" });
    expect(deleteLocalAccount).not.toHaveBeenCalled();
  });

  it("deletes local account data only after both billing steps succeed", async () => {
    const order: string[] = [];
    await runAccountDeletionSteps({
      stopGooglePlayRenewals: async () => { order.push("google_play"); },
      deleteStripeCustomer: async () => { order.push("stripe"); },
      deleteLocalAccount: async () => { order.push("local_delete"); },
    });
    expect(order).toEqual(["google_play", "stripe", "local_delete"]);
  });
});


describe("account deletion retry after partial provider success", () => {
  it("does not repeat a successful Google Play cancellation when Stripe fails and deletion is retried", async () => {
    let autoRenewEnabled = true;
    const googleClient = {
      purchases: {
        subscriptionsv2: {
          get: vi.fn(async () => ({
            data: {
              subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
              lineItems: [{ autoRenewingPlan: { get autoRenewEnabled() { return autoRenewEnabled; } } }],
            },
          })),
          cancel: vi.fn(async () => {
            autoRenewEnabled = false;
            return {};
          }),
        },
      },
    } as unknown as androidpublisher_v3.Androidpublisher;
    const deleteStripeCustomer = vi.fn()
      .mockRejectedValueOnce(new Error("Stripe unavailable"))
      .mockResolvedValueOnce(undefined);
    const deleteLocalAccount = vi.fn();
    const dependencies = {
      stopGooglePlayRenewals: () => stopPlaySubscriptionRenewalsForSubscriptions(
        [{ purchaseToken: "subscription-token" }],
        "app.stop.example",
        googleClient,
      ),
      deleteStripeCustomer,
      deleteLocalAccount,
    };

    await expect(runAccountDeletionSteps(dependencies)).rejects.toMatchObject({
      name: "AccountDeletionBillingError",
      stage: "stripe",
    });
    expect(googleClient.purchases.subscriptionsv2.cancel).toHaveBeenCalledOnce();
    expect(deleteLocalAccount).not.toHaveBeenCalled();

    await expect(runAccountDeletionSteps(dependencies)).resolves.toBeUndefined();
    expect(googleClient.purchases.subscriptionsv2.get).toHaveBeenCalledTimes(2);
    expect(googleClient.purchases.subscriptionsv2.cancel).toHaveBeenCalledOnce();
    expect(deleteStripeCustomer).toHaveBeenCalledTimes(2);
    expect(deleteLocalAccount).toHaveBeenCalledOnce();
  });
});


describe("account deletion without a player profile", () => {
  it("skips only Stripe when no customer ID exists and still performs local cleanup", async () => {
    const order: string[] = [];
    const deleteCustomer = vi.fn(async (customerId: string) => {
      order.push(`stripe:${customerId}`);
    });
    const deleteLocalAccount = vi.fn(async () => {
      order.push("local_delete");
    });

    await runAccountDeletionSteps({
      stopGooglePlayRenewals: async () => { order.push("google_play"); },
      deleteStripeCustomer: () => deleteStripeCustomerIfPresent(undefined, deleteCustomer),
      deleteLocalAccount,
    });

    expect(order).toEqual(["google_play", "local_delete"]);
    expect(deleteCustomer).not.toHaveBeenCalled();
    expect(deleteLocalAccount).toHaveBeenCalledOnce();
  });

  it("deletes the Stripe customer when an ID exists", async () => {
    const deleteCustomer = vi.fn().mockResolvedValue(undefined);
    await deleteStripeCustomerIfPresent("cus_test", deleteCustomer);
    expect(deleteCustomer).toHaveBeenCalledOnce();
    expect(deleteCustomer).toHaveBeenCalledWith("cus_test");
  });
});
