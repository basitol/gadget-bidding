import { useEffect, useId, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Mail, Send, Users } from 'lucide-react';
import { toast } from 'sonner';
import { SELLER_POLICY } from '@gadget-bidding/shared';
import { teamApi, type EmailPreview, type RoleTint, type TeamRole } from '@/api';
import { SectionCard } from '@/components/attention';
import { Seo } from '@/components/Seo';
import { secondary } from '@/components/SellerApplicationPanel';
import { Bone, PageLoadError } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAccess } from '@/lib/access';
import { TINTS } from '@/lib/nav';
import { cn } from '@/lib/utils';
import { LoadingStatus, errorText, primary } from '@/pages/people/shared';
import { AccessNote } from '@/components/RequireArea';
import { PermissionList, RolePicker } from './shared';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

let rolesCache: TeamRole[] | null = null;

function Field({
  id,
  label,
  error,
  children,
}: {
  id: string;
  label: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <Label htmlFor={id} className="text-[14px] font-medium text-ink">
        {label}
      </Label>
      <div className="mt-2">{children}</div>
      {error ? (
        <p id={`${id}-error`} className="mt-1.5 text-[13px] text-[#D9536A]">
          {error}
        </p>
      ) : null}
    </div>
  );
}

const inputCls =
  'h-11 rounded-[12px] border-line bg-white text-[15px] placeholder:text-faint aria-[invalid=true]:border-[#D9536A]';

/**
 * Settings › Invite: name, work email and one role. The right side shows what that role can do and
 * the email they'll get (the real one, built by the server).
 */
