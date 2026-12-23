# Engineering notification delivery rollout

Provider credentials are platform secrets. They are configured once in Cloudflare by a platform operator and are never stored in Turso or exposed to an organisation administrator. Organisation administrators use **Administration → Notification settings** to enable channels, set quiet hours, and set an SMS cap.

## First-time provider setup

1. Deploy the code containing the fail-closed dispatcher.
2. Confirm **Administration → Notification settings** says external delivery is not enabled and that queued email/SMS remains queued.
3. Configure one provider at a time in Cloudflare **Settings → Variables and secrets → Production**.
4. Set `ENGR_ENV` to the plain-text value `production` only when at least one provider is complete.
5. Redeploy, then confirm the provider is shown as **Ready** on the settings page.
6. Enable that channel for one test organisation and generate a real workflow alert.
7. Check **Notifications** and the provider dashboard before enabling it for more organisations.

`https://engr.murikah.com/api/health` reports database/schema readiness and whether email and SMS are `ready` or safely `held`. It never returns credential values.

## Email with Resend

Add these Production runtime values to the `murikah-engr` Worker:

| Name            | Type     | Value                                                                       |
| --------------- | -------- | --------------------------------------------------------------------------- |
| `EMAIL_API_KEY` | Secret   | Resend API key                                                              |
| `EMAIL_FROM`    | Variable | Verified sender, for example `Engineering Rhythm <engineering@murikah.com>` |

The sender/domain must be verified in Resend before testing.

## SMS with Africa's Talking

Add these Production runtime values:

| Name           | Type     | Value                                 |
| -------------- | -------- | ------------------------------------- |
| `AT_USERNAME`  | Secret   | Africa's Talking application username |
| `AT_API_KEY`   | Secret   | Africa's Talking API key              |
| `AT_SENDER_ID` | Variable | Approved sender ID                    |

Use production credentials rather than the Africa's Talking sandbox when `ENGR_ENV=production`.

## Runtime and callback controls

Add:

| Name                  | Type     | Purpose                                            |
| --------------------- | -------- | -------------------------------------------------- |
| `ENGR_ENV`            | Variable | Exact value `production` enables external delivery |
| `ENGR_CRON_SECRET`    | Secret   | Protects manual cron endpoints                     |
| `ENGR_WEBHOOK_SECRET` | Secret   | Protects delivery receipt callbacks                |
| `ENGR_RESEND_SIGNING_SECRET` | Secret | Signing secret supplied by Resend for this endpoint |

## Upgrade an existing Engr deployment

1. Run [015 in Turso](sql/015_email_delivery.sql). This adds a delivery table and index. It preserves notification IDs, the queue, and the existing 014 schedule. The Worker can also create the table and index on its first scheduled run. Leave the existing Resend account and key in place during recovery.
2. Deploy Engr. Confirm the Cloudflare cron triggers in the built configuration include `* * * * *` for delivery, `*/5 * * * *` for scheduling and `0 3 * * *` for the daily maintenance scan. Allow for Cloudflare trigger propagation.
3. In Resend add `https://engr.murikah.com/api/webhooks/notifications/resend` for `email.delivered`, `email.bounced`, `email.failed` and `email.suppressed`. Save its signing secret as `ENGR_RESEND_SIGNING_SECRET` in the Engr Worker. The other providers retain their existing shared secret. A missing Resend signing secret prevents receipt verification. Sending still works.
4. Check **Administration → Audit history → Notification delivery** or run the [read-only check](sql/015_email_check.sql). Acceptance means Resend took the message. Delivery means a recipient mail server accepted it. Check Resend for individual CC outcomes. An email can be accepted even if no delivery receipt has arrived.

The Worker processes up to two external notifications per minute, prioritising account access, manager summaries and escalations. Due actions are selected in groups of up to six stages per five-minute scan. Each email is checked against current work before sending. Empty or expired daily summaries and stale actions are suppressed. The next reminder for the same pending stage uses its last accepted send time and the configured interval.

A three-minute lease prevents two workers handling the same item. Recovery uses the original Resend idempotency key within 23 hours of the initial attempt, allowing a margin before the provider's 24-hour window. The old dispatcher's scheduled claims without an acceptance record are checked after five minutes. Confirmed messages are excluded. Check **Unconfirmed** rows in Resend before taking any action, including when the provider rejects a changed payload. Never reset the entire queue or change keys to bypass a conflict.

Under **Administration → Notification settings**, the two Hass CC switches default to enabled. Operational CC is visible, including to the addressed contractor. Only active staff of the same Hass organisation with an exact `@hasspetroleum.com` address are included. Contractor and external technician identities are excluded. Access links still enforce permissions. Authentication, financial decisions, restricted projects and private management summaries are excluded from broad CC.
