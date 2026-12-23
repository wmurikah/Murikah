-- Read-only. Each row is one Engr scheduled message. Times are EAT.
SELECT n.subject,n.template_key,n.status,
 datetime(n.created_at,'+3 hours') AS queued_eat,
 datetime(coalesce(d.accepted_at,(SELECT max(a.created_at) FROM audit_logs a
   WHERE a.org_id=n.org_id AND a.entity_type='notification' AND a.entity_id=n.id
     AND a.action='notification.sent')),'+3 hours') AS accepted_eat,
 d.receipt,datetime(d.receipt_at,'+3 hours') AS receipt_eat,
 d.provider_id,d.review,n.error
FROM notifications n
JOIN organisations o ON o.id=n.org_id
LEFT JOIN email_delivery d ON d.notification_id=n.id
WHERE n.channel='EMAIL' AND n.template_key LIKE 'scheduled.%'
 AND o.parent_org_id IS NULL AND lower(trim(o.name)) IN ('hass','hass group')
 AND date(n.created_at,'+3 hours')>=date('now','+3 hours','-2 days')
ORDER BY n.created_at DESC,n.template_key,n.subject;
