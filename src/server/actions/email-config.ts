'use server';

import { revalidatePath } from 'next/cache';
import { requireAuth, requireAdmin } from '@/lib/auth-guards';
import prisma from '@/lib/prisma';
import { encrypt, decrypt } from '@/lib/encryption';
import { validateEmailConfigInput, type EmailConfigInput } from '@/lib/email-config-validation';
import { validateImageInput } from '@/lib/image-validation';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { getValidZohoAccessToken } from '@/lib/zoho-oauth';

function validateConnectionInput(data: { host: string; port: number; user: string; pass: string }) {
  const result = validateEmailConfigInput({
    imapHost: data.host,
    imapPort: data.port,
    imapUser: data.user,
    imapPass: data.pass,
    smtpHost: data.host,
    smtpPort: data.port,
    smtpUser: data.user,
    smtpPass: data.pass,
  }, false);
  if (!result.ok) throw new Error(result.errors[0]);
}

function withTimeout<T>(promise: Promise<T>, ms = 15000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('Connection timed out. Check the host, port, and firewall.')), ms)),
  ]);
}

export async function getEmailConfigs() {
  const user = await requireAuth();
  const tenantId = user.tenantId;

  try {
    const [tenant, configs, boards] = await Promise.all([
      prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true, companyInfo: true } }),
      prisma.emailConfig.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } }),
      prisma.board.findMany({ where: { tenantId }, select: { id: true, title: true } }),
    ]);

    let companyInfo: { name?: string; products?: string; logoUrl?: string; customPrompt?: string; knowledgeBase?: string } = {};
    try {
      if (tenant?.companyInfo) companyInfo = JSON.parse(tenant.companyInfo);
    } catch {}

    return {
      company: {
        name: tenant?.name || companyInfo.name || '',
        products: companyInfo.products || '',
        logoUrl: companyInfo.logoUrl || '',
        customPrompt: companyInfo.customPrompt || '',
        knowledgeBase: companyInfo.knowledgeBase || '',
      },
      configs: (configs || []).map((c) => ({
        id: c.id,
        name: c.name,
        boardId: c.boardId || undefined,
        authType: c.authType,
        imapHost: c.imapHost,
        imapPort: c.imapPort,
        imapUser: c.imapUser,
        smtpHost: c.smtpHost,
        smtpPort: c.smtpPort,
        smtpUser: c.smtpUser,
        hasImapPassword: Boolean(c.imapPass),
        hasSmtpPassword: Boolean(c.smtpPass),
        hasOAuthToken: Boolean(c.accessToken),
        lastPolledAt: c.lastPolledAt?.toISOString() || null,
        isActive: c.isActive,
      })),
      boards: boards || [],
      boardSettings: (companyInfo as any).boardSettings || {},
    };
  } catch (err: any) {
    console.error('[SETTINGS GET EMAIL CONFIGS ERROR]', err);
    return {
      company: { name: 'Kanban CRM', products: '', logoUrl: '', customPrompt: '', knowledgeBase: '' },
      configs: [],
      boards: [],
      boardSettings: {},
    };
  }
}

// Keep backward compat
export async function getEmailConfig() {
  const result = await getEmailConfigs();
  return { ...result, email: result.configs[0] || null };
}

export type { EmailConfigInput };

export async function saveEmailConfig(data: {
  id?: string;
  name?: string;
  boardId?: string;
  isActive?: boolean;
  imapHost: string;
  imapPort: number;
  imapUser: string;
  imapPass: string;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
}) {
  const user = await requireAdmin();
  const tenantId = user.tenantId;
  const configName = (data.name || 'Default').trim();
  const existing = data.id
    ? await prisma.emailConfig.findFirst({ where: { id: data.id, tenantId } })
    : await prisma.emailConfig.findFirst({ where: { tenantId, name: configName } });
  const editing = Boolean(existing);
  const validation = validateEmailConfigInput(data, editing);
  if (!validation.ok) throw new Error(validation.errors.join(' '));

  const updateData: any = {
    name: configName,
    imapHost: data.imapHost,
    imapPort: data.imapPort,
    imapUser: data.imapUser.trim().toLowerCase(),
    smtpHost: data.smtpHost,
    smtpPort: data.smtpPort,
    smtpUser: (data.smtpUser || data.imapUser).trim().toLowerCase(),
    boardId: data.boardId || null,
    ...(data.isActive !== undefined && { isActive: Boolean(data.isActive) }),
  };
  if (data.imapPass) updateData.imapPass = encrypt(data.imapPass);
  if (data.smtpPass) updateData.smtpPass = encrypt(data.smtpPass);

  if (existing) {
    await prisma.emailConfig.update({ where: { id: existing.id }, data: updateData });
  } else {
    if (!data.imapPass || !data.smtpPass) throw new Error('Password is required for new email configuration.');
    await prisma.emailConfig.create({
      data: {
        tenantId,
        ...updateData,
        imapPass: encrypt(data.imapPass),
        smtpPass: encrypt(data.smtpPass),
        isActive: data.isActive !== undefined ? Boolean(data.isActive) : true,
      },
    });
  }

  revalidatePath('/dashboard/settings');
  return { success: true };
}

