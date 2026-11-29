import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { AdminArea } from '@gadget-bidding/shared';
import { useAccess } from '@/lib/access';
import { Icon3d } from '@/components/shell/Icon3d';
import { PageSkeleton } from '@/components/states';
import { Button } from '@/components/ui/button';

/**
 * A page only some roles open (Settings › Roles & permissions). Shows the page when the role has
 * view on one of the areas; otherwise says why and what to do. Money pages also need 2-step on.
 */
export function RequireArea({ area, children }: { area: AdminArea | AdminArea[]; children: ReactNode }) {
  const { me, ready, can, needsTwoStep } = useAccess();
  // Role not known yet: wait on the first visit. If it can't load, the API still says no where it must.
  if (!me) return ready ? <>{children}</> : <PageSkeleton />;
  if (can(area)) return <>{children}</>;
  if (needsTwoStep(area)) {
    return (
      <AccessNote
        title="Turn on 2-step sign-in to open money pages"
        body="Pages that move money stay closed until your account has 2-step sign-in. It takes a minute with an authenticator app."
        action={{ label: 'Set up 2-step sign-in', to: '/settings/account' }}
      />
    );
  }
  return (
    <AccessNote
      title="Your role doesn’t include this page"
      body={`You’re ${me.role ? `on ${me.role.name}` : 'on the team without a role'}. Ask a Super admin if you need it for your work.`}
      action={{ label: 'Go to overview', to: '/' }}
    />
  );
}

export function AccessNote({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action: { label: string; to: string };
}) {
  return (
    <section role="status" className="gb-elev mx-auto mt-6 max-w-[560px] rounded-[24px] border border-white/80 bg-white/90 px-6 py-8 text-center">
      <span className="mx-auto grid size-14 place-items-center rounded-[16px] bg-fill">
        <Icon3d name="shield" size={36} />
      </span>
      <h1 className="mt-4 text-[19px] font-medium tracking-[-0.01em] text-ink">{title}</h1>
      <p className="mt-1.5 text-[14px] text-slate">{body}</p>
      <Button asChild className="mt-5 h-10 rounded-[10px] px-4 text-[14px] focus-visible:outline-2 focus-visible:outline-blue-brand">
        <Link to={action.to}>{action.label}</Link>
      </Button>
    </section>
  );
}
