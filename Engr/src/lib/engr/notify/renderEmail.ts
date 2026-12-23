import { safeMfaNext } from '../auth/mfaGate.ts';
import { historyTime } from '../workHistory.ts';
import { eatDateString } from '../time.ts';

export type Item = {
  ref: string;
  href: string;
  owner: string;
  action: string;
  due: string | null;
  status: string;
};
export type Mail = {
  org: string;
  category: string;
  heading: string;
  instruction: string;
  label: string;
  href: string;
  details?: [string, string][];
  cc?: string[];
  digest?: { items: Item[]; asOf: Date };
  tag?: string;
};
const origin = 'https://engr.murikah.com';
export function mailLink(path: string) {
  const u = new URL(safeMfaNext(path, origin), origin);
  if (u.hash) u.searchParams.set('section', u.hash.slice(1));
  return u.href;
}
const esc = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const navy = '#0d2142',
  gold = '#e6b940';
const table = 'border-collapse:collapse;width:100%;table-layout:fixed';
const cell =
  'padding:11px 9px;border:1px solid #dce2ea;text-align:left;vertical-align:top;overflow-wrap:anywhere;font-size:14px;line-height:20px';
const th = cell + ';background:#f1f4f8;color:#475970;font-weight:bold';
export function dueLabel(due: string | null) {
  return due ? (historyTime(due)?.local ?? 'No deadline') : 'No deadline';
}
export function renderEmail(m: Mail, name: string | null) {
  const greeting = name ? 'Hello ' + name + ',' : 'Hello,';
  const link = mailLink(m.href);
  const text = [m.org + ' · Engineering', m.heading, greeting, m.instruction];
  let content = '';
  if (m.digest) {
    const { items, asOf } = m.digest;
    const late = (i: Item) => !!i.due && Date.parse(i.due) < asOf.getTime();
    const counts = [
      [items.length, 'Pending'],
      [items.filter(late).length, 'Overdue'],
      [
        items.filter(
          (i) => i.due && !late(i) && eatDateString(new Date(i.due)) === eatDateString(asOf),
        ).length,
        'Due today',
      ],
    ];
    text.push(counts.map((c) => c.join(' ')).join(' · '));
    content = `<table role="presentation" style="${table}"><tr>${counts.map(([n, l], i) => `<td align="center" style="padding:12px 0;background:#f1f4f8;color:${i === 1 && n ? '#ac2921' : navy};font-size:13px"><b style="font-size:24px">${n}</b><br>${l}</td>`).join('')}</tr></table>
    <table class="steps" style="${table};margin-top:18px"><tr><th scope="col" width="44%" style="${th}">Record &amp; next step</th><th scope="col" style="${th}">Waiting on</th><th scope="col" style="${th}">Due (EAT)</th></tr>`;
    for (const i of items.slice(0, 30)) {
      const url = mailLink(i.href);
      text.push([i.ref, i.action, i.owner, dueLabel(i.due), url].join(' · '));
      content += `<tr><td style="${cell}"><a href="${esc(url)}" style="font-weight:bold;color:#164b80">${esc(i.ref)}</a><br>${esc(i.action)}</td><td style="${cell}"><b class="mobile-label" style="display:none;mso-hide:all">Waiting on &nbsp;</b>${esc(i.owner)}</td><td style="${cell};color:${late(i) ? '#ac2921' : navy}"><b class="mobile-label" style="display:none;mso-hide:all">${i.due ? 'Due &nbsp;' : ''}</b>${late(i) ? '<b>Overdue</b> ' : ''}${esc(dueLabel(i.due))}</td></tr>`;
    }
    content += '</table>';
    if (items.length > 30) {
      text.push('Showing the first 30 items by deadline.');
      content += '<p>Showing the first 30 items by deadline.</p>';
    }
  } else if (m.details?.length) {
    content = `<table style="${table}">`;
    for (const [key, value] of m.details) {
      if (!value) continue;
      text.push(key + ': ' + value);
      content += `<tr><th scope="row" width="33%" style="${th}">${esc(key)}</th><td style="${cell}">${key === 'Priority' && ['High', 'Critical'].includes(value) ? '<strong style="color:#a33415">' + esc(value) + '</strong>' : esc(value)}</td></tr>`;
    }
    content += '</table>';
  }
  text.push(m.label + ' · ' + link);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(m.heading)}</title>
<style>@media screen and (max-width:500px){
.steps tr:first-child{display:none!important}
.steps td{display:block!important;padding:4px 10px!important;border:0!important}
.steps td:first-child{border-top:1px solid #ccd6e1!important;padding-top:12px!important}
.steps td:last-child{padding-bottom:12px!important}
.steps .mobile-label{display:inline!important}
}</style></head>
<body style="background:#eef2f6;margin:0;padding:0">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${esc(m.instruction)}</div>
<table role="presentation" cellpadding="0" cellspacing="0" style="${table}"><tr><td align="center" style="padding:16px 4px">
<!--[if mso]><table role="presentation" width="620"><tr><td><![endif]-->
<table role="presentation" cellpadding="0" cellspacing="0" bgcolor="#ffffff" style="${table};max-width:620px;background:#fff;color:${navy};font:16px/24px Arial,sans-serif">
<tr><td bgcolor="${navy}" style="background:${navy};padding:18px 20px;border-bottom:4px solid ${gold}">
<table role="presentation" style="${table};color:white;font-family:Arial,sans-serif"><tr>
<td width="38" height="38" bgcolor="${gold}" align="center" style="font-size:21px;color:${navy}"><b>${esc(m.org.charAt(0).toUpperCase())}</b></td>
<td style="padding-left:12px;line-height:18px;font-size:16px"><b>${esc(m.org)}</b><br><span style="font-size:12px;color:#dbe4ed">Engineering</span></td>
<td align="right" style="letter-spacing:1px;font-size:11px;color:#fff">${esc(m.category.toUpperCase())}</td></tr></table></td></tr>
<tr><td style="padding:24px 20px;overflow-wrap:anywhere;font:16px/24px Arial,sans-serif">
<b style="font-size:12px;letter-spacing:1px;color:#805806">${esc(m.tag ?? 'ACTION REQUIRED')}</b>
<h1 style="font: bold 24px/30px Arial,sans-serif;margin:6px 0 16px">${esc(m.heading)}</h1>
<p style="margin:0 0 18px">${esc(greeting)}<br>${esc(m.instruction)}</p>${content}
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td height="22"></td></tr><tr>
<td bgcolor="${navy}" style="background:${navy};border-radius:5px;mso-padding-alt:13px 20px">
<a style="display:inline-block;padding:13px 20px;font: bold 15px Arial,sans-serif;color:#fff;text-decoration:none" href="${esc(link)}">${esc(m.label)} &nbsp; &rarr;</a>
</td></tr></table></td></tr>
<tr><td style="padding:14px 20px;background:#f7f8fa;color:#516078;font:13px/20px Arial,sans-serif">Sign in to <a href="${esc(link)}" style="color:#164b80">engr.murikah.com</a> to review this securely. All times are EAT.</td></tr>
</table><!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
  return { html, text: text.join('\n\n') };
}