export async function toggleEmailConfigActive(id: string, isActive: boolean) {
  const user = await requireAdmin();
  const tenantId = user.tenantId;

  const existing = await prisma.emailConfig.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw new Error('Mailbox configuration not found.');
  }

  await prisma.emailConfig.update({
    where: { id: existing.id },
    data: { isActive },
  });

  revalidatePath('/dashboard/settings');
  return { success: true, isActive };
}

export async function deleteEmailConfig(id: string) {
  const user = await requireAdmin();
  const tenantId = user.tenantId;
  const config = await prisma.emailConfig.findFirst({ where: { id, tenantId } });
  if (!config) throw new Error('Configuration not found.');
  await prisma.emailConfig.delete({ where: { id } });
  revalidatePath('/dashboard/settings');
  return { success: true };
}

export async function deleteManyEmailConfigs(ids: string[]) {
  const user = await requireAdmin();
  const tenantId = user.tenantId;
  const result = await prisma.emailConfig.deleteMany({ where: { tenantId, id: { in: ids } } });
  revalidatePath('/dashboard/settings');
  return { success: true, deleted: result.count };
}

export async function refreshAllZohoTokens() {
  const user = await requireAdmin();
  const tenantId = user.tenantId;

  const configs = await prisma.emailConfig.findMany({
    where: { tenantId, isActive: true, authType: 'oauth2' },
    select: { id: true, imapUser: true, name: true, refreshToken: true },
  });

  if (configs.length === 0) {
    return { success: true, refreshed: 0, failed: 0, results: [] };
  }

  const results: Array<{ id: string; email: string; success: boolean; error?: string }> = [];
  let refreshed = 0;
  let failed = 0;

  for (const cfg of configs) {
    try {
      if (!cfg.refreshToken) {
        results.push({ id: cfg.id, email: cfg.imapUser, success: false, error: 'No refresh token available' });
        failed++;
        continue;
      }
      const accessToken = await getValidZohoAccessToken(cfg.id);
      if (accessToken) {
        results.push({ id: cfg.id, email: cfg.imapUser, success: true });
        refreshed++;
      } else {
        results.push({ id: cfg.id, email: cfg.imapUser, success: false, error: 'Empty access token' });
        failed++;
      }
    } catch (err: any) {
      results.push({ id: cfg.id, email: cfg.imapUser, success: false, error: err?.message || 'Unknown error' });
      failed++;
    }
  }

  revalidatePath('/dashboard/settings');

  return {
    success: failed === 0,
    refreshed,
    failed,
    results,
    message: failed === 0
      ? `Semua ${refreshed} token OAuth berhasil di-refresh.`
      : `${refreshed} berhasil, ${failed} gagal. Akun yang gagal perlu di-connect ulang manual di Settings.`,
  };
}

