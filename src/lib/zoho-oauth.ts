import crypto from 'crypto';
import prisma from './prisma';
import { encrypt, decrypt } from './encryption';

export interface ZohoOAuthState {
  tenantId: string;
  boardId?: string;
  loginEmail?: string;
  redirectUri?: string;
  timestamp: number;
}

export function normalizeRedirectUri(rawUri: string): string {
  if (!rawUri) return '';
  let cleaned = rawUri.trim().replace(/([^:])\/{2,}/g, '$1/');
  if (!cleaned.includes('/api/auth/zoho/callback')) {
    cleaned = `${cleaned.replace(/\/$/, '')}/api/auth/zoho/callback`;
  }
  return cleaned.replace(/([^:])\/{2,}/g, '$1/');
}

function getOAuthSecret(): string {
  return process.env.ENCRYPTION_KEY || process.env.NEXTAUTH_SECRET || 'kanban-crm-oauth-secret-signing-key';
}

export function signOAuthState(payload: ZohoOAuthState): string {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', getOAuthSecret()).update(data).digest('base64url');
  return `${data}.${signature}`;
}

export function verifyOAuthState(state: string): ZohoOAuthState | null {
  try {
    const [data, signature] = state.split('.');
    if (!data || !signature) return null;

    const expectedSig = crypto.createHmac('sha256', getOAuthSecret()).update(data).digest('base64url');
    if (signature.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) {
      return null;
    }

    const payload: ZohoOAuthState = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!payload.timestamp || Date.now() - payload.timestamp > 15 * 60 * 1000) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function getZohoOAuthConfig() {
  const clientId = process.env.ZOHO_CLIENT_ID || '';
  const clientSecret = process.env.ZOHO_CLIENT_SECRET || '';
  const redirectUri = normalizeRedirectUri(process.env.ZOHO_REDIRECT_URI || '');
  const accountsUrl = process.env.ZOHO_ACCOUNTS_URL || 'https://accounts.zoho.com';
  const mailApiUrl = process.env.ZOHO_MAIL_API_URL || 'https://mail.zoho.com';

  return { clientId, clientSecret, redirectUri, accountsUrl, mailApiUrl };
}

export function buildZohoAuthUrl(state: string, customRedirectUri?: string): string {
  const { clientId, redirectUri, accountsUrl } = getZohoOAuthConfig();
  const effectiveRedirectUri = normalizeRedirectUri(customRedirectUri || redirectUri);
  const params = new URLSearchParams({
    scope: 'ZohoMail.messages.ALL,ZohoMail.accounts.READ,ZohoMail.folders.READ,ZohoMail.organization.groups.READ,ZohoMail.organization.accounts.READ,email',
    client_id: clientId,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    redirect_uri: effectiveRedirectUri,
    state,
  });
  return `${accountsUrl.replace(/\/$/, '')}/oauth/v2/auth?${params.toString()}`;
}

export async function exchangeZohoCode(code: string, customRedirectUri?: string): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
}> {
  const { clientId, clientSecret, redirectUri, accountsUrl } = getZohoOAuthConfig();
  const effectiveRedirectUri = normalizeRedirectUri(customRedirectUri || redirectUri);
  const url = `${accountsUrl.replace(/\/$/, '')}/oauth/v2/token`;

  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: effectiveRedirectUri,
    code,
  });

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });

  const responseText = await res.text();
  let data: any;
  try {
    data = JSON.parse(responseText);
  } catch {
    data = { error: 'invalid_response', error_description: responseText };
  }

  if (!res.ok || data.error) {
    const errorDetail = {
      status: res.status,
      error: data.error,
      error_description: data.error_description,
      redirect_uri_used: effectiveRedirectUri,
      client_id_prefix: clientId ? clientId.substring(0, 12) + '...' : undefined,
    };
    console.error('[Zoho OAuth] Token exchange failed:', errorDetail);
    throw new Error(
      data.error_description || data.error || `HTTP ${res.status}`,
      { cause: errorDetail }
    );
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: Number(data.expires_in) || 3600,
  };
}

