import type { ReviewQueueSummary, ReviewTiming } from '@/api';
import { Chip } from '@/components/SellerApplicationPanel';
import { dueLabel } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * Review targets in the queues (owner, 2026-12-02: seller checks 24 h, listings 24 h, hub check 8 h,
 * cases 48 h). The server says when each item is due and whether it's late; these only show it:
 * Failed tint when overdue, Due tint when it's close (design guide › Status).
 */

/** "Overdue 3h" / "Due in 2h" / "Due today": the text, and the status tone it takes. */
export function dueText(timing: ReviewTiming | null | undefined, now: number) {
  if (!timing?.due_at) return null;
  const due = dueLabel(timing.due_at, now);
  const text = /^(Due|Overdue)/.test(due.text)
    ? due.text
    : `Due ${due.text.replace(/^(Today|Tomorrow)$/, m => m.toLowerCase())}`;
  const tone = timing.overdue || due.tone === 'red' ? 'danger' : timing.due_soon || due.tone === 'amber' ? 'warn' : 'neutral';
  return { text, tone } as const;
}

const TEXT_TONE = { danger: 'text-[#D9536A]', warn: 'text-[#DB7A2E]', neutral: 'text-slate' } as const;

/** A row's due time as a status chip (tables). */
export function DueChip({ timing, now }: { timing: ReviewTiming | null | undefined; now: number }) {
  const due = dueText(timing, now);
  if (!due) return null;
  return <Chip tone={due.tone}>{due.text}</Chip>;
}

/** A row's due time as coloured text (narrow queue lists). */
export function DueLine({ timing, now, className }: { timing: ReviewTiming | null | undefined; now: number; className?: string }) {
  const due = dueText(timing, now);
  if (!due) return null;
  return <span className={cn('text-[13px] tabular-nums', TEXT_TONE[due.tone], className)}>{due.text}</span>;
}

/** "2 overdue" chip and "Target: 24 hours after the listing is sent" for a queue's header. */
export function TargetSummary({ summary, className }: { summary: ReviewQueueSummary | null | undefined; className?: string }) {
  if (!summary) return null;
  return (
    <span className={cn('inline-flex flex-wrap items-center gap-2', className)}>
      {summary.waiting > 0 ? <Chip tone={summary.state.tone}>{summary.state.label}</Chip> : null}
      <span className="text-[13px] text-slate">Target: {summary.target_text}</span>
    </span>
  );
}
