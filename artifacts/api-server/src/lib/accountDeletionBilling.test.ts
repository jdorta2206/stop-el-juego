import { describe, expect, it, vi } from "vitest";
import {
  AccountDeletionBillingError,
  runAccountDeletionBillingSteps,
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