export async function testManyConnections(configIds: string[]) {
  const user = await requireAdmin();
  const tenantId = user.tenantId;
  const configs = await prisma.emailConfig.findMany({ where: { tenantId, id: { in: configIds } } });

  const results = await Promise.all(
    configs.map(async (cfg) => {
      // For Zoho OAuth accounts without direct password (Aliases / Shared Mailbox / OAuth-only),
      // verify connectivity via Zoho OAuth token + REST API instead of forcing raw IMAP/SMTP ports
      if (cfg.authType === 'oauth2') {
        try {
          const accessToken = await getValidZohoAccessToken(cfg.id);
          if (accessToken) {
            return {
              id: cfg.id,
              imap: { success: true, error: undefined, mode: 'zoho_rest' as const },
              smtp: { success: true, error: undefined, mode: 'zoho_rest' as const },
            };
          }
        } catch (err: any) {
          const errMsg = 'OAuth token expired or invalid. Please click Connect Zoho in Settings to reconnect.';
          return {
            id: cfg.id,
            imap: { success: false, error: errMsg },
            smtp: { success: false, error: errMsg },
          };
        }
      }

      if (cfg.authType !== 'oauth2' && !cfg.imapPass) {
        return {
          id: cfg.id,
          imap: { success: false, error: 'IMAP password not saved. Please enter the password via Edit.' },
          smtp: { success: false, error: 'SMTP password not saved. Please enter the password via Edit.' },
        };
      }

      const [imap, smtp] = await Promise.all([
        testImapConnection({ configId: cfg.id, host: cfg.imapHost, port: cfg.imapPort, user: cfg.imapUser }),
        testSmtpConnection({ configId: cfg.id, host: cfg.smtpHost, port: cfg.smtpPort, user: cfg.smtpUser }),
      ]);
      return { id: cfg.id, imap, smtp };
    })
  );

  return { success: true, results };
}

export async function testImapConnection(data: {
  configId?: string;
  host: string;
  port: number;
  user: string;
  pass?: string;
}): Promise<{ success: boolean; error?: string; mode?: 'zoho_rest' | 'password' }> {
  const user = await requireAdmin();
  const tenantId = user.tenantId;
  try {
    let authConfig: any;
    if (data.configId) {
      const config = await prisma.emailConfig.findFirst({
        where: { id: data.configId, tenantId },
      });
      if (config?.authType === 'oauth2') {
        const accessToken = await getValidZohoAccessToken(config.id);
        if (accessToken) {
          // ponytail: Zoho OAuth verified via REST (port 443). Upgrade to real IMAP XOAUTH2 if Zoho whitelists the scope.
          return { success: true, mode: 'zoho_rest' };
        }
        return { success: false, error: 'Invalid Zoho OAuth token. Click Connect Zoho to reconnect.' };
      }
      // Fall back to the password stored in DB when the caller only passes an id.
      const storedPass = data.pass || (config?.imapPass ? decrypt(config.imapPass) : '');
      validateConnectionInput({ host: data.host, port: data.port, user: data.user, pass: storedPass });
      authConfig = { user: data.user, pass: storedPass };
    }

    if (!authConfig) {
      validateConnectionInput({
        host: data.host,
        port: data.port,
        user: data.user,
        pass: data.pass || '',
      });
      authConfig = { user: data.user, pass: data.pass };
    }

    const imap = new ImapFlow({
      host: data.host,
      port: data.port,
      secure: data.port === 993,
      auth: authConfig,
      tls: { rejectUnauthorized: false },
      logger: false,
    });
    await withTimeout((async () => {
      try {
        await imap.connect();
      } finally {
        try {
          await imap.logout();
        } catch {}
      }
    })());
    return { success: true };
  } catch (err: any) {
    console.error('[IMAP Test Error Details]', err);
    let errMsg = err?.response || err?.responseText || err?.message || 'IMAP connection failed.';
    if (errMsg === 'Command failed') {
        errMsg = 'Command failed. Make sure "IMAP Access" is enabled (Check Enable) in Zoho Mail Settings (mail.zoho.com).';
    }
    return { success: false, error: errMsg };
  }
}

