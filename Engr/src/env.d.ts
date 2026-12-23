/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />
/// <reference types="@cloudflare/workers-types" />

// Cloudflare Worker bindings, declared under the `Cloudflare.Env` namespace, // the same shape `wrangler types` generates, and the type behind
// `import { env } from 'cloudflare:workers'`. Kept in sync with wrangler.jsonc.
declare namespace Cloudflare {
  interface Env {
    /** Static assets binding, serves prerendered marketing pages from dist/. */
    ASSETS: Fetcher;
    /**
     * KV for API rate-limit counters. Optional and unbound on the preview
     * deploy: src/lib/rate-limit.ts skips limiting when it is absent, so the
     * endpoints keep working. Re-add the binding in wrangler.jsonc to enforce
     * limits. (The ASSETS_BUCKET R2 binding was likewise removed for the preview,
     * no code on main referenced it, and returns with the feature that needs it.)
     */
    CACHE?: KVNamespace;

    /**
     * KV for the GRC cache-aside layer (Build Prompt 42), and the default
     * backend for it. Optional and unbound on the preview deploy, exactly like
     * CACHE above: src/lib/grc/cache falls back to an in-isolate cache with
     * lifetimes clamped to a few seconds when nothing is bound, so the app is
     * correct either way and simply does less caching. Create and bind it with
     *   wrangler kv namespace create GRC_CACHE
     * then add the binding to wrangler.jsonc. GRC_CACHE is preferred; the
     * existing CACHE namespace is used when only that one is bound (the key
     * prefixes never collide with the rate limiter's).
     */
    GRC_CACHE?: KVNamespace;

    /**
     * The documented swap: an external Upstash Redis, reached over HTTP. Set
     * both and src/lib/grc/cache uses Redis instead of KV, with no call site
     * change. Runtime secrets, never committed:
     *   wrangler secret put GRC_CACHE_REDIS_URL
     *   wrangler secret put GRC_CACHE_REDIS_TOKEN
     */
    GRC_CACHE_REDIS_URL?: string;
    GRC_CACHE_REDIS_TOKEN?: string;

    // Secrets (set via `wrangler secret put` in prod; `.dev.vars` locally).
    TURSO_DATABASE_URL: string;
    TURSO_AUTH_TOKEN: string;
    RESEND_API_KEY?: string;
    CONTACT_NOTIFY_EMAIL?: string;
    RESEND_FROM_EMAIL?: string;

    // Engineering Rhythm (Murikah Labs) product, its own Turso database and
    // session secret, namespaced so they never clash with the marketing site.
    // Optional here so the marketing preview typechecks without them; the engr
    // env accessor throws at runtime when any is missing.
    TURSO_ENGR_DATABASE_URL?: string;
    TURSO_ENGR_AUTH_TOKEN?: string;
    ENGR_SESSION_SECRET?: string;
    /** Base64-encoded 32-byte AES-GCM key for authenticator secrets. */
    ENGR_MFA_ENCRYPTION_KEY?: string;
    /** Separate Base64-encoded 32-byte AES-GCM key for queued auth emails. */
    ENGR_AUTH_MESSAGE_KEY?: string;
    /** Comma-separated exact HTTPS file hosts allowed for Engineering request links. */
    ENGR_ATTACHMENT_ALLOWED_HOSTS?: string;

    // GRC platform product, its own Turso database (hassaudit) and session
    // secret, namespaced so they never clash with engr or the marketing site.
    // Optional here so the marketing preview typechecks without them; the grc
    // env accessor throws at runtime when any is missing.
    TURSO_GRC_DATABASE_URL?: string;
    TURSO_GRC_AUTH_TOKEN?: string;
    GRC_SESSION_SECRET?: string;

    // GRC notification delivery via Microsoft Graph (Outlook), sent as the
    // delegated mailbox an admin connects once on Settings -> Email. All
    // optional: the dispatcher's production gate keeps automated queue sends
    // off unless GRC_ENV is 'production' and the Graph app credentials are
    // present, so a preview or local run drains as a dry-run and a queued row
    // is left PENDING. The refresh token normally lives sealed in the database
    // (minted by the connect flow); GRAPH_REFRESH_TOKEN is an optional
    // operator-provided seed. Set as Worker secrets or in .dev.vars per
    // grc/docs/outlook-email-setup.md; never committed.
    GRC_ENV?: string; // 'production' enables real queue sends; anything else is dry-run
    GRAPH_CLIENT_ID?: string;
    GRAPH_CLIENT_SECRET?: string;
    GRAPH_REFRESH_TOKEN?: string;
    GRC_MAIL_SENDER?: string; // the connected mailbox, hassaudit@outlook.com

    // GRC AI assistance provider API keys. Held only as Worker secrets, never in
    // the database; the config module shows only a masked tail. Absent keys leave
    // that provider unconfigured and the AI features degrade gracefully.
    AI_API_KEY_OPENAI?: string;
    AI_API_KEY_ANTHROPIC?: string;
    AI_API_KEY_GOOGLE_AI?: string;

