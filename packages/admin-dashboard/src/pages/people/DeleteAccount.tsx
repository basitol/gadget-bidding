import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { peopleApi } from '@/api';
import { redOutline } from '@/components/SellerApplicationPanel';
import { Button } from '@/components/ui/button';
import { useAccess } from '@/lib/access';
import { RiskDialog, useConfirmItsYou } from '@/pages/settings/shared';
import { errorText } from './shared';

/**
 * Super admin only: delete the account of a buyer or seller who asked us to (the website's
 * /delete-account/ page tells people to email support from the account's email). The server runs the
 * same checks as Delete my account in the app and says what's still going if it can't. Afterwards the
 * person is gone from the lists, so we go back to `back`.
 */
export function DeleteAccountButton({
  person,
  type,
  back,
}: {
  person: { id: string; name: string };
  type: 'buyer' | 'seller';
  back: string;
}) {
  const { me } = useAccess();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const { confirm, dialog } = useConfirmItsYou();
  if (!me?.role?.is_super) return null;

  const seller = type === 'seller';
  return (
    <>
      <Button variant="outline" className={redOutline} onClick={() => setOpen(true)}>
        Delete account
      </Button>
      <RiskDialog
        open={open}
        title={`Delete ${person.name}’s account?`}
        body={
          <>
            Only when they’ve asked us to, from the email on this account. We remove their name, contact details,
            addresses, saved cards and sign-in
            {seller ? ', plus the payout account, business documents and their store staff’s accounts' : ''}. Orders, payments and cases
            stay without their name. We email them when it’s done. This can’t be undone.
          </>
        }
        confirmLabel="Delete account"
        busyLabel="Deleting…"
        reason={{ label: 'How did they ask?', placeholder: 'Emailed support from this account’s email on 2 Dec' }}
        onCancel={() => setOpen(false)}
        onConfirm={async reason => {
          setOpen(false);
          // The admin doing it confirms it's them (password and their 2-step code) first.
          const token = await confirm(`to delete ${person.name}’s account`);
          if (!token) return;
          try {
            const r = await peopleApi.deleteAccount(person.id, { reason, reauth_token: token });
            toast.success(`${person.name}’s account is deleted`, {
              description: r.data.emailed ? 'We emailed them to say it’s done.' : 'There was no email on the account to tell them.',
            });
            navigate(back);
          } catch (e) {
            toast.error('We couldn’t delete it', { description: errorText(e) });
          }
        }}
      />
      {dialog}
    </>
  );
}