export async function testSmtpConnection(data: {
  configId?: string;
  host: string;
  port: number;
  user: string;
  pass?: string;
}): Promise<{ success: boolean; error?: string; mode?: 'zoho_rest' | 'password' }> {
  const user = await requireAdmin();
  const tenantId = user.tenantId;
  try {
    let authConfig: any;
    if (data.configId) {
      const config = await prisma.emailConfig.findFirst({
        where: { id: data.configId, tenantId },
      });
      if (config?.authType === 'oauth2') {
        const accessToken = await getValidZohoAccessToken(config.id);
        if (accessToken) {
          // ponytail: Zoho OAuth verified via REST (port 443). Upgrade to real SMTP XOAUTH2 if client credentials are wired.
          return { success: true, mode: 'zoho_rest' };
        }
        return { success: false, error: 'Invalid Zoho OAuth token. Click Connect Zoho to reconnect.' };
      }
      // Fall back to the password stored in DB when the caller only passes an id.
      const storedPass = data.pass || (config?.smtpPass ? decrypt(config.smtpPass) : '');
      validateConnectionInput({ host: data.host, port: data.port, user: data.user, pass: storedPass });
      authConfig = { user: data.user, pass: storedPass };
    }

  if (!authConfig) {
    validateConnectionInput({
      host: data.host,
      port: data.port,
      user: data.user,
      pass: data.pass || '',
    });
    authConfig = { user: data.user, pass: data.pass };
  }

  const transporter = nodemailer.createTransport({
      host: data.host,
      port: data.port,
      secure: data.port === 465,
      requireTLS: data.port === 587,
      connectionTimeout: 12000,
      greetingTimeout: 12000,
      socketTimeout: 15000,
      auth: authConfig,
    });
    await withTimeout(transporter.verify());
    transporter.close();
    return { success: true, mode: 'password' };
  } catch (err: any) {
    console.error('[SMTP Test Error Details]', err);
    return { success: false, error: err?.response || err?.message || 'SMTP connection failed.' };
  }
}

export async function updateCompanyInfo(data: {
  name: string;
  companyInfo: string;
  logoUrl?: string;
  customPrompt?: string;
  knowledgeBase?: string;
}) {
  const user = await requireAdmin();
  const tenantId = user.tenantId;

  let currentCompanyInfo: any = {};
  try {
    const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (t?.companyInfo) currentCompanyInfo = JSON.parse(t.companyInfo);
  } catch {}

  let parsedNewInfo: any = {};
  try {
    parsedNewInfo = JSON.parse(data.companyInfo);
  } catch {
    parsedNewInfo = { products: data.companyInfo };
  }

  const validatedLogo = data.logoUrl !== undefined ? validateImageInput(data.logoUrl, 'Logo Perusahaan') : currentCompanyInfo.logoUrl;

  const finalCompanyInfo = JSON.stringify({
    ...currentCompanyInfo,
    ...parsedNewInfo,
    name: data.name,
    logoUrl: validatedLogo || undefined,
    customPrompt: data.customPrompt !== undefined ? data.customPrompt : currentCompanyInfo.customPrompt,
    knowledgeBase: data.knowledgeBase !== undefined ? data.knowledgeBase : currentCompanyInfo.knowledgeBase,
  });

  const updateData: any = {
    name: data.name,
    companyInfo: finalCompanyInfo,
  };
  if (validatedLogo !== undefined) {
    updateData.logoUrl = validatedLogo;
  }

  await prisma.tenant.update({
    where: { id: tenantId },
    data: updateData,
  });

  return { success: true };
}

export async function updateBoardEmailSettings(data: {
  boardId: string;
  allowAllOutreach?: boolean;
  assignedConfigIds?: string[];
}) {
  const user = await requireAdmin();
  const tenantId = user.tenantId;

  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { companyInfo: true },
  });

  let companyInfoObj: any = {};
  try {
    if (tenant?.companyInfo) companyInfoObj = JSON.parse(tenant.companyInfo);
  } catch {}

  const currentBoardSettings = companyInfoObj.boardSettings || {};
  currentBoardSettings[data.boardId] = {
    ...currentBoardSettings[data.boardId],
    ...(data.allowAllOutreach !== undefined ? { allowAllOutreach: data.allowAllOutreach } : {}),
  };

  companyInfoObj.boardSettings = currentBoardSettings;

  await prisma.tenant.update({
    where: { id: tenantId },
    data: { companyInfo: JSON.stringify(companyInfoObj) },
  });

  if (Array.isArray(data.assignedConfigIds)) {
    // Unassign configs previously assigned to this board that aren't in the list
    await prisma.emailConfig.updateMany({
      where: { tenantId, boardId: data.boardId, id: { notIn: data.assignedConfigIds } },
      data: { boardId: null },
    });
    // Assign new configs to this board
    if (data.assignedConfigIds.length > 0) {
      await prisma.emailConfig.updateMany({
        where: { tenantId, id: { in: data.assignedConfigIds } },
        data: { boardId: data.boardId },
      });
    }
  }

  return { success: true };
}