export interface ZohoMailAccountInfo {
  email: string;
  displayName?: string;
  accountId?: string;
  isPrimary?: boolean;
  isSharedMailbox?: boolean;
}
export async function fetchZohoSharedMailboxes(
  accessToken: string,
  accountList?: any[]
): Promise<ZohoMailAccountInfo[]> {
  const { mailApiUrl } = getZohoOAuthConfig();
  const baseUrl = mailApiUrl.replace(/\/$/, '');
  const sharedMailboxes: ZohoMailAccountInfo[] = [];
  const seenEmails = new Set<string>();

  const redactToken = (token: string | undefined): string => {
    if (!token) return '';
    return token.substring(0, 8) + '...' + token.substring(token.length - 4);
  };

  try {
    let dataList = accountList;
    let rawAccountsJson: string | undefined;

    // Step 1: Fetch /api/accounts with raw response logging
    if (!dataList) {
      const mailRes = await fetch(`${baseUrl}/api/accounts`, {
        headers: { Authorization: `Zoho-oauthtoken ${redactToken(accessToken)}` },
      });
      if (!mailRes.ok) {
        const errText = await mailRes.text().catch(() => '');
        console.error(`[Zoho Shared Mailbox] /api/accounts HTTP ${mailRes.status}: ${errText.slice(0, 300)}`);
        return [];
      }
      rawAccountsJson = await mailRes.text();
      try {
        const json = JSON.parse(rawAccountsJson);
        console.log(`[Zoho Shared Mailbox] /api/accounts raw response (redacted):`, JSON.stringify({
          status: mailRes.status,
          dataCount: json?.data?.length ?? 0,
          dataSample: json?.data?.slice(0, 3)?.map((a: any) => ({
            accountId: a.accountId,
            type: a.type,
            primaryEmailAddress: a.primaryEmailAddress,
            incomingAddress: a.incomingAddress,
            displayName: a.displayName,
            accountName: a.accountName,
            zoid: a?.policyId?.zoid || a?.zoid,
            isShared: a.isShared,
            sendMailDetailsCount: a?.sendMailDetails?.length,
          })),
        }, null, 2));
        dataList = json.data || [];
      } catch (parseErr) {
        console.error(`[Zoho Shared Mailbox] /api/accounts JSON parse error:`, parseErr);
        return [];
      }
    } else {
      console.log(`[Zoho Shared Mailbox] Using provided account list (${dataList.length} accounts)`);
    }

    // 1. Deteksi shared mailbox langsung dari daftar /api/accounts
    const primaryEmails = new Set<string>();
    for (const acc of dataList || []) {
      const primary = acc.primaryEmailAddress || acc.incomingAddress;
      if (primary) primaryEmails.add(primary.trim().toLowerCase());
    }

    let accountsDetected = 0;

    for (const acc of dataList || []) {
      try {
        const accountType = String(acc.type || '').toUpperCase();
        const accountId = acc.accountId ? String(acc.accountId) : undefined;
        const primaryEmail = acc.primaryEmailAddress || acc.incomingAddress;
        const cleanEmail = (primaryEmail || '').trim().toLowerCase();

        // Multiple detection strategies for shared mailboxes:
        // - type === "SHARED" or "SHAREDMAILBOX"
        // - isShared === true
        // - Non-primary email with its own accountId
        // - Has mailboxId field (Zoho shared mailbox groups)
        const isSharedType = accountType === 'SHARED' || accountType === 'SHAREDMAILBOX';
        const isSharedFlag = acc.isShared === true || acc.isSharedMailbox === true;
        const hasMailboxId = Boolean(acc.mailboxId || acc.zgid);
        const isNonPrimaryWithOwnId = Boolean(accountId && cleanEmail && !primaryEmails.has(cleanEmail));

        if (accountId && cleanEmail && cleanEmail.includes('@') && (isSharedType || isSharedFlag || hasMailboxId || isNonPrimaryWithOwnId)) {
          if (!seenEmails.has(cleanEmail)) {
            seenEmails.add(cleanEmail);
            accountsDetected++;
            sharedMailboxes.push({
              email: cleanEmail,
              displayName: acc.displayName || acc.accountName || cleanEmail.split('@')[0],
              accountId,
              isPrimary: false,
              isSharedMailbox: true,
            });
            console.log(`[Zoho Shared Mailbox] Ditemukan dari /api/accounts: email=${cleanEmail}, accountId=${accountId}, type=${accountType}, isShared=${isSharedFlag}, mailboxId=${acc.mailboxId || acc.zgid}`);
          }
        }
      } catch (accErr) {
        console.warn('[Zoho OAuth] Gagal memproses account dari /api/accounts:', accErr);
      }
    }

    console.log(`[Zoho Shared Mailbox] Total shared mailbox dari /api/accounts: ${accountsDetected}`);

    // 2. Deteksi shared mailbox via organization groups
    const zoids = new Set<string>();
    for (const acc of dataList || []) {
      const zoid = acc?.policyId?.zoid || acc?.zoid;
      if (zoid && String(zoid) !== '-1' && Number(zoid) > 0) zoids.add(String(zoid));
    }

    if (zoids.size === 0 && (dataList?.length || 0) > 0) {
      console.log('[Zoho Shared Mailbox] Tidak ada zoid organisasi valid. Akun dari /api/accounts:', JSON.stringify(
        (dataList || []).map((a: any) => ({
          accountId: a.accountId,
          type: a.type,
          email: a.primaryEmailAddress || a.incomingAddress,
          displayName: a.displayName || a.accountName,
          zoid: a?.policyId?.zoid || a?.zoid,
        }))
      ));
    }

    for (const zoid of zoids) {
      try {
        console.log(`[Zoho Shared Mailbox] Mem-query organization groups untuk zoid=${zoid}`);
        const grpRes = await fetch(`${baseUrl}/api/organization/${zoid}/groups`, {
          headers: { Authorization: `Zoho-oauthtoken ${redactToken(accessToken)}` },
        });
        if (!grpRes.ok) {
          const errText = await grpRes.text().catch(() => '');
          console.warn(`[Zoho Shared Mailbox] /api/organization/${zoid}/groups HTTP ${grpRes.status}: ${errText.slice(0, 300)}`);
          continue;
        }
        const grpText = await grpRes.text();
        let grpJson: any;
        try {
          grpJson = JSON.parse(grpText);
        } catch {
          console.warn(`[Zoho Shared Mailbox] /api/organization/${zoid}/groups JSON parse error`);
          continue;
        }
        const groups = grpJson?.data?.groups || (Array.isArray(grpJson?.data) ? grpJson.data : []);
        console.log(`[Zoho Shared Mailbox] Organization groups untuk zoid=${zoid}: ${groups.length} groups`);

        for (const g of groups) {
          try {
            const mailboxId = g?.groupAdminSettings?.mailboxId || g?.mailboxId || g?.zgid || g?.groupId;
            const rawEmail = g?.emailId || g?.groupEmailId || g?.email;
            if (!mailboxId || typeof rawEmail !== 'string' || !rawEmail.includes('@')) continue;

            const cleanEmail = rawEmail.trim().toLowerCase();
            if (!seenEmails.has(cleanEmail)) {
              seenEmails.add(cleanEmail);
              sharedMailboxes.push({
                email: cleanEmail,
                displayName: g?.groupName || g?.displayName || cleanEmail.split('@')[0],
                accountId: String(mailboxId),
                isPrimary: false,
                isSharedMailbox: true,
              });
              console.log(`[Zoho Shared Mailbox] Ditemukan dari organization groups: email=${cleanEmail}, accountId=${mailboxId}, group=${g?.groupName || g?.displayName || 'unknown'}`);
            }
          } catch (gErr) {
            console.warn('[Zoho Shared Mailbox] Gagal memproses group:', gErr);
          }
        }
      } catch (grpErr) {
        console.warn('[Zoho OAuth] Failed to query organization groups for zoid', zoid, grpErr);
      }
    }

    // 3. Coba endpoint shared mailbox terpisah untuk setiap account yang ditemukan
    // Beberapa Zoho organisation menyimpan shared mailbox di endpoint terpisah
    for (const acc of dataList || []) {
      const accountId = acc.accountId ? String(acc.accountId) : undefined;
      if (!accountId) continue;

      try {
        const smbRes = await fetch(`${baseUrl}/api/accounts/${accountId}/sharedmailboxes`, {
          headers: { Authorization: `Zoho-oauthtoken ${redactToken(accessToken)}` },
        });
        if (!smbRes.ok) continue; // Endpoint mungkin tidak ada untuk semua account
        const smbJson = await smbRes.json();
        const smbList = smbJson?.data?.sharedmailboxes || smbJson?.data || [];
        for (const smb of smbList) {
          try {
            const smbId = smb.accountId || smb.mailboxId || smb.id;
            const smbEmail = smb.emailAddress || smb.mailboxAddress || smb.email || smb.primaryEmailAddress;
            if (!smbId || !smbEmail || !smbEmail.includes('@')) continue;

            const cleanEmail = smbEmail.trim().toLowerCase();
            if (!seenEmails.has(cleanEmail)) {
              seenEmails.add(cleanEmail);
              sharedMailboxes.push({
                email: cleanEmail,
                displayName: smb.displayName || smb.name || cleanEmail.split('@')[0],
                accountId: String(smbId),
                isPrimary: false,
                isSharedMailbox: true,
              });
              console.log(`[Zoho Shared Mailbox] Ditemukan dari /api/accounts/${accountId}/sharedmailboxes: email=${cleanEmail}, accountId=${smbId}`);
            }
          } catch (smbErr) {
            console.warn('[Zoho Shared Mailbox] Gagal memproses sharedmailbox entry:', smbErr);
          }
        }
      } catch {
        // Endpoint tidak tersedia untuk account ini, abaikan
      }
    }

    if (sharedMailboxes.length > 0) {
      console.log(`[Zoho Shared Mailbox] Total shared mailbox ditemukan: ${sharedMailboxes.length}`);
      for (const smb of sharedMailboxes) {
        console.log(`[Zoho Shared Mailbox]   - ${smb.email} (accountId: ${smb.accountId})`);
      }
    } else {
      console.log('[Zoho Shared Mailbox] Tidak ada shared mailbox ditemukan dari /api/accounts atau organization groups.');
      if (rawAccountsJson) {
        console.log('[Zoho Shared Mailbox] Debug: /api/accounts response preview:', rawAccountsJson.slice(0, 500));
      }
    }

  } catch (err) {
    console.warn('[Zoho OAuth] fetchZohoSharedMailboxes error:', err);
  }

  return sharedMailboxes;
}

