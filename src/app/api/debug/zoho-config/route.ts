import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/server/auth';
import { getZohoOAuthConfig, normalizeRedirectUri } from '@/lib/zoho-oauth';

export const dynamic = 'force-dynamic';

export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const role = (session.user as any).role;
  if (role !== 'admin') {
    return NextResponse.json({ error: 'Forbidden: Admin access required.' }, { status: 403 });
  }

  const { clientId, clientSecret, redirectUri, accountsUrl, mailApiUrl } = getZohoOAuthConfig();

  return NextResponse.json({
    clientIdConfigured: Boolean(clientId),
    clientIdPrefix: clientId ? clientId.substring(0, 12) + '...' : undefined,
    clientSecretConfigured: Boolean(clientSecret),
    redirectUriConfigured: Boolean(redirectUri),
    redirectUri,
    accountsUrl,
    mailApiUrl,
    nextauthUrl: process.env.NEXTAUTH_URL,
    zohoRedirectUriEnv: process.env.ZOHO_REDIRECT_URI,
    timestamp: new Date().toISOString(),
  });
}