export function InvitePage() {
  const ids = useId();
  const navigate = useNavigate();
  const { me, can } = useAccess();
  const [roles, setRoles] = useState<TeamRole[] | null>(rolesCache);
  const [failure, setFailure] = useState<unknown>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [roleId, setRoleId] = useState<string | null>(null);
  const [touched, setTouched] = useState({ name: false, email: false, role: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<EmailPreview | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  const load = () => {
    setFailure(null);
    teamApi
      .roles()
      .then(r => {
        rolesCache = r.data;
        setRoles(r.data);
      })
      .catch(setFailure);
  };
  useEffect(load, []);

  // Start on the first role that isn't Super admin (the common case).
  useEffect(() => {
    if (roles && !roleId) setRoleId(roles.find(r => !r.is_super)?.id ?? roles[0]?.id ?? null);
  }, [roles, roleId]);

  useEffect(() => {
    if (!roleId) return;
    let live = true;
    teamApi
      .invitePreview(roleId)
      .then(r => live && setPreview(r.data))
      .catch(() => live && setPreview(null));
    return () => {
      live = false;
    };
  }, [roleId]);

  if (me && !can('team', 'manage')) {
    return (
      <AccessNote
        title="Your role can’t invite people"
        body="Ask someone who manages Team & roles to send the invite."
        action={{ label: 'Back to Team', to: '/settings/team' }}
      />
    );
  }
  if (!roles && failure) {
    return <PageLoadError area="TEAM" title="We couldn’t load the roles" error={failure} onRetry={load} />;
  }

  const role = roles?.find(r => r.id === roleId) ?? null;
  const nameError = touched.name && name.trim().length < 2 ? 'Add their full name.' : '';
  const emailError = touched.email && !EMAIL.test(email.trim()) ? 'Enter their work email, like name@gadgetsbidding.com.' : '';
  const isHub = role?.key === 'hub_staff';

  const send = async () => {
    setTouched({ name: true, email: true, role: true });
    if (name.trim().length < 2 || !EMAIL.test(email.trim()) || !roleId) return;
    setBusy(true);
    setError('');
    try {
      const r = await teamApi.invite({ full_name: name.trim(), email: email.trim(), role_id: roleId });
      if (r.data.email_sent) {
        toast.success(`Invite sent to ${r.data.email}`, { description: 'The link works for 72 hours. They show up under Invited until they accept.' });
      } else {
        toast.warning('Invite saved, but the email didn’t send', {
          description: 'Check the email settings on the server, then use Send again under Invited.',
        });
      }
      navigate('/settings/team?tab=invited');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-6 pb-16 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <Seo title="Settings · Invite" description="Invite someone to the team." path="/settings/invite" noindex />
      <h1 className="sr-only">Invite someone to the team</h1>
      {!roles ? <LoadingStatus /> : null}

      <SectionCard
        icon={<Mail className="size-5 text-blue-brand" aria-hidden />}
        title="Who are you inviting?"
        description="They get an email with a link to set up their account."
        className="self-start"
      >
        <form
          noValidate
          onSubmit={e => {
            e.preventDefault();
            send();
          }}
          className="flex flex-col gap-5 px-6 py-5"
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id={`${ids}-name`} label="Full name" error={nameError}>
              <Input
                id={`${ids}-name`}
                value={name}
                maxLength={255}
                autoComplete="off"
                onChange={e => setName(e.target.value)}
                onBlur={() => setTouched(t => ({ ...t, name: true }))}
                placeholder="e.g. Musa Ibrahim"
                aria-invalid={!!nameError}
                aria-describedby={nameError ? `${ids}-name-error` : undefined}
                className={inputCls}
              />
            </Field>
            <Field id={`${ids}-email`} label="Work email" error={emailError}>
              <Input
                id={`${ids}-email`}
                type="email"
                value={email}
                maxLength={255}
                autoComplete="off"
                onChange={e => setEmail(e.target.value)}
                onBlur={() => setTouched(t => ({ ...t, email: true }))}
                placeholder="name@gadgetsbidding.com"
                aria-invalid={!!emailError}
                aria-describedby={emailError ? `${ids}-email-error` : undefined}
                className={inputCls}
              />
            </Field>
          </div>

          {roles ? (
            <RolePicker
              legend="Role"
              roles={roles}
              value={roleId}
              onChange={setRoleId}
              disabled={r => (r.is_super && !me?.role?.is_super ? 'Only a Super admin can invite a Super admin.' : null)}
            />
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {Array.from({ length: 4 }, (_, i) => (
                <Bone key={i} className="h-[68px] rounded-[12px]" />
              ))}
            </div>
          )}

          {isHub ? (
            <div>
              <p className="text-[14px] font-medium text-ink">Hub location</p>
              <div className="mt-2 flex h-11 items-center rounded-[12px] border border-line bg-fill px-3.5 text-[15px] text-ink">
                {SELLER_POLICY.hubAddress}
              </div>
              <p className="mt-1.5 text-[13px] text-slate">We only have one hub right now.</p>
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="rounded-[12px] bg-[#FDF0F2] px-4 py-3 text-[14px] text-[#D9536A]">
              {error}
            </p>
          ) : null}

          <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
            <Button asChild variant="outline" className={secondary}>
              <Link to="/settings/team">Cancel</Link>
            </Button>
            <Button type="submit" className={primary} disabled={busy || !roles}>
              <Send className="size-4" aria-hidden />
              {busy ? 'Sending…' : 'Send invite'}
            </Button>
          </div>
        </form>
      </SectionCard>

      <div className="flex flex-col gap-6">
        <SectionCard
          icon={<Users className="size-5" style={{ color: TINTS[(role?.tint as RoleTint) ?? 'blue']?.fg }} aria-hidden />}
          title={role ? `${role.name} can` : 'This role can'}
          description="Change this later in Roles & permissions."
          right={
            <Link
              to="/settings/roles"
              className="rounded text-[14px] font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
            >
              Manage
            </Link>
          }
        >
          {role ? (
            <PermissionList role={role} />
          ) : (
            <div className="flex flex-col gap-3 px-6 py-4">
              <Bone className="h-5 w-full" />
              <Bone className="h-5 w-4/5" />
            </div>
          )}
        </SectionCard>

        <SectionCard icon={<Mail className="size-5 text-blue-brand" aria-hidden />} title="Email preview" description="What they’ll get.">
          <div className="px-6 py-5">
            {preview ? (
              <div className="rounded-[16px] border border-line bg-white p-4">
                <p className="text-[13px] text-slate">
                  <span className="font-medium text-ink">Subject:</span> {preview.subject}
                </p>
                <p className="mt-3 text-[17px] font-medium tracking-[-0.01em] text-ink">Hi there, you’re invited</p>
                <p className="mt-1 text-[14px] text-slate">{preview.summary}</p>
                <span
                  aria-hidden
                  className="mt-3 inline-flex h-9 items-center rounded-[10px] bg-blue-brand px-3.5 text-[14px] font-medium text-white"
                >
                  Accept invite
                </span>
                <p className="mt-3 text-[13px] text-slate">The link works for 72 hours and only for their work email.</p>
              </div>
            ) : (
              <div className="flex flex-col gap-2 rounded-[16px] border border-line p-4" aria-busy aria-label="Loading the email">
                <Bone className="h-4 w-56" />
                <Bone className="h-5 w-40" />
                <Bone className="h-4 w-full" />
              </div>
            )}
            <button
              type="button"
              disabled={!preview}
              onClick={() => setPreviewOpen(true)}
              className={cn(
                'mt-3 rounded text-[14px] font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand',
                !preview && 'opacity-50'
              )}
            >
              See the full email →
            </button>
          </div>
        </SectionCard>
      </div>

      <Dialog open={previewOpen && !!preview} onOpenChange={setPreviewOpen}>
        <DialogContent className="gap-0 overflow-hidden rounded-[24px] p-0 sm:max-w-[720px]">
          <div className="border-b border-line px-6 py-5 pr-12">
            <DialogTitle className="text-[19px] font-medium leading-snug tracking-[-0.01em] text-ink">{preview?.subject}</DialogTitle>
            <DialogDescription className="mt-1 text-[14px] text-slate">
              The email {name.trim() || 'they'} get{name.trim() ? 's' : ''} when you send the invite.
            </DialogDescription>
          </div>
          {preview ? (
            <iframe title={`Invite email: ${preview.subject}`} srcDoc={preview.html} sandbox="" className="h-[min(600px,70vh)] w-full bg-white" />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
