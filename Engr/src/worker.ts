import { scanEmailSchedule } from './lib/engr/notify/schedule';
import astro from '@astrojs/cloudflare/entrypoints/server';
import { getEngrEnv } from './lib/engr/env';
import { getDeliveryEnv } from './lib/engr/notify/env';
import { getDb } from './lib/engr/db';
import { ensureLedger } from './lib/engr/notify/delivery';
import { runDispatch } from './lib/engr/notify/dispatch';
import { scanWorkflowAlerts } from './lib/engr/workflow/alerts';
import { runPmScan } from './lib/engr/workflow/pmScan';
import { systemClock } from './lib/engr/time';
import { loginEndpointRedirect } from './lib/engr/routing';
import { allowedFormMutation } from './lib/engr/auth/formOrigin';

const DAILY_PM_CRON = '0 3 * * *';
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const host = (request.headers.get('host') ?? url.host).split(':')[0].toLowerCase();
    if (
      !(
        host === 'engr.murikah.com' ||
        host.endsWith('.engr.murikah.com') ||
        host === 'engr.localhost' ||
        host.endsWith('.engr.localhost') ||
        host === 'localhost' ||
        host === '127.0.0.1'
      )
    )
      return new Response('Not found', { status: 404 });
    if (!allowedFormMutation(request)) {
      return new Response('Form submission forbidden', {
        status: 403,
        headers: { 'cache-control': 'no-store' },
      });
    }
    if (url.pathname.startsWith('/__astro')) return astro.fetch(request, env, ctx);
    const earlyLoginRedirect = loginEndpointRedirect(url.pathname, request.method);
    if (earlyLoginRedirect) {
      return new Response(null, {
        status: 303,
        headers: {
          location: new URL(earlyLoginRedirect, url).toString(),
          'cache-control': 'no-store',
          'x-mrk-host': host,
          'x-mrk-branch': 'app-login-recovery',
        },
      });
    }
    if (
      !url.pathname.startsWith('/_') &&
      !/\.[a-z0-9]+$/i.test(url.pathname) &&
      url.pathname !== '/engr' &&
      !url.pathname.startsWith('/engr/')
    )
      url.pathname = '/engr' + (url.pathname === '/' ? '' : url.pathname);
    const response = await astro.fetch(new Request(url, request), env, ctx);
    const failedLoginRedirect = loginEndpointRedirect(
      url.pathname,
      request.method,
      response.status,
    );
    if (failedLoginRedirect) {
      return new Response(null, {
        status: 303,
        headers: {
          location: new URL(failedLoginRedirect, url).toString(),
          'cache-control': 'no-store',
          'x-mrk-host': host,
          'x-mrk-branch': 'app-login-recovery',
        },
      });
    }
    const result = new Response(response.body, response);
    result.headers.set('x-mrk-host', host);
    result.headers.set('x-mrk-branch', 'app');
    return result;
  },
  async scheduled(
    controller: ScheduledController,
    _env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      (async () => {
        try {
          const db = await getDb(getEngrEnv());
          const delivery = getDeliveryEnv();
          // Give delivery a separate subrequest budget from workflow scans.
          if (controller.cron === '* * * * *') {
            await runDispatch(db, delivery, systemClock, { limit: 200, externalLimit: 2 });
            return;
          }
          if (controller.cron === DAILY_PM_CRON) {
            await runPmScan(db, delivery, systemClock, { orgLimit: 50, scheduleLimit: 200 });
          }
          if (controller.cron !== DAILY_PM_CRON) {
            if (delivery.mode === 'production' && delivery.email) {
              try {
                await ensureLedger(db);
                await scanEmailSchedule(db, systemClock.now());
              } catch (error) {
                console.error('[engr.email] schedule scan failed', error);
              }
            }
            try {
              await scanWorkflowAlerts(db);
            } catch (error) {
              console.error('[engr.alerts] scan failed', error);
            }
          }
        } catch (err) {
          console.error('[engr.cron] scheduled run failed', err);
        }
      })(),
    );
  },
};
