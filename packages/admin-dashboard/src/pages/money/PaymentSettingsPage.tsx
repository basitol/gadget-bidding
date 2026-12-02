import type { ReactNode } from 'react';
import { Clock, CreditCard, Landmark, ShieldCheck } from 'lucide-react';
import { SectionCard } from '@/components/attention';
import { Seo } from '@/components/Seo';
import { Note } from '@/components/SellerApplicationPanel';
import { PageLoadError } from '@/components/states';
import { money } from '@/lib/format';
import { moneyApi, type PaymentSettings } from '@/lib/moneyApi';
import { DetailSkeleton, LoadingStatus } from '@/pages/people/shared';
import { IconTile, Kv, KvList, MoneyChip, NeedsDecision, ReadOnlySwitch, hourWords, useLoad } from './shared';

/**
 * Payouts & escrow › Payment settings, read-only. Shows how Paystack is set up (mode from the key,
 * keys masked to their last 4 characters), how buyers can pay and the payout schedule as the code
 * runs them today. Changing any of it needs the owner's sign-off, so nothing here saves.
 */

export function PaymentSettingsPage() {
  const state = useLoad(() => moneyApi.settings(), 'settings');
  const s = state.data;
  if (!s) {
    if (state.error) {
      return (
        <div className="pb-16 pt-1">
          <PageLoadError area="PAY" title="We couldn’t load payment settings" reassurance="Nothing was changed." error={state.error} onRetry={state.retry} />
        </div>
      );
    }
    return (
      <>
        <LoadingStatus />
        <DetailSkeleton />
      </>
    );
  }
  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Payment settings" description="How Gadgets Bidding takes payments and pays sellers." path="/payment-settings" />
      <h1 className="sr-only">Payment settings</h1>
      <Note tone="info" title="Read-only">
        These show how payments work today. Changing any of them needs the owner’s sign-off, so nothing on this page saves.
      </Note>
      <PaystackCard p={s.paystack} />
      <MethodsCard methods={s.methods} />
      <ScheduleCard s={s} />
      <LimitsCard s={s} />
    </div>
  );
}

function PaystackCard({ p }: { p: PaymentSettings['paystack'] }) {
  return (
    <SectionCard
      icon={<IconTile icon={Landmark} tint="green" />}
      title="Paystack"
      description="Takes buyer payments, holds escrow and sends seller payouts."
      right={
        <MoneyChip tone={p.mode === 'live' ? 'ok' : p.mode === 'test' ? 'info' : 'danger'}>
          {p.mode === 'live' ? 'Live mode' : p.mode === 'test' ? 'Test mode' : 'Not set up'}
        </MoneyChip>
      }
    >
      <KvList>
        <Kv k="Public key">{p.public_key ?? <span className="text-slate">Not set</span>}</Kv>
        <Kv k="Secret key">{p.secret_key ?? <span className="text-slate">Not set</span>}</Kv>
        {p.keys_match === false ? (
          <Kv k="Keys">
            <MoneyChip tone="danger">One is live, one is test</MoneyChip>
          </Kv>
        ) : null}
        <Kv k="Webhook">{p.webhook_url ?? <span className="font-normal text-slate">{p.webhook_path} on the API</span>}</Kv>
        <Kv k="Webhook health">
          <span className="font-normal text-slate">Not recorded yet</span>
        </Kv>
        <Kv k="Seller payouts">
          {p.payouts_live ? 'Automatic: Paystack transfers' : <span>By hand · automatic payouts are off</span>}
        </Kv>
        <Kv k="Settles to">
          <span className="font-normal text-slate">Set in the Paystack dashboard</span>
        </Kv>
      </KvList>
      <p className="border-t border-line px-6 py-4 text-[13px] text-slate">
        Keys show only their last 4 characters. A new secret key is made in the Paystack dashboard, then set on the server.
      </p>
    </SectionCard>
  );
}

