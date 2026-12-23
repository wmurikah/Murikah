import type { Client } from '@libsql/client/web';
import type { OutboundNotification } from './channels/types.ts';
import type { EmailPolicy } from './emailPolicy.ts';

// Internal recipients must be active members of this Hass organisation.
// A portal link or vendor address overrides the email domain, even for a
// dual-role account. Only operational templates can opt into broad CC.
export async function staffCopies(
  db: Client,
  n: OutboundNotification,
  to: string,
  p: EmailPolicy,
  external: boolean,
) {
  const kind = n.entityType ?? '',
    key = n.templateKey ?? '';
  if (external ? !p.ccContractor : !p.ccInternal) return [];
  if (
    ![
      'work_order',
      'service_request',
      'asset_transfer',
      'pm_occurrence',
      'pm_schedule',
      'rfq',
    ].includes(kind) ||
    !/^(scheduled\.(before|overdue|pending|escalation)$|requests?\.|workorder\.|pm[._]|transfer\.|asset_transfer\.|rfq\.(invited|reminder)$)/.test(
      key,
    ) ||
    /invoice|payment|cost|bill|quote|award|approval|procurement/.test(key)
  )
    return [];
  if (
    kind === 'rfq' &&
    /award|evaluat|price|cost|procurement|approv/i.test(
      [n.subject, n.mail?.heading, n.mail?.instruction].join(' '),
    )
  )
    return [];
  const main = to.trim().toLowerCase();
  const domain = /^[a-z0-9._%+'-]+@hasspetroleum\.com$/;
  if (!external && !domain.test(main)) return [];
  // When one event has several direct recipients, send one staff copy on
  // the first primary and keep all primary recipients off the CC list.
  const data = await db.execute({
    sql: `SELECT DISTINCT lower(trim(u.email)) AS address FROM users u
    JOIN organisations o ON o.id=u.org_id AND o.parent_org_id IS NULL AND lower(trim(o.name)) IN ('hass','hass group')
    WHERE u.org_id=? AND u.status='ACTIVE' AND u.deleted_at IS NULL AND lower(trim(u.email)) LIKE '%@hasspetroleum.com'
    AND NOT EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id
        WHERE ur.user_id=u.id AND r.code IN ('CONTRACTOR','TECHNICIAN'))
    AND NOT EXISTS(SELECT 1 FROM contractors c WHERE c.org_id=u.org_id AND
        (c.portal_user_id=u.id OR lower(trim(c.email))=lower(trim(u.email))))
    AND NOT EXISTS(SELECT 1 FROM technicians t WHERE t.org_id=u.org_id AND
        (t.portal_user_id=u.id OR lower(trim(t.email))=lower(trim(u.email))))
    AND (lower(trim(u.email))=? OR NOT EXISTS (
      SELECT 1 FROM notifications n JOIN notifications other
        ON other.org_id=n.org_id AND other.entity_type=n.entity_type AND other.entity_id=n.entity_id
        AND other.channel='EMAIL' AND other.body=n.body AND other.id<>n.id
      WHERE n.id=? AND (
        (other.template_key=n.template_key AND (other.rowid<n.rowid OR other.recipient_user_id=u.id))
        OR (other.template_key='scheduled.copy' AND other.recipient_user_id=u.id AND
          (other.status<>'QUEUED' OR EXISTS(SELECT 1 FROM email_delivery ed WHERE ed.notification_id=other.id)))
      )
      AND (n.template_key LIKE 'scheduled.%' OR abs(julianday(n.created_at)-julianday(other.created_at))<1.0/86400)))
    AND NOT EXISTS(SELECT 1 FROM project_tasks p WHERE p.org_id=u.org_id AND
        ((?='work_order' AND p.order_id=?) OR (?='service_request' AND p.request_id=?)))
    ORDER BY address`,
    args: [n.orgId, main, n.id, kind, n.entityId, kind, n.entityId],
  });
  const emails = data.rows.map((r) => String(r.address)).filter((e) => domain.test(e));
  if (!external && !emails.includes(main)) return [];
  return emails.filter((e) => e !== main);
}