    // GRC evidence storage on Cloudflare R2 (Build Prompt 11). The bucket binding
    // and the S3 presign credentials are optional so the preview deploys with no
    // pre-created bucket; when absent, evidence upload and download report that
    // storage is not configured and the rest of the app is unaffected. The binding
    // gives head/get/put/delete; the S3 credentials sign the presigned URLs that
    // carry the large object bytes directly between the client and R2. Secrets are
    // Worker secrets or .dev.vars, never committed.
    EVIDENCE_BUCKET?: R2Bucket;
    R2_ACCOUNT_ID?: string;
    R2_ACCESS_KEY_ID?: string;
    R2_SECRET_ACCESS_KEY?: string;
    R2_BUCKET?: string; // the bucket name used in the S3 presign path

    // Per-organisation evidence storage connectors (Build Prompt 51). These are
    // the platform's OAuth application registrations, identifying Murikah to each
    // provider; they are the same for every customer, so they are Worker secrets.
    // The per-organisation refresh token is sealed in storage_connections, never
    // here. Absent credentials leave that provider unconnectable and the settings
    // screen says so. The Microsoft app falls back to the Outlook GRAPH_* pair,
    // since one Entra registration can carry both scope sets. See
    // grc/docs/storage-setup.md.
    SHAREPOINT_CLIENT_ID?: string;
    SHAREPOINT_CLIENT_SECRET?: string;
    DROPBOX_CLIENT_ID?: string;
    DROPBOX_CLIENT_SECRET?: string;

    // Read-only Google Drive credential for reading and migrating existing
    // Drive-backed evidence (never writing). OAuth2 refresh-token flow from the
    // Worker, scope drive.readonly. Optional; absent leaves Drive files unreadable
    // until provisioned. Worker secrets only, never committed.
    GDRIVE_CLIENT_ID?: string;
    GDRIVE_CLIENT_SECRET?: string;
    GDRIVE_REFRESH_TOKEN?: string;

    // Engineering Rhythm notification dispatcher. All optional: absent or a
    // non-production ENGR_ENV keeps external messages queued and never contacts
    // a provider. Secrets are set as Worker secrets or in .dev.vars.
    ENGR_ENV?: string; // 'production' enables configured external providers
    AT_USERNAME?: string; // Africa's Talking
    AT_API_KEY?: string;
    AT_SENDER_ID?: string;
    EMAIL_API_KEY?: string; // transactional email provider (Resend)
    EMAIL_FROM?: string; // verified sender address
    ENGR_CRON_SECRET?: string; // guards the internal cron endpoints
    ENGR_RESEND_SIGNING_SECRET?: string;
    ENGR_WEBHOOK_SECRET?: string; // verifies provider delivery-receipt webhooks

    // Plain vars.
    PUBLIC_SITE_URL?: string;
  }
}

// Global Env used by the adapter's Worker handler mirrors Cloudflare.Env.
interface Env extends Cloudflare.Env {}

// Astro.locals, the v14 adapter exposes the execution context as `cfContext`.
type Runtime = import('@astrojs/cloudflare').Runtime;
declare namespace App {
  interface Locals extends Runtime {
    /** One Turso client initialization per request, shared by middleware, page and layout. */
    engrDb?: Promise<import('@libsql/client/web').Client>;
    /**
     * Engineering Rhythm request context, attached by src/middleware.ts for
     * authenticated /engr requests. Absent on the marketing site. The org is
     * resolved from the session, so every downstream query scopes by orgId.
     */
    engr?: {
      userId: string;
      /** The acting organisation: the home org, or another organisation a platform owner switched into. Every query scopes by this. */
      orgId: string;
      /** The user's home organisation. Equals orgId unless a platform owner is acting inside another organisation. */
      homeOrgId: string;
      orgSlug: string;
      /** Display fields; absent on a session minted before they were added. */
      orgName?: string;
      userName?: string;
      userEmail?: string;
      /** True for a platform owner; only they may switch the acting organisation. */
      isPlatformOwner: boolean;
      /** The organisations a platform owner may switch between (all customers); empty for every other user. */
      switchable: { id: string; name: string; slug: string }[];
      roles: string[];
      perms: string[];
      /** Read from the current account and signed session by middleware. */
      mfaEnabled: boolean;
      /** Live organisation policy; defaults to enforced. */
      mfaEnforced: boolean;
      mfaVerifiedAt: number;
      can: (key: string) => boolean;
    };

    /**
     * The visitor-facing host and root-relative path on the Engineering Rhythm
     * subdomain, captured by the middleware before it rewrites the request to the
     * internal /engr route. Anything building a canonical link or highlighting
     * the active nav reads these, since Astro.url reflects the rewritten path.
     */
    engrHost?: string;
    engrPath?: string;
  }
}