export async function fetchZohoUserInfo(accessToken: string): Promise<{
  primaryEmail: string;
  accountId?: string;
  accounts: ZohoMailAccountInfo[];
}> {
  const { mailApiUrl, accountsUrl } = getZohoOAuthConfig();
  const accounts: ZohoMailAccountInfo[] = [];

  // 1. Fetch Zoho Mail Accounts & SendMailAs (Aliases)
  try {
    const mailRes = await fetch(`${mailApiUrl.replace(/\/$/, '')}/api/accounts`, {
      headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
    });
    if (mailRes.ok) {
      const json = await mailRes.json();
      const dataList = json.data || [];
      for (const acc of dataList) {
        const primary = acc.primaryEmailAddress || acc.incomingAddress;
        const accountId = acc.accountId ? String(acc.accountId) : undefined;
        if (primary) {
          accounts.push({
            email: primary.trim().toLowerCase(),
            displayName: acc.displayName || acc.accountName || 'Zoho Mail',
            accountId,
            isPrimary: true,
          });
        }

        // Also extract sendMailAs / alias addresses if present in Zoho response
        const sendAsList = [
          ...(Array.isArray(acc.sendMailDetails) ? acc.sendMailDetails : []),
          ...(Array.isArray(acc.emailAddress) ? acc.emailAddress : []),
          ...(Array.isArray(acc.fromAddressList) ? acc.fromAddressList : []),
          ...(Array.isArray(acc.aliases) ? acc.aliases : []),
        ];
        for (const alias of sendAsList) {
          const rawEmail =
            typeof alias === 'string'
              ? alias
              : alias?.fromAddress || alias?.emailAddress || alias?.mailId || alias?.email;
          const aliasName =
            typeof alias === 'string'
              ? 'Team Alias'
              : alias?.displayName || alias?.fromName || acc.displayName;

          if (typeof rawEmail === 'string' && rawEmail.includes('@')) {
            const cleanAlias = rawEmail.trim().toLowerCase();
            if (!accounts.some((a) => a.email === cleanAlias)) {
              accounts.push({
                email: cleanAlias,
                displayName: aliasName || 'Team Alias',
                accountId,
                isPrimary: false,
              });
            }
          }
        }

        // Explicitly query Zoho /api/accounts/{accountId}/sendmaildetails for configured Send-Mail-As addresses
        if (accountId) {
          try {
            const smRes = await fetch(`${mailApiUrl.replace(/\/$/, '')}/api/accounts/${accountId}/sendmaildetails`, {
              headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
            });
            if (smRes.ok) {
              const smJson = await smRes.json();
              const smList = smJson.data || [];
              for (const item of smList) {
                const itemEmail = item.fromAddress || item.emailAddress || item.email;
                const itemName = item.displayName || item.fromName;
                if (typeof itemEmail === 'string' && itemEmail.includes('@')) {
                  const cleanEmail = itemEmail.trim().toLowerCase();
                  if (!accounts.some(a => a.email === cleanEmail)) {
                    accounts.push({
                      email: cleanEmail,
                      displayName: itemName || 'Team Alias',
                      accountId,
                      isPrimary: false,
                    });
                  }
                }
              }
            }
          } catch (smErr) {
            console.error('[Zoho OAuth] Failed to query /sendmaildetails for account', accountId, smErr);
          }
        }
      }

      // Discover Zoho Organization Shared Mailboxes (Groups with mailboxId) and assign their dedicated mailboxId
      const sharedList = await fetchZohoSharedMailboxes(accessToken, dataList);
      for (const shared of sharedList) {
        const existingIdx = accounts.findIndex((a) => a.email === shared.email);
        if (existingIdx >= 0) {
          accounts[existingIdx] = {
            ...accounts[existingIdx],
            accountId: shared.accountId || accounts[existingIdx].accountId,
            displayName: accounts[existingIdx].displayName || shared.displayName,
            isSharedMailbox: true,
          };
        } else {
          accounts.push(shared);
        }
      }
    }
  } catch (err) {
    console.error('[Zoho OAuth] Failed to fetch /api/accounts:', err);
  }

  // 2. Fallback or Additional User Info Endpoint
  try {
    const userRes = await fetch(`${accountsUrl.replace(/\/$/, '')}/oauth/user/info`, {
      headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
    });
    if (userRes.ok) {
      const json = await userRes.json();
      const email = json.Email || json.email || json.user_email;
      if (email && String(email).includes('@')) {
        const clean = String(email).trim().toLowerCase();
        if (!accounts.some(a => a.email === clean)) {
          accounts.push({
            email: clean,
            displayName: json.Display_Name || json.fullName || 'Zoho User',
            isPrimary: accounts.length === 0,
          });
        }
      }
    }
  } catch {}

  if (accounts.length === 0) {
    throw new Error('NO_MAILBOX_API');
  }

  const primary = accounts.find(a => a.isPrimary) || accounts[0];
  return {
    primaryEmail: primary.email,
    accountId: primary.accountId,
    accounts,
  };
}

