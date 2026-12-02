/**
 * Writes every email as an HTML file (plus .txt and an index page) so they can be opened in a browser.
 *
 *   pnpm --filter @gadget-bidding/backend email:preview [out-dir]
 *
 * Default folder: packages/backend/email-previews (git-ignored). Sends nothing and reads no database.
 * Links point at production hosts (api./admin.gadgetsbidding.com) so they look as they will.
 */
import fs from 'fs';
import path from 'path';

// Before config loads (.env never overrides a variable that's already set).
process.env.BACKEND_URL = process.env.EMAIL_PREVIEW_BACKEND_URL || 'https://api.gadgetsbidding.com';
process.env.FRONTEND_URL = process.env.EMAIL_PREVIEW_FRONTEND_URL || 'https://admin.gadgetsbidding.com';

/**
 * Our own images (logo, 3D icons) come from packages/web/public, embedded, so previews look right
 * offline and before the landing site has the email logo. Real emails link to the live site.
 */
const WEB_PUBLIC = path.join(__dirname, '../../../web/public');
const embedAssets = (html: string, site: string) =>
  html.replace(new RegExp(`${site.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(/[\\w./@-]+\\.png)`, 'g'), (whole, file: string) => {
    const local = path.join(WEB_PUBLIC, file);
    return fs.existsSync(local) ? `data:image/png;base64,${fs.readFileSync(local).toString('base64')}` : whole;
  });

const esc = (v: string) => v.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);

const main = async () => {
  const { PREVIEWS } = await import('../services/notification/emails/previews');
  const { links } = await import('../services/notification/emails/links');
  const out = path.resolve(process.argv[2] || path.join(__dirname, '../../email-previews'));
  fs.mkdirSync(out, { recursive: true });

  const rows: string[] = [];
  let group = '';
  for (const p of PREVIEWS) {
    const e = p.render();
    fs.writeFileSync(path.join(out, `${p.name}.html`), embedAssets(e.html, links.assets));
    fs.writeFileSync(path.join(out, `${p.name}.txt`), `Subject: ${e.subject}\nPreview: ${e.preheader}\n\n${e.text}\n`);
    if (p.group !== group) {
      group = p.group;
      rows.push(`<tr><th colspan="3" style="text-align:left;padding:24px 8px 8px;font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:#5C6273;">${group}</th></tr>`);
    }
    rows.push(
      `<tr><td style="padding:8px;border-top:1px solid #EDEFF4;"><a href="${p.name}.html" style="color:#3E6AF0;">${esc(e.subject)}</a><div style="color:#5C6273;font-size:13px;">${esc(e.preheader)}</div></td><td style="padding:8px;border-top:1px solid #EDEFF4;font-size:13px;color:#5C6273;">${esc(p.sentFrom)}</td><td style="padding:8px;border-top:1px solid #EDEFF4;font-size:13px;"><a href="${p.name}.txt" style="color:#3E6AF0;">text</a></td></tr>`
    );
  }
  fs.writeFileSync(
    path.join(out, 'index.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Gadgets Bidding emails</title></head><body style="margin:0;padding:32px;background:#F6F7FA;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;color:#1C1F2A;"><div style="max-width:960px;margin:0 auto;background:#fff;border:1px solid #EDEFF4;border-radius:18px;padding:24px;"><h1 style="font-size:26px;font-weight:500;margin:0 0 4px;">Emails</h1><p style="color:#5C6273;margin:0 0 8px;">${PREVIEWS.length} emails, sample data. Click a subject to open it.</p><table style="width:100%;border-collapse:collapse;font-size:15px;">${rows.join('')}</table></div></body></html>`
  );
  console.log(`Wrote ${PREVIEWS.length} emails to ${out}`);
};

main().catch(err => {
  console.error(err);
  process.exit(1);
});
