export type AccountDeletionBillingStage = "google_play" | "stripe";

export class AccountDeletionBillingError extends Error {
  readonly stage: AccountDeletionBillingStage;

  constructor(stage: AccountDeletionBillingStage, cause: unknown) {
    super(`Account deletion billing step failed: ${stage}`, { cause });
    this.name = "AccountDeletionBillingError";
    this.stage = stage;
  }
}

export async function runAccountDeletionBillingSteps(dependencies: {
  stopGooglePlayRenewals: () => Promise<unknown>;
  deleteStripeCustomer: () => Promise<unknown>;
}): Promise<void> {
  try {
    await dependencies.stopGooglePlayRenewals();
  } catch (error) {
    throw new AccountDeletionBillingError("google_play", error);
  }

  try {
    await dependencies.deleteStripeCustomer();
  } catch (error) {
    throw new AccountDeletionBillingError("stripe", error);
  }
}


export async function runAccountDeletionSteps(dependencies: {
  stopGooglePlayRenewals: () => Promise<unknown>;
  deleteStripeCustomer: () => Promise<unknown>;
  deleteLocalAccount: () => Promise<unknown>;
}): Promise<void> {
  await runAccountDeletionBillingSteps(dependencies);
  await dependencies.deleteLocalAccount();
}


/**
 * OAuth identities may legitimately have no player_scores row and therefore
 * no Stripe customer ID. In that case skip only the Stripe customer deletion;
 * the surrounding account-deletion sequence must still continue.
 */
export async function deleteStripeCustomerIfPresent(
  customerId: string | null | undefined,
  deleteCustomer: (id: string) => Promise<unknown>,
): Promise<void> {
  if (!customerId) return;
  await deleteCustomer(customerId);
}