const refreshLocks = new Map<string, Promise<string>>();

export async function getValidZohoAccessToken(configId: string): Promise<string> {
  const config = await prisma.emailConfig.findUnique({ where: { id: configId } });
  if (!config) throw new Error('Email configuration not found.');
  if (config.authType !== 'oauth2') throw new Error('Email configuration does not use OAuth2.');
  if (!config.refreshToken) {
    // If this is an alias without its own refresh token, inherit from the primary OAuth2 config of the same tenant
    const primaryOAuth = await prisma.emailConfig.findFirst({
      where: {
        tenantId: config.tenantId,
        authType: 'oauth2',
        refreshToken: { not: null },
      },
    });
    if (primaryOAuth && primaryOAuth.id !== configId) {
      return getValidZohoAccessToken(primaryOAuth.id);
    }
    throw new Error('Zoho account has no refresh token. Please reconnect your Zoho account in Settings.');
  }

  const now = new Date();
  const bufferMs = 5 * 60 * 1000;
  if (config.accessToken && config.tokenExpiry && config.tokenExpiry.getTime() - bufferMs > now.getTime()) {
    return decrypt(config.accessToken);
  }

  if (refreshLocks.has(configId)) {
    return refreshLocks.get(configId)!;
  }

  const refreshPromise = (async () => {
    try {
      const { clientId, clientSecret, accountsUrl } = getZohoOAuthConfig();
      const rawRefreshToken = decrypt(config.refreshToken!);

      const url = `${accountsUrl.replace(/\/$/, '')}/oauth/v2/token`;
      const params = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: rawRefreshToken,
      });

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });

      const data = await res.json();
      if (data.error) throw new Error(data.error_description || data.error);

      const newAccessToken = data.access_token;
      const expiresIn = Number(data.expires_in) || 3600;
      const newExpiry = new Date(Date.now() + expiresIn * 1000);

      await prisma.emailConfig.update({
        where: { id: configId },
        data: {
          accessToken: encrypt(newAccessToken),
          tokenExpiry: newExpiry,
        },
      });

      return newAccessToken;
    } finally {
      refreshLocks.delete(configId);
    }
  })();

  refreshLocks.set(configId, refreshPromise);
  return refreshPromise;
}