function MethodsCard({ methods }: { methods: PaymentSettings['methods'] }) {
  return (
    <SectionCard
      icon={<IconTile icon={CreditCard} tint="blue" />}
      title="How buyers can pay"
      description="What checkout offers today."
      right={<NeedsDecision>Turning one off needs a decision</NeedsDecision>}
    >
      <ul>
        {methods.map(m => (
          <li key={m.key} className="flex items-center justify-between gap-4 border-b border-line px-6 py-3.5 last:border-0">
            <div className="min-w-0">
              <div className="text-[14px] font-medium text-ink">{m.label}</div>
              <div className="text-[13px] text-slate">{m.note}</div>
            </div>
            <ReadOnlySwitch on={m.on} label={`${m.label}: ${m.on ? 'on' : 'off'}`} />
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

/** A read-only field: label above, today's value in a quiet well, a hint below. */
function Field({ label, value, hint }: { label: string; value: string; hint: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[14px] text-ink">{label}</div>
      <div aria-readonly className="mt-1.5 flex h-11 items-center rounded-[12px] border border-line bg-fill px-3.5 text-[14px] text-ink tabular-nums">
        {value}
      </div>
      <div className="mt-1.5 text-[13px] text-slate">{hint}</div>
    </div>
  );
}

function ScheduleCard({ s }: { s: PaymentSettings }) {
  const sc = s.schedule;
  return (
    <SectionCard
      icon={<IconTile icon={Clock} tint="violet" />}
      title="Payout schedule"
      description="When sellers get paid after the buyer confirms delivery."
    >
      <div className="grid gap-5 px-6 py-5 sm:grid-cols-2">
        <Field label="Daily run time" value={hourWords(sc.run_hour)} hint={`${sc.time_zone} time`} />
        <Field label="Smallest payout" value={sc.smallest_payout ? money(sc.smallest_payout) : 'No minimum'} hint="Any amount above ₦0 goes" />
        <Field label="Auto-release after delivery" value={`${sc.auto_release_hours} hours`} hint="If the buyer doesn’t confirm or report a problem" />
        <Field label="Time for winners to pay" value={`${sc.pay_window_hours} hours`} hint="Set on the server" />
      </div>
      <ul className="border-t border-line">
        <li className="flex items-center justify-between gap-4 border-b border-line px-6 py-3.5">
          <div>
            <div className="text-[14px] font-medium text-ink">Hold a new seller’s first payout</div>
            <div className="text-[13px] text-slate">
              {sc.first_payout_hold_hours ? `${sc.first_payout_hold_hours} hours` : 'Not set up'} · <NeedsDecision />
            </div>
          </div>
          <ReadOnlySwitch on={!!sc.first_payout_hold_hours} label="Hold a new seller’s first payout" />
        </li>
        <li className="flex items-center justify-between gap-4 border-b border-line px-6 py-3.5">
          <div>
            <div className="text-[14px] font-medium text-ink">Pay on Sundays too</div>
            <div className="text-[13px] text-slate">
              {sc.every_day ? 'Runs go out every day right now, Sundays included' : 'Runs go out Monday to Saturday'} · <NeedsDecision />
            </div>
          </div>
          <ReadOnlySwitch on={sc.every_day} label="Pay on Sundays too" />
        </li>
        <li className="flex items-center justify-between gap-4 px-6 py-3.5">
          <div>
            <div className="text-[14px] font-medium text-ink">Pause after a payout account change</div>
            <div className="text-[13px] text-slate">The seller’s payouts wait this long after they change bank</div>
          </div>
          <span className="text-[14px] font-medium text-ink">{sc.pause_after_account_change_days} days</span>
        </li>
      </ul>
    </SectionCard>
  );
}

function LimitsCard({ s }: { s: PaymentSettings }) {
  const none = (n: number | null) => (n == null ? 'No limit' : money(n));
  return (
    <SectionCard
      icon={<IconTile icon={ShieldCheck} tint="amber" />}
      title="Approval limits"
      description="Anything above these would need a second admin. There’s no second approval today."
    >
      <div className="grid gap-5 px-6 py-5 sm:grid-cols-2">
        <Field label="One payout over" value={none(s.limits.payout_over)} hint={<NeedsDecision />} />
        <Field label="A whole run over" value={none(s.limits.run_over)} hint={<NeedsDecision />} />
        <Field label="A refund over" value={none(s.limits.refund_over)} hint={<NeedsDecision />} />
        <Field
          label="Seller changed bank in the last"
          value={`${s.schedule.pause_after_account_change_days} days`}
          hint="Their payouts are left out until then"
        />
      </div>
    </SectionCard>
  );
}
