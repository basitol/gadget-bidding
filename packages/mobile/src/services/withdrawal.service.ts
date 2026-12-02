import axios from 'axios';
import api, { getErrorMessage } from './api';
import { PayoutError, type PayoutAccount } from './payout.service';

/**
 * A buyer's withdrawal account (/api/v1/me/withdrawal-account): a bank account in their own name.
 * Withdrawing itself is payoutService.withdraw (POST /wallet/withdraw, the same for buyers).
 */
export interface WithdrawalAccountState {
  account: PayoutAccount | null;
  /** The name on their profile: the account must be in it. */
  your_name: string | null;
  two_step_enabled: boolean;
  min_amount: number;
  /** Changing the account pauses withdrawals this many days. */
  hold_days: number;
  withdrawals_paused_until: string | null;
  /** False until withdrawals are switched on for everyone. */
  open: boolean;
}

export interface WithdrawalAccountCheck {
  bank_code: string;
  bank_name: string;
  account_name: string;
  matches: boolean;
  your_name: string | null;
}

const toError = (error: unknown) => {
  const data = axios.isAxiosError(error) ? (error.response?.data as { code?: string } | undefined) : undefined;
  return new PayoutError(getErrorMessage(error), data?.code);
};

export const withdrawalService = {
  async get(): Promise<WithdrawalAccountState> {
    try {
      return (await api.get('/me/withdrawal-account')).data.data;
    } catch (error) {
      throw toError(error);
    }
  },

  async check(bankCode: string, accountNumber: string): Promise<WithdrawalAccountCheck> {
    try {
      return (await api.get('/me/withdrawal-account/check', { params: { bank_code: bankCode, account_number: accountNumber } }))
        .data.data;
    } catch (error) {
      throw toError(error);
    }
  },

  /** Needs a "Confirm it's you" token (useConfirmItsYou). */
  async save(input: { bank_code: string; account_number: string; reauth_token: string }): Promise<
    PayoutAccount & { withdrawals_paused_until: string | null }
  > {
    try {
      return (await api.put('/me/withdrawal-account', input)).data.data;
    } catch (error) {
      throw toError(error);
    }
  },
};