export interface ZohoFolder {
  folderId: string;
  folderName: string;
  folderType?: string;
  path?: string;
}

export interface ZohoMessageSummary {
  messageId: string;
  folderId: string;
  subject?: string;
  fromAddress?: string;
  sender?: string;
  toAddress?: string;
  ccAddress?: string;
  receivedTime?: string | number;
  sentDateInGMT?: string | number;
  status?: string | number; // '0' = unread, '1' = read
  status2?: string | number;
  summary?: string;
}

export async function zohoListFolders(
  accessToken: string,
  accountId: string
): Promise<{ folders: ZohoFolder[]; unauthorized: boolean }> {
  const { mailApiUrl } = getZohoOAuthConfig();
  const baseUrl = mailApiUrl.replace(/\/$/, '');
  const res = await fetch(`${baseUrl}/api/accounts/${accountId}/folders`, {
    headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
  });
  if (res.status === 401 || res.status === 403) {
    return { folders: [], unauthorized: true };
  }
  if (!res.ok) return { folders: [], unauthorized: false };
  const json = await res.json();
  const list = Array.isArray(json?.data) ? json.data : [];
  return {
    unauthorized: false,
    folders: list.map((f: any) => ({
      folderId: String(f.folderId),
      folderName: String(f.folderName || f.path || ''),
      folderType: f.folderType ? String(f.folderType) : undefined,
      path: f.path ? String(f.path) : undefined,
    })),
  };
}

