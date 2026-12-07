import type { APIRoute } from 'astro';
import * as cookie from 'cookie';

export const prerender = false;

type RuntimeLocals = {
  runtime?: { env?: Record<string, string | undefined> };
};

async function readSecret(
  context: Parameters<APIRoute>[0],
  key: string,
): Promise<string | undefined> {
  const fromRuntime = (context.locals as RuntimeLocals)?.runtime?.env?.[key];
  if (fromRuntime) return fromRuntime;

  try {
    const { getSecret } = await import('astro:env/server');
    const fromAstro = getSecret(
      key as
        | 'KEYSTATIC_GITHUB_CLIENT_ID'
        | 'KEYSTATIC_GITHUB_CLIENT_SECRET'
        | 'KEYSTATIC_SECRET',
    );
    if (fromAstro) return fromAstro;
  } catch {
    /* astro:env unavailable */
  }

  if (typeof process !== 'undefined' && process.env?.[key]) {
    return process.env[key];
  }

  return undefined;
}

const encoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function encryptValue(value: string, secret: string): Promise<string> {
  if (secret.length < 32) {
    throw new Error('KEYSTATIC_SECRET must be at least 32 characters long');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const rawKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    'HKDF',
    false,
    ['deriveKey'],
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', salt, hash: 'SHA-256', info: new Uint8Array(0) },
    rawKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(value),
  );
  const full = new Uint8Array(16 + 12 + encrypted.byteLength);
  full.set(salt);
  full.set(iv, 16);
  full.set(new Uint8Array(encrypted), 28);
  return base64UrlEncode(full);
}

type GithubToken = {
  access_token: string;
  expires_in: number;
  refresh_token: string;
  refresh_token_expires_in: number;
};

function normalizeToken(data: Record<string, unknown>): GithubToken | null {
  const access_token =
    typeof data.access_token === 'string' ? data.access_token : null;
  if (!access_token) return null;

  const expires_in =
    typeof data.expires_in === 'number'
      ? data.expires_in
      : typeof data.expires_in === 'string'
        ? Number(data.expires_in)
        : 28800;

  const refresh_token =
    typeof data.refresh_token === 'string' ? data.refresh_token : access_token;

  const refresh_token_expires_in =
    typeof data.refresh_token_expires_in === 'number'
      ? data.refresh_token_expires_in
      : typeof data.refresh_token_expires_in === 'string'
        ? Number(data.refresh_token_expires_in)
        : 60 * 60 * 24 * 180;

  if (!Number.isFinite(expires_in) || !Number.isFinite(refresh_token_expires_in)) {
    return null;
  }

  return {
    access_token,
    expires_in,
    refresh_token,
    refresh_token_expires_in,
  };
}

/** Keystatic expects refresh_token; GitHub App tanpa "Expire user authorization tokens" tidak mengirimnya. */
async function handleOauthCallback(
  context: Parameters<APIRoute>[0],
  clientId: string,
  clientSecret: string,
  secret: string,
): Promise<Response> {
  const url = context.url;
  const errorDescription = url.searchParams.get('error_description');
  const error = url.searchParams.get('error');
  if (errorDescription) {
    return new Response(
      `An error occurred when trying to authenticate with GitHub:\n${errorDescription}${
        error === 'redirect_uri_mismatch'
          ? '\n\nTambah callback URL: https://berkah-koper.com/api/keystatic/github/oauth/callback'
          : ''
      }`,
      { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } },
    );
  }

  const code = url.searchParams.get('code');
  if (!code) {
    return new Response('Bad Request: missing code', { status: 400 });
  }

  const redirectUri = `${url.origin}/api/keystatic/github/oauth/callback`;
  const tokenUrl = new URL('https://github.com/login/oauth/access_token');
  tokenUrl.searchParams.set('client_id', clientId);
  tokenUrl.searchParams.set('client_secret', clientSecret);
  tokenUrl.searchParams.set('code', code);
  tokenUrl.searchParams.set('redirect_uri', redirectUri);

  const tokenRes = await fetch(tokenUrl, {
    method: 'POST',
    headers: { Accept: 'application/json' },
  });
  const raw = (await tokenRes.json()) as Record<string, unknown>;

  if (!tokenRes.ok || raw.error) {
    return new Response(
      [
        'Authorization failed',
        '',
        `HTTP: ${tokenRes.status}`,
        `GitHub: ${JSON.stringify(raw, null, 2)}`,
        '',
        'Periksa KEYSTATIC_GITHUB_CLIENT_SECRET di Cloudflare vs GitHub App → Client secrets.',
        'Callback URL harus: https://berkah-koper.com/api/keystatic/github/oauth/callback',
      ].join('\n'),
      { status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' } },
    );
  }

  const tokenData = normalizeToken(raw);
  if (!tokenData) {
    return new Response(
      [
        'Authorization failed — token GitHub tidak lengkap.',
        '',
        `GitHub: ${JSON.stringify(raw, null, 2)}`,
        '',
        'Di GitHub App → Optional features: aktifkan "Expire user authorization tokens", lalu coba login lagi.',
      ].join('\n'),
      { status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' } },
    );
  }

  const secure = true;
  const headers = new Headers();
  headers.set('Location', '/keystatic');
  headers.append(
    'Set-Cookie',
    cookie.serialize('keystatic-gh-access-token', tokenData.access_token, {
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: tokenData.expires_in,
      expires: new Date(Date.now() + tokenData.expires_in * 1000),
    }),
  );
  headers.append(
    'Set-Cookie',
    cookie.serialize(
      'keystatic-gh-refresh-token',
      await encryptValue(tokenData.refresh_token, secret),
      {
        sameSite: 'lax',
        secure,
        httpOnly: true,
        path: '/',
        maxAge: tokenData.refresh_token_expires_in,
        expires: new Date(Date.now() + tokenData.refresh_token_expires_in * 1000),
      },
    ),
  );

  return new Response(null, { status: 302, headers });
}

/** Keystatic API for Cloudflare — secrets from runtime.env / astro:env. */
export const ALL: APIRoute = async (context) => {
  try {
    const clientId = await readSecret(context, 'KEYSTATIC_GITHUB_CLIENT_ID');
    const clientSecret = await readSecret(
      context,
      'KEYSTATIC_GITHUB_CLIENT_SECRET',
    );
    const secret = await readSecret(context, 'KEYSTATIC_SECRET');

    if (!clientId || !clientSecret || !secret) {
      return new Response(
        JSON.stringify({
          error: 'Missing Keystatic env on Cloudflare',
          KEYSTATIC_GITHUB_CLIENT_ID: Boolean(clientId),
          KEYSTATIC_GITHUB_CLIENT_SECRET: Boolean(clientSecret),
          KEYSTATIC_SECRET: Boolean(secret),
          hint: 'Secrets ada di Settings → Retry deployment supaya Worker baru dapat env.',
        }),
        { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } },
      );
    }

    if (context.url.pathname.includes('/github/oauth/callback')) {
      return handleOauthCallback(context, clientId, clientSecret, secret);
    }

    const [{ makeHandler }, { default: config }] = await Promise.all([
      import('@keystatic/astro/api'),
      import('../../keystatic.config'),
    ]);

    const handler = makeHandler({ config, clientId, clientSecret, secret });
    return await handler(context);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    return new Response(
      JSON.stringify({ error: 'Keystatic API failed', message, stack }),
      { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } },
    );
  }
};

export const all = ALL;
