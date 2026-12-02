import { Button, FooterKind, RenderedEmail, buttons, p, renderEmail } from './kit';

/** Any alert without its own design: the alert's title and message in the same look. */
export const genericAlertEmail = (i: {
  title: string;
  message: string;
  label: string;
  button?: Button | null;
  footer: FooterKind;
}): RenderedEmail =>
  renderEmail({
    subject: i.title,
    preheader: i.message.length > 120 ? `${i.message.slice(0, 117).trimEnd()}…` : i.message,
    label: i.label,
    heading: i.title,
    body: [p(i.message), i.button ? buttons(i.button) : null],
    footer: i.footer,
  });