export async function zohoResolveFolderId(
  accessToken: string,
  accountId: string,
  folderName: string
): Promise<{ folderId?: string; unauthorized: boolean }> {
  const { folders, unauthorized } = await zohoListFolders(accessToken, accountId);
  const norm = folderName.toLowerCase().trim();
  if (!unauthorized) {
    const match = folders.find((f) => {
      const fn = f.folderName.toLowerCase().trim();
      const fp = (f.path || '').replace(/^\/+/, '').toLowerCase().trim();
      const ft = (f.folderType || '').toLowerCase().trim();
      return fn === norm || fp === norm || (norm === 'inbox' && ft === 'inbox');
    });
    return { folderId: match?.folderId, unauthorized: false };
  }

  // Fallback for legacy OAuth tokens without ZohoMail.folders.READ:
  // Use searchKey=in:<folder> (limit=1) to resolve exact folderId cleanly
  try {
    const { mailApiUrl } = getZohoOAuthConfig();
    const baseUrl = mailApiUrl.replace(/\/$/, '');
    const searchKey = norm === 'inbox' ? 'in:inbox' : `in:${folderName}`;
    const res = await fetch(
      `${baseUrl}/api/accounts/${accountId}/messages/search?searchKey=${encodeURIComponent(searchKey)}&limit=1`,
      { headers: { Authorization: `Zoho-oauthtoken ${accessToken}` } }
    );
    if (res.ok) {
      const json = await res.json();
      const first = Array.isArray(json?.data) ? json.data[0] : null;
      if (first?.folderId) {
        return { folderId: String(first.folderId), unauthorized: true };
      }
    }
  } catch {}
  return { folderId: undefined, unauthorized: true };
}

export async function zohoFetchMessages(
  accessToken: string,
  accountId: string,
  opts: { folderId?: string; start?: number; limit?: number; includesent?: boolean } = {}
): Promise<ZohoMessageSummary[]> {
  const { mailApiUrl } = getZohoOAuthConfig();
  const baseUrl = mailApiUrl.replace(/\/$/, '');
  const params = new URLSearchParams({
    limit: String(opts.limit ?? 200),
    start: String(opts.start ?? 1),
    includeto: 'true',
  });
  if (opts.folderId) params.set('folderId', opts.folderId);
  if (opts.includesent) params.set('includesent', 'true');

  const res = await fetch(`${baseUrl}/api/accounts/${accountId}/messages/view?${params.toString()}`, {
    headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Zoho messages/view ${res.status}: ${errText.slice(0, 200)}`);
  }
  const json = await res.json();
  return Array.isArray(json?.data) ? json.data : [];
}

export async function zohoFetchOriginalMessage(
  accessToken: string,
  accountId: string,
  messageId: string
): Promise<string | null> {
  const { mailApiUrl } = getZohoOAuthConfig();
  const baseUrl = mailApiUrl.replace(/\/$/, '');
  const res = await fetch(`${baseUrl}/api/accounts/${accountId}/messages/${messageId}/originalmessage`, {
    headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
  });
  if (!res.ok) return null;
  const json = await res.json();
  return typeof json?.data?.content === 'string' ? json.data.content : null;
}

export async function zohoFetchMessageContentAndDetails(
  accessToken: string,
  accountId: string,
  folderId: string,
  messageId: string
): Promise<{ html?: string; details?: any }> {
  const { mailApiUrl } = getZohoOAuthConfig();
  const baseUrl = mailApiUrl.replace(/\/$/, '');
  const [contentRes, detailsRes] = await Promise.all([
    fetch(`${baseUrl}/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/content?includeBlockContent=true`, {
      headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
    }).catch(() => null),
    fetch(`${baseUrl}/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/details`, {
      headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
    }).catch(() => null),
  ]);
  const contentJson = contentRes?.ok ? await contentRes.json().catch(() => null) : null;
  const detailsJson = detailsRes?.ok ? await detailsRes.json().catch(() => null) : null;
  return {
    html: typeof contentJson?.data?.content === 'string' ? contentJson.data.content : undefined,
    details: detailsJson?.data || undefined,
  };
}

export async function zohoUpdateMessages(
  accessToken: string,
  accountId: string,
  mode: 'markAsRead' | 'markAsUnread' | 'archiveMails' | 'moveToTrash',
  messageIds: string[]
): Promise<boolean> {
  if (!accountId || messageIds.length === 0) return false;
  const { mailApiUrl } = getZohoOAuthConfig();
  const baseUrl = mailApiUrl.replace(/\/$/, '');
  const res = await fetch(`${baseUrl}/api/accounts/${accountId}/updatemessage`, {
    method: 'PUT',
    headers: {
      Authorization: `Zoho-oauthtoken ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ mode, messageId: messageIds }),
  });
  return res.ok;
}



export async function zohoSendEmail(
  accessToken: string,
  accountId: string,
  params: { fromAddress: string; toAddress: string | string[]; subject: string; content: string; inReplyTo?: string; references?: string; isHtml?: boolean }
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  if (!accountId) return { success: false, error: 'Missing Zoho account id' };
  const { mailApiUrl } = getZohoOAuthConfig();
  const baseUrl = mailApiUrl.replace(/\/$/, '');
  const to = Array.isArray(params.toAddress) ? params.toAddress.join(',') : params.toAddress;
  const body: any = {
    fromAddress: params.fromAddress,
    toAddress: to,
    subject: params.subject,
    content: params.content,
    mailFormat: params.isHtml ? 'html' : 'plaintext',
  };
  if (params.inReplyTo) body.inReplyTo = params.inReplyTo;
  if (params.references) body.references = params.references;
  try {
    const res = await fetch(`${baseUrl}/api/accounts/${accountId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Zoho-oauthtoken ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { success: false, error: data?.data?.errorMessage || data?.message || `HTTP ${res.status}` };
    }
    return { success: true, messageId: data?.data?.messageId || data?.messageId };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Network error' };
  }
}

