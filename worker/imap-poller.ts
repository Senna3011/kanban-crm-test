import prisma from '../src/lib/prisma';
import { decrypt } from '../src/lib/encryption';
import { getValidZohoAccessToken, fetchZohoSharedMailboxes, zohoResolveFolderId, zohoFetchMessages } from '../src/lib/zoho-oauth';
import { EmailAdapter, normalizeMessageFingerprint } from '../channels/email';
import { aiProcessQueue } from '../queue';
import { convertOutreachLeadToKanbanCard } from '../src/lib/outreach-dispatcher';

const emailAdapter = new EmailAdapter();

function isDeliveryFailureEmail(fromEmail: string, subject: string): boolean {
  const cleanFrom = fromEmail.toLowerCase();
  const cleanSubj = subject.toLowerCase();

  const isBounceSender = (
    cleanFrom.includes('mailer-daemon') ||
    cleanFrom.includes('postmaster') ||
    cleanFrom.includes('mail-delivery') ||
    (cleanFrom.includes('noreply') && cleanSubj.includes('undelivered')) ||
    cleanFrom.includes('bounce')
  );

  const isBounceSubject = (
    cleanSubj.includes('delivery status notification') ||
    cleanSubj.includes('undelivered mail') ||
    cleanSubj.includes('mail delivery failed') ||
    cleanSubj.includes('failure notice') ||
    cleanSubj.includes('returned mail') ||
    cleanSubj.includes('delivery failure') ||
    cleanSubj.includes('address not found') ||
    cleanSubj.includes('message not delivered')
  );

  return isBounceSender || isBounceSubject;
}

function extractBouncedEmail(bodyText: string): string | null {
  if (!bodyText) return null;
  const patterns = [
    /(?:to|recipient|final-recipient|for <|was not delivered to|failed recipient:?)\s*:?\s*(?:rfc822;)?\s*<?([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})>?/i,
    /<([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})>\s*:\s*(?:550|551|552|553|554|Host or domain name not found|User unknown|Recipient address rejected|No such user)/i,
    /Your message to ([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}) couldn't be delivered/i,
  ];

  for (const regex of patterns) {
    const match = bodyText.match(regex);
    if (match && match[1]) {
      return match[1].toLowerCase().trim();
    }
  }

  const emails = bodyText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g);
  if (emails && emails.length > 0) {
    const filtered = emails.filter(e => {
      const lower = e.toLowerCase();
      return !lower.includes('mailer-daemon') && !lower.includes('postmaster') && !lower.includes('google.com') && !lower.includes('zoho.com');
    });
    if (filtered.length > 0) return filtered[0].toLowerCase().trim();
  }

  return null;
}

// Dynamic folder to board resolution with optional fallback mapping
const DEFAULT_FOLDER_MAPPING: Record<string, string> = {
  'INBOX': 'JetDigitaPro',
  'Elite': 'Elite Team',
  'Gold': 'Gold Team',
  'Premiere': 'Premiere Team',
  'Nell': 'Nell VH',
};

// Generic tokens to exclude when extracting distinctive team keywords
const GENERIC_PREFIX_TOKENS = new Set([
  'jdp', 'team', 'mail', 'inbox', 'group', 'crm', 'admin', 'info', 'contact', 'office', 'help', 'no-reply', 'noreply'
]);

function extractTeamKeyword(email: string): { keyword?: string; autoTitle?: string; isTeamAlias: boolean } {
  if (!email || !email.includes('@')) return { isTeamAlias: false };
  const prefix = email.split('@')[0].toLowerCase().trim();
  const tokens = prefix.split(/[-_.]+/).filter(Boolean);

  const isTeam = tokens.includes('team') || prefix.startsWith('jdp-') || prefix.includes('group');
  const meaningfulTokens = tokens.filter((t) => !GENERIC_PREFIX_TOKENS.has(t));

  const keyword = meaningfulTokens[0];
  let autoTitle: string | undefined;

  if (meaningfulTokens.length > 0) {
    const capitalized = meaningfulTokens.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join(' ');
    autoTitle = isTeam ? `${capitalized} Team` : capitalized;
  } else if (isTeam) {
    autoTitle = 'Team Mailbox';
  }

  return { keyword, autoTitle, isTeamAlias: isTeam || Boolean(keyword) };
}

async function resolveBoard(
  tenantId: string,
  emailConfigId?: string,
  toEmail?: string,
  folder?: string,
  candidateRecipients: string[] = []
) {
  // 1. Gather all candidate recipient emails (to, deliveredTo, cc, etc.)
  const allRecipients = Array.from(
    new Set([toEmail, ...candidateRecipients].filter(Boolean).map((e) => e!.toLowerCase().trim()))
  );

  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { companyInfo: true } });
  let routing: Record<string, string> = {};
  let folderRouting: Record<string, string> = {};
  try {
    if (tenant?.companyInfo) {
      const info = JSON.parse(tenant.companyInfo);
      routing = info.emailRouting || {};
      folderRouting = info.folderRouting || {};
    }
  } catch {}

  // Fetch all existing boards in this tenant
  const tenantBoards = await prisma.board.findMany({ where: { tenantId } });

  // 1. PRIORITY 1: Check if any candidate recipient matches an alias EmailConfig that has a specific designated board
  if (allRecipients.length > 0) {
    const matchingConfigs = await prisma.emailConfig.findMany({
      where: {
        tenantId,
        isActive: true,
        OR: [
          { imapUser: { in: allRecipients, mode: 'insensitive' } },
          { smtpUser: { in: allRecipients, mode: 'insensitive' } },
        ],
        boardId: { not: null },
      },
      include: { board: true },
    });
    // Prefer non-Main Board if configured specifically for this alias
    const specificBoardConfig = matchingConfigs.find((c) => c.board && c.board.title.toLowerCase() !== 'main board');
    if (specificBoardConfig?.board) return specificBoardConfig.board;
    if (matchingConfigs[0]?.board) return matchingConfigs[0].board;
  }

  // 2. PRIORITY 2: Check if any candidate recipient matches explicit routing or board title
  for (const recipient of allRecipients) {
    // 2a. Explicit routing in companyInfo
    if (routing[recipient]) {
      const match = tenantBoards.find((b) => b.title.toLowerCase() === routing[recipient].toLowerCase());
      if (match) return match;
    }

    // 2b. Board title matches recipient, prefix, or alias keyword (e.g. jdp-elite-team -> Elite Team)
    const prefix = recipient.split('@')[0];
    const cleanPrefix = prefix.replace(/^jdp[-_.]/i, ''); // Strip jdp- prefix
    const exactMatch = tenantBoards.find((b) => {
      const bTitle = b.title.toLowerCase().trim();
      return (
        bTitle === recipient ||
        bTitle === prefix ||
        bTitle === prefix.replace(/[-_.]+/g, ' ') ||
        bTitle === cleanPrefix ||
        bTitle === cleanPrefix.replace(/[-_.]+/g, ' ') ||
        (cleanPrefix.length >= 4 && bTitle.includes(cleanPrefix.replace(/[-_.]+/g, ' ')))
      );
    });
    if (exactMatch) return exactMatch;
  }

  // 3. PRIORITY 3: Folder-based routing
  if (folder && folder.toUpperCase() !== 'INBOX') {
    if (folderRouting[folder]) {
      const match = tenantBoards.find((b) => b.title.toLowerCase() === folderRouting[folder].toLowerCase());
      if (match) return match;
    }

    const folderMatch = tenantBoards.find(
      (b) => b.title.toLowerCase() === folder.toLowerCase() || b.title.toLowerCase().includes(folder.toLowerCase())
    );
    if (folderMatch) return folderMatch;

    if (DEFAULT_FOLDER_MAPPING[folder]) {
      const defaultMatch = tenantBoards.find(
        (b) => b.title.toLowerCase() === DEFAULT_FOLDER_MAPPING[folder].toLowerCase()
      );
      if (defaultMatch) return defaultMatch;
    }
  }

  // 4. PRIORITY 4: Explicit EmailConfig board link configured in Settings for polling config
  if (emailConfigId) {
    const config = await prisma.emailConfig.findUnique({
      where: { id: emailConfigId },
      include: { board: true },
    });
    if (config?.board) return config.board;
  }

  // 4. PRIORITY 4: Fallback to Main Board or first board in tenant (NEVER auto-create boards)
  const mainBoard = tenantBoards.find((b) => b.title.toLowerCase() === 'main board');
  if (mainBoard) return mainBoard;
  return tenantBoards[0] || (await prisma.board.findFirst({ where: { tenantId } }));
}

async function pollFolder(
  imapConfig: Record<string, string>,
  folder: string,
  tenantId: string,
  emailConfigId: string,
  polledAlias?: { email: string; isDedicatedSharedMailbox?: boolean; pollSharedMailboxes?: boolean; accountIdOverride?: string }
) {
  console.log(`[IMAP Poller] Polling folder: ${folder}...`);

  // Preload known messageIds, zohoMessageIds, and fingerprints for fast skipBody optimization
  const existingCards = await prisma.card.findMany({
    where: { tenantId, channel: 'email' },
    select: { id: true, messageId: true, fromEmail: true, subject: true, lastActivityAt: true, status: true, highlighted: true, imapUid: true, metadata: true },
  });

  const knownMessageIds = new Set<string>();
  const knownZohoMessageIds = new Set<string>();
  const knownFingerprintMap = new Map<string, Array<{ messageId: string; receivedAtMs: number }>>();
  const cardByMessageId = new Map<string, (typeof existingCards)[number]>();
  const cardByZohoId = new Map<string, (typeof existingCards)[number]>();

  for (const c of existingCards) {
    if (c.messageId) {
      knownMessageIds.add(c.messageId);
      cardByMessageId.set(c.messageId, c);
      if (c.fromEmail && c.subject) {
        const fpKey = normalizeMessageFingerprint(c.fromEmail, c.subject);
        const list = knownFingerprintMap.get(fpKey) || [];
        list.push({ messageId: c.messageId, receivedAtMs: c.lastActivityAt.getTime() });
        knownFingerprintMap.set(fpKey, list);
      }
    }
    const zId = (c.metadata as any)?.zohoMessageId;
    if (zId) {
      knownZohoMessageIds.add(String(zId));
      cardByZohoId.set(String(zId), c);
    }
  }

  let messages;
  try {
    messages = await emailAdapter.pollInbox(imapConfig, folder, {
      knownMessageIds,
      knownZohoMessageIds,
      knownFingerprintMap,
    });
  } catch (err: any) {
    console.error(`[IMAP Poller] Error polling ${folder}: ${err.message}`);
    return 0;
  }

  console.log(`[IMAP Poller] Found ${messages.length} messages in ${folder}`);
  let created = 0;

  // Collect server message IDs for reconciliation (mark orphaned local cards as deleted)
  const serverMessageIds = new Set<string>();
  for (const m of messages) {
    if (m.messageId) serverMessageIds.add(m.messageId);
    const zId = (m as any).zohoMessageId;
    if (zId) serverMessageIds.add(String(zId));
  }

  for (const msg of messages) {
    try {
      const existingCard =
        (msg.zohoMessageId ? cardByZohoId.get(msg.zohoMessageId) : undefined) ||
        (msg.messageId ? cardByMessageId.get(msg.messageId) : undefined) ||
        (msg.messageId
          ? await prisma.card.findFirst({
              where: { tenantId, messageId: msg.messageId },
              select: { id: true, messageId: true, status: true, highlighted: true, imapUid: true, metadata: true },
            })
          : null);

      if (existingCard) {
        // If card was deleted by user, never resurrect it
        if (existingCard.status === 'deleted') {
          continue;
        }

        // Update read/replied status, imapUid, or zohoMessageId link if changed
        const newStatus = msg.isRead ? 'read' : 'unread';
        const updateData: any = {};
        if (existingCard.status !== newStatus) updateData.status = newStatus;
        if (msg.isReplied && !existingCard.highlighted) updateData.highlighted = true;
        if (msg.uid && existingCard.imapUid !== msg.uid) updateData.imapUid = msg.uid;

        const existingMeta = (existingCard.metadata as Record<string, any>) || {};
        if (msg.zohoMessageId && existingMeta.zohoMessageId !== msg.zohoMessageId) {
          updateData.metadata = {
            ...existingMeta,
            zohoMessageId: msg.zohoMessageId,
            ...(msg.zohoFolderId ? { zohoFolderId: msg.zohoFolderId } : {}),
          };
        }

        if (Object.keys(updateData).length > 0) {
          await prisma.card.update({ where: { id: existingCard.id }, data: updateData });
        }
        continue;
      }

      if (msg.skipBody) {
        continue;
      }

      // Skip outbound emails only if sender is the configured mailbox itself (not any internal alias/team sender)
      const senderEmail = msg.fromEmail?.toLowerCase().trim() || '';
      const configUser = imapConfig.user?.toLowerCase().trim() || '';
      if (configUser && senderEmail === configUser) {
        console.log(`[IMAP Poller] Skipping outbound email: ${msg.subject} (from ${msg.fromEmail})`);
        continue;
      }

      // Check if candidate recipient is an inactive/disabled mailbox of this tenant
      const candidateRecipients = [msg.toEmail, msg.deliveredTo, ...(msg.recipientEmails || [])]
        .filter(Boolean)
        .map((e) => e!.toLowerCase().trim());

      if (candidateRecipients.length > 0) {
        const inactiveAlias = await prisma.emailConfig.findFirst({
          where: {
            tenantId,
            isActive: false,
            OR: [
              { imapUser: { in: candidateRecipients, mode: 'insensitive' } },
              { smtpUser: { in: candidateRecipients, mode: 'insensitive' } },
            ],
          },
          select: { id: true, name: true, smtpUser: true },
        });

        if (inactiveAlias) {
          console.log(`[IMAP Poller] Skipping email for inactive/disabled mailbox: ${inactiveAlias.name} (${inactiveAlias.smtpUser})`);
          continue;
        }
      }

      // 1. Check for Bounce / Delivery Status Notification (DSN / NDR)
      if (isDeliveryFailureEmail(senderEmail, msg.subject)) {
        const bouncedEmail = extractBouncedEmail(msg.bodyText || '');
        console.log(`[IMAP Poller] Bounce / DSN detected in ${folder}: "${msg.subject}". Extracted recipient: ${bouncedEmail || 'none'}`);

        if (bouncedEmail) {
          // Add to tenant suppression list
          await prisma.outreachSuppression.upsert({
            where: { tenantId_email: { tenantId, email: bouncedEmail } },
            update: { reason: 'HARD_BOUNCE' },
            create: { tenantId, email: bouncedEmail, reason: 'HARD_BOUNCE' },
          });

          // Mark matching OutreachLead as BOUNCED
          const updatedLeads = await prisma.outreachLead.updateMany({
            where: {
              campaign: { tenantId },
              email: { equals: bouncedEmail, mode: 'insensitive' },
              status: { in: ['DISPATCHED', 'APPROVED'] },
            },
            data: {
              status: 'BOUNCED',
              errorMessage: `Undelivered bounce: ${msg.subject.slice(0, 100)}`,
            },
          });

          console.log(`[IMAP Poller] Processed bounce for ${bouncedEmail}: ${updatedLeads.count} lead(s) marked BOUNCED & added to suppression.`);

          // Increase consecutive bounces ONLY on the outreach account that dispatched to this lead
          const bouncedLead = await prisma.outreachLead.findFirst({
            where: {
              campaign: { tenantId },
              email: { equals: bouncedEmail, mode: 'insensitive' },
            },
            include: { campaign: { select: { accountId: true } } },
            orderBy: { updatedAt: 'desc' },
          });
          const targetAccountId = bouncedLead?.campaign?.accountId;
          if (targetAccountId) {
            const acc = await prisma.outreachAccountConfig.findUnique({
              where: { id: targetAccountId },
            });
            if (acc && acc.isActive) {
              const nextBounces = acc.consecutiveBounces + 1;
              const healthStatus = nextBounces >= 5 ? 'PAUSED_BOUNCE' : (nextBounces >= 3 ? 'WARNING' : acc.healthStatus);
              await prisma.outreachAccountConfig.update({
                where: { id: acc.id },
                data: {
                  consecutiveBounces: nextBounces,
                  healthStatus,
                },
              });
              if (healthStatus === 'PAUSED_BOUNCE') {
                console.warn(`[IMAP Poller] Mailbox ${acc.senderEmail} PAUSED due to high bounce threshold (5)!`);
              }
            }
          }
        }
        continue; // Do not create a card in general column for system bounce emails
      }

      // Outreach Auto Reply Detection: Check if sender is an outreach lead waiting for response
      if (senderEmail) {
        try {
          const outreachLead = await prisma.outreachLead.findFirst({
            where: {
              campaign: { tenantId },
              email: { equals: senderEmail, mode: 'insensitive' },
              status: { in: ['DISPATCHED', 'APPROVED'] },
            },
            include: { campaign: true },
          });

          if (outreachLead) {
            console.log(`[IMAP Poller] Outreach reply matched: "${msg.fromEmail}" for campaign "${outreachLead.campaign.name}"`);
            await prisma.outreachLead.update({
              where: { id: outreachLead.id },
              data: {
                status: 'REPLIED',
                repliedAt: new Date(),
              },
            });
            const convertResult = await convertOutreachLeadToKanbanCard({
              leadId: outreachLead.id,
              tenantId,
              replySubject: msg.subject,
              replyBody: msg.bodyText,
            });
            console.log(`[IMAP Poller] Auto-converted outreach lead to Kanban card: ${convertResult.cardId}`);
            created++;
            continue; // Prevent creating duplicate General card below
          }
        } catch (outreachErr: any) {
          console.warn('[IMAP Poller] Outreach reply detection check error:', outreachErr?.message);
        }
      }

      // Skip reply emails — if this is a reply to an existing thread, don't create new card
      // The reply will be picked up by reply detection (highlighted) on the original card
      if (msg.inReplyTo) {
        const parentCard = await prisma.card.findFirst({ where: { messageId: msg.inReplyTo, tenantId, emailConfigId } });
        if (parentCard) {
          // Check if this reply message has already been processed to prevent infinite duplicate activity logs
          const alreadyLogged = msg.messageId
            ? await prisma.activityLog.findFirst({
                where: {
                  cardId: parentCard.id,
                  type: 'email_reply_received',
                  content: { path: ['messageId'], equals: msg.messageId },
                },
              })
            : null;

          if (!alreadyLogged) {
            // Mark parent card as replied (highlighted) and unread so badge counter matches Zoho
            await prisma.card.update({
              where: { id: parentCard.id },
              data: { highlighted: true, status: 'unread', lastActivityAt: new Date() },
            });
            await prisma.activityLog.create({
              data: {
                type: 'email_reply_received',
                content: {
                  messageId: msg.messageId,
                  subject: msg.subject,
                  from: msg.fromEmail,
                  replyTo: msg.inReplyTo,
                  bodyText: msg.bodyText,
                  bodyHtml: msg.bodyHtml,
                },
                cardId: parentCard.id,
                tenantId,
              },
            });
            console.log(`[IMAP Poller] Reply detected: "${msg.subject}" → parent card ${parentCard.id} marked as highlighted with message content`);
          }
          continue;
        }
        // If parent not found, might be a new thread — allow creation
        console.log(`[IMAP Poller] Reply to unknown message ${msg.inReplyTo}, creating new card`);
      }

      const board = await resolveBoard(tenantId, emailConfigId, msg.toEmail, folder, msg.recipientEmails);
      if (!board) continue;

      let targetColumn = await prisma.column.findFirst({ where: { boardId: board.id, title: 'General' } });
      if (!targetColumn) {
        targetColumn = await prisma.column.findFirst({
          where: { boardId: board.id },
          orderBy: { position: 'asc' },
        });
      }
      if (!targetColumn) {
        console.warn(`[IMAP Poller] No column available on board ${board.id} to place inbound email`);
        continue;
      }

      try {
        const candidateRecipients = [msg.toEmail, msg.deliveredTo, ...(msg.recipientEmails || [])]
          .filter(Boolean)
          .map((e) => e!.toLowerCase().trim());

        let effectiveEmailConfigId = emailConfigId;
        let identifiedAlias: string | undefined = polledAlias?.isDedicatedSharedMailbox ? polledAlias.email : undefined;

        if (candidateRecipients.length > 0 && !polledAlias?.isDedicatedSharedMailbox) {
          const matchingAliases = await prisma.emailConfig.findMany({
            where: {
              tenantId,
              isActive: true,
              OR: [
                { imapUser: { in: candidateRecipients, mode: 'insensitive' } },
                { smtpUser: { in: candidateRecipients, mode: 'insensitive' } },
              ],
            },
            select: { id: true, name: true, smtpUser: true, imapUser: true, imapPass: true },
          });

          if (matchingAliases.length > 0) {
            const toLower = msg.toEmail?.toLowerCase().trim();
            const isAliasEmail = (c: (typeof matchingAliases)[number]) =>
              !c.name?.startsWith('Zoho (') && !c.imapPass;
            const matchesEmail = (c: (typeof matchingAliases)[number], target?: string) =>
              Boolean(target && (c.smtpUser?.toLowerCase().trim() === target || c.imapUser?.toLowerCase().trim() === target));

            // Prioritize: 1) specific team/shared alias in To, 2) any specific team/shared alias in recipients, 3) primary match in To, 4) first match
            const bestMatch =
              matchingAliases.find((c) => isAliasEmail(c) && matchesEmail(c, toLower)) ||
              matchingAliases.find((c) => isAliasEmail(c)) ||
              matchingAliases.find((c) => matchesEmail(c, toLower)) ||
              matchingAliases[0];

            effectiveEmailConfigId = bestMatch.id;
            identifiedAlias = bestMatch.smtpUser || bestMatch.imapUser || undefined;
          }
        }

        const cardMetadata: any = {};
        if (msg.toEmail) cardMetadata.toEmail = msg.toEmail;
        if (msg.deliveredTo) cardMetadata.deliveredTo = msg.deliveredTo;
        if (msg.recipientEmails && msg.recipientEmails.length > 0) cardMetadata.recipientEmails = msg.recipientEmails;
        if (identifiedAlias) cardMetadata.targetAlias = identifiedAlias;
        if (msg.zohoMessageId) cardMetadata.zohoMessageId = msg.zohoMessageId;
        if (msg.zohoFolderId) cardMetadata.zohoFolderId = msg.zohoFolderId;

        const card = await prisma.card.create({
          data: {
            subject: msg.subject, fromEmail: msg.fromEmail, fromName: msg.fromName,
            bodyText: msg.bodyText, bodyHtml: msg.bodyHtml,
            messageId: msg.messageId, inReplyTo: msg.inReplyTo || null,
            imapUid: msg.uid || null, imapFolder: folder,
            status: msg.isRead ? 'read' : 'unread',
            highlighted: Boolean(msg.isReplied),
            channel: 'email', columnId: targetColumn.id, tenantId, emailConfigId: effectiveEmailConfigId,
            lastActivityAt: msg.receivedAt || new Date(),
            metadata: Object.keys(cardMetadata).length > 0 ? cardMetadata : undefined,
          },
        });
        await prisma.activityLog.create({
          data: { type: 'email_received', content: { messageId: msg.messageId, subject: msg.subject, from: msg.fromEmail, to: msg.toEmail }, cardId: card.id, tenantId },
        });
        await aiProcessQueue.add('classify_email', {
          type: 'classify_email', tenantId, cardId: card.id,
          fromName: msg.fromName || '', fromEmail: msg.fromEmail, subject: msg.subject, body: msg.bodyText,
        }).catch(() => {
          // Non-blocking if Redis is unreachable
        });
        created++;
      } catch (createErr: any) {
        // Handle race condition: another poller worker inserted this messageId concurrently
        if (createErr?.code === 'P2002') {
          console.log(`[IMAP Poller] Concurrent insert collision for message ${msg.messageId}, updating existing card.`);
          const existing = await prisma.card.findFirst({ where: { tenantId, messageId: msg.messageId } });
          if (existing && msg.uid && existing.imapUid !== msg.uid) {
            await prisma.card.update({ where: { id: existing.id }, data: { imapUid: msg.uid, imapFolder: folder } });
          }
          continue;
        }
        throw createErr;
      }
    } catch (error: any) {
      console.error(`[IMAP Poller] Failed message ${msg.messageId}: ${error?.message}`);
    }
  }
  // Reconcile: mark local cards as deleted if their message is no longer in the server folder
  if (serverMessageIds.size > 0) {
    try {
      const localCards = await prisma.card.findMany({
        where: {
          tenantId,
          emailConfigId,
          imapFolder: folder,
          channel: 'email',
          status: { not: 'deleted' },
        },
        select: { id: true, messageId: true, metadata: true },
      });
      let orphaned = 0;
      for (const card of localCards) {
        const msgId = card.messageId;
        const zId = (card.metadata as any)?.zohoMessageId;
        const stillExists = (msgId && serverMessageIds.has(msgId)) || (zId && serverMessageIds.has(String(zId)));
        if (!stillExists) {
          await prisma.card.update({ where: { id: card.id }, data: { status: 'deleted' } });
          orphaned++;
        }
      }
      if (orphaned > 0) {
        console.log(`[IMAP Poller] Reconciled ${orphaned} orphaned card(s) in ${folder}`);
      }
    } catch (reconErr: any) {
      console.warn(`[IMAP Poller] Reconciliation error in ${folder}: ${reconErr?.message}`);
    }
  }

  return created;
}

/**
 * Sinkronisasi status baca/belum baca (isRead/unread) untuk kartu existing
 * berdasarkan status terbaru dari Zoho Mail API.
 * status === "0" berarti unread, status === "1" berarti read.
 */
async function syncZohoReadStatus(
  accessToken: string,
  accountId: string,
  tenantId: string,
  emailConfigId: string
): Promise<number> {
  let updated = 0;

  try {
    const { folderId } = await zohoResolveFolderId(accessToken, accountId, 'INBOX');
    if (!folderId) {
      console.log(`[Zoho Status Sync] Tidak dapat resolve folderId INBOX untuk accountId ${accountId}, melewati.`);
      return 0;
    }

    // Ambil semua message summary dari INBOX (pagination hingga 2000)
    let allMessages: any[] = [];
    for (let start = 1; start <= 2001; start += 200) {
      const batch = await zohoFetchMessages(accessToken, accountId, {
        folderId,
        start,
        limit: 200,
      });
      if (batch.length === 0) break;
      allMessages.push(...batch);
      if (batch.length < 200) break;
    }

    if (allMessages.length === 0) {
      console.log(`[Zoho Status Sync] Tidak ada message ditemukan di INBOX accountId ${accountId}`);
      return 0;
    }

    // Bangun map zohoMessageId -> { isRead, isReplied }
    const statusMap = new Map<string, { isRead: boolean; isReplied: boolean }>();
    for (const m of allMessages) {
      const zohoMsgId = String(m.messageId || '');
      if (!zohoMsgId) continue;
      statusMap.set(zohoMsgId, {
        isRead: String(m.status) === '1',
        isReplied: String(m.status2) === '1',
      });
    }

    // Ambil semua card untuk tenant ini (tidak difilter emailConfigId, karena
    // kartu dari shared mailbox mungkin memiliki emailConfigId yang berbeda)
    const cards = await prisma.card.findMany({
      where: {
        tenantId,
        channel: 'email',
        status: { not: 'deleted' },
      },
      select: { id: true, status: true, highlighted: true, metadata: true, messageId: true },
    });

    let matched = 0;
    for (const card of cards) {
      const meta = (card.metadata as Record<string, any>) || {};
      const zohoMsgId = meta.zohoMessageId ? String(meta.zohoMessageId) : undefined;
      const messageId = card.messageId ? String(card.messageId) : undefined;

      const status = zohoMsgId ? statusMap.get(zohoMsgId) : undefined;
      if (!status) continue;

      matched++;

      const updateData: any = {};

      // Sync read/unread: status === "0" = unread, "1" = read
      const newStatus = status.isRead ? 'read' : 'unread';
      if (card.status !== newStatus) {
        updateData.status = newStatus;
      }

      // Sync replied/highlighted
      if (status.isReplied && !card.highlighted) {
        updateData.highlighted = true;
      }

      if (Object.keys(updateData).length > 0) {
        await prisma.card.update({ where: { id: card.id }, data: updateData });
        updated++;
      }
    }

    console.log(`[Zoho Status Sync] accountId ${accountId}: ${matched} kartu cocok, ${updated} diperbarui`);
    return updated;
  } catch (err: any) {
    console.error(`[Zoho Status Sync] Error untuk accountId ${accountId}: ${err?.message}`);
    return 0;
  }
}

const activePollLocks = new Set<string>();
const folderListCache = new Map<string, { folders: string[]; expiresAt: number }>();
const sharedMailboxDiscoveryCache = new Map<string, number>();
const FOLDER_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

export async function processEmailPoll(data: { tenantId: string; emailConfigId: string }) {
  const { tenantId, emailConfigId } = data;

  if (activePollLocks.has(emailConfigId)) {
    console.log(`[IMAP Poller] Polling already in progress for config ${emailConfigId}, skipping concurrent duplicate poll.`);
    return 0;
  }
  activePollLocks.add(emailConfigId);

  try {
    const config = await prisma.emailConfig.findUnique({ where: { id: emailConfigId } });
    if (!config || !config.isActive || config.tenantId !== tenantId) return 0;

    // Check if this OAuth2 config is a dedicated Zoho Shared Mailbox (unique zohoAccountId not owned by a primary config)
    let isDedicatedSharedMailbox = false;
    if (config.authType === 'oauth2' && !config.imapPass && !config.name?.startsWith('Zoho (')) {
      if (config.zohoAccountId) {
        const primaryOwner = await prisma.emailConfig.findFirst({
          where: {
            tenantId,
            isActive: true,
            id: { not: config.id },
            zohoAccountId: config.zohoAccountId,
            OR: [
              { imapPass: { not: null } },
              { name: { startsWith: 'Zoho (' } },
            ],
          },
          select: { id: true },
        });
        isDedicatedSharedMailbox = !primaryOwner;
      }

      if (!isDedicatedSharedMailbox) {
        console.log(`[IMAP Poller] Skipping separate IMAP poll for alias "${config.name}" (managed via primary Zoho mailbox).`);
        return 0;
      }
    }

    let accessToken: string | undefined;
    let password = '';
    if (config.imapPass) {
      // Prioritize direct imapPass if configured on this mailbox
      password = decrypt(config.imapPass);
    } else if (config.authType === 'oauth2') {
      try {
        accessToken = await getValidZohoAccessToken(config.id);
      } catch (err: any) {
        console.error(`[IMAP Poller] Failed to get valid OAuth token for ${config.imapUser}: ${err.message}`);
        return 0;
      }
    }

    // Periodically discover Zoho Shared Mailboxes and sync/upsert their EmailConfig records
    if (accessToken && config.zohoAccountId && !isDedicatedSharedMailbox) {
      const discoveryKey = `${tenantId}:${config.zohoAccountId}`;
      const lastDiscovered = sharedMailboxDiscoveryCache.get(discoveryKey) || 0;
      if (Date.now() - lastDiscovered > FOLDER_CACHE_TTL_MS) {
        sharedMailboxDiscoveryCache.set(discoveryKey, Date.now());
        try {
          const sharedList = await fetchZohoSharedMailboxes(accessToken);
          for (const shared of sharedList) {
            if (!shared.accountId) continue;

            // Update existing EmailConfig with correct zohoAccountId
            await prisma.emailConfig.updateMany({
              where: {
                tenantId,
                isActive: true,
                OR: [
                  { imapUser: { equals: shared.email, mode: 'insensitive' } },
                  { smtpUser: { equals: shared.email, mode: 'insensitive' } },
                ],
                zohoAccountId: { not: shared.accountId },
              },
              data: { zohoAccountId: shared.accountId },
            });

            // Create EmailConfig if not exists for this shared mailbox
            const existingConfig = await prisma.emailConfig.findFirst({
              where: {
                tenantId,
                OR: [
                  { imapUser: { equals: shared.email, mode: 'insensitive' } },
                  { smtpUser: { equals: shared.email, mode: 'insensitive' } },
                ],
              },
            });

            if (!existingConfig) {
              await prisma.emailConfig.create({
                data: {
                  tenantId,
                  name: shared.displayName || shared.email.split('@')[0],
                  imapUser: shared.email,
                  smtpUser: shared.email,
                  authType: 'oauth2',
                  zohoAccountId: shared.accountId,
                  boardId: config.boardId,
                  isActive: true,
                  imapHost: 'imap.zoho.com',
                  imapPort: 993,
                  smtpHost: 'smtp.zoho.com',
                  smtpPort: 465,
                },
              });
              console.log(`[IMAP Poller] Created EmailConfig for shared mailbox: ${shared.email} (accountId: ${shared.accountId}, boardId: ${config.boardId})`);
            }
          }
        } catch (discoveryErr: any) {
          console.warn('[IMAP Poller] Shared mailbox discovery/upsert error:', discoveryErr?.message);
        }
      }
    }

    const imapConfig: Record<string, string> = {
      host: config.imapHost,
      port: String(config.imapPort),
      user: config.imapUser,
    };
    if (accessToken) imapConfig.accessToken = accessToken;
    if (password) imapConfig.password = password;
    if (config.zohoAccountId) imapConfig.zohoAccountId = config.zohoAccountId;

    const isZohoRest = Boolean(!password && accessToken && config.zohoAccountId);
    console.log(`[IMAP Poller] Polling ${config.imapUser} (${isZohoRest ? 'Zoho REST' : 'IMAP'}${isDedicatedSharedMailbox ? ' - Shared Mailbox' : ''})...`);

    let totalCreated = 0;
    // Determine candidate folders: For Zoho defaults to agency folders, for standard Gmail/IMAP defaults to INBOX
    const isZohoHost = config.imapHost?.toLowerCase().includes('zoho');
    // For Zoho REST, only poll INBOX of the primary mailbox.
    // Shared mailboxes are polled separately via fetchZohoSharedMailboxes with their own accountId.
    // Legacy personal folders (Elite, Gold, Premiere, Nell) always return 0 messages for Zoho REST
    // because team emails live in Shared Mailboxes, not personal folders.
    let candidateFolders = ['INBOX'];
    try {
      const tenantRecord = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { companyInfo: true } });
      if (tenantRecord?.companyInfo) {
        const info = JSON.parse(tenantRecord.companyInfo);
        if (Array.isArray(info.pollFolders) && info.pollFolders.length > 0) {
          candidateFolders = Array.from(new Set(['INBOX', ...info.pollFolders]));
        }
      }
    } catch {}

    // Filter to only folders that actually exist on the mail server to prevent Command Failed errors
    // Cache folder listing for 1 hour to prevent redundant IMAP/API LIST calls every 2 minutes
    let folders = ['INBOX'];
    try {
      const cacheKey = `${isZohoRest ? 'rest' : 'imap'}:${config.imapHost}:${config.imapPort}:${config.zohoAccountId || config.imapUser}`;
      const now = Date.now();
      let available: string[] = [];

      const cached = folderListCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        available = cached.folders;
      } else {
        available = await emailAdapter.getAvailableFolders(imapConfig);
        folderListCache.set(cacheKey, {
          folders: available,
          expiresAt: now + FOLDER_CACHE_TTL_MS,
        });
      }

       const systemExclude = new Set(['trash', 'junk', 'spam', 'drafts', 'sent', 'sent messages', 'outbox', 'templates', 'deleted', 'archive', 'all mail', 'starred', 'important', 'bin']);
       const matchedFolders = new Map<string, string>(); // lowercase -> original
       matchedFolders.set('inbox', 'INBOX');

       for (const candidate of candidateFolders) {
         const cLower = candidate.toLowerCase();
         for (const av of available) {
           const avLower = av.toLowerCase();
           if (systemExclude.has(avLower)) continue;
           if (avLower === cLower || avLower.includes(cLower) || cLower.includes(avLower)) {
             if (!matchedFolders.has(avLower)) {
               matchedFolders.set(avLower, av);
             }
           }
         }
       }
       folders = Array.from(matchedFolders.values());
    } catch {
      folders = ['INBOX'];
    }

    for (const folder of folders) {
      const created = await pollFolder(imapConfig, folder, tenantId, emailConfigId, {
        email: (config.smtpUser || config.imapUser).toLowerCase().trim(),
        isDedicatedSharedMailbox,
        pollSharedMailboxes: true,
      });
      totalCreated += created;
    }

    // Poll shared mailboxes (Zoho REST only) — separate from primary mailbox
    if (isZohoRest && config.zohoAccountId && accessToken) {
      try {
        const sharedMailboxes = await fetchZohoSharedMailboxes(accessToken);
        if (sharedMailboxes.length === 0) {
          console.log(`[IMAP Poller] Tidak ada shared mailbox ditemukan untuk ${config.imapUser}, melewati polling shared mailbox.`);
        }
        for (const smb of sharedMailboxes) {
          if (!smb.accountId) continue;
          if (smb.accountId === config.zohoAccountId) continue;
          console.log(`[IMAP Poller] Polling shared mailbox INBOX: ${smb.email} (accountId: ${smb.accountId}) untuk ${config.imapUser}`);

          // Look up or create EmailConfig for this shared mailbox so cards
          // are routed to the correct EmailConfig.id and sub-board
          let smbConfig = await prisma.emailConfig.findFirst({
            where: {
              tenantId,
              OR: [
                { imapUser: { equals: smb.email, mode: 'insensitive' } },
                { smtpUser: { equals: smb.email, mode: 'insensitive' } },
              ],
            },
          });

          if (!smbConfig) {
            smbConfig = await prisma.emailConfig.create({
              data: {
                tenantId,
                name: smb.displayName || smb.email.split('@')[0],
                imapUser: smb.email,
                smtpUser: smb.email,
                authType: 'oauth2',
                zohoAccountId: smb.accountId,
                boardId: config.boardId,
                isActive: true,
                imapHost: 'imap.zoho.com',
                imapPort: 993,
                smtpHost: 'smtp.zoho.com',
                smtpPort: 465,
              },
            });
            console.log(`[IMAP Poller] Created EmailConfig for shared mailbox: ${smb.email} (accountId: ${smb.accountId}, boardId: ${config.boardId})`);
          }

          // Buat salinan imapConfig dengan zohoAccountId dari shared mailbox tersebut
          const smbImapConfig: Record<string, string> = { ...imapConfig };
          if (smb.accountId) smbImapConfig.zohoAccountId = smb.accountId;

          // Use pollFolder (not pollInbox) so cards are created with the correct emailConfigId
          const smbCreated = await pollFolder(smbImapConfig, 'INBOX', tenantId, smbConfig.id, {
            email: smb.email,
            isDedicatedSharedMailbox: true,
          });
          totalCreated += smbCreated;
        }
        console.log(`[IMAP Poller] Shared mailbox poll complete untuk ${config.imapUser}, total sekarang ${totalCreated}`);
      } catch (smbErr: any) {
        console.warn(`[IMAP Poller] Shared mailbox poll error untuk ${config.imapUser}: ${smbErr?.message}`);
      }
    }

    // Zoho REST status sync untuk kartu existing (update isRead/unread dari Zoho Mail API)
    if (isZohoRest && config.zohoAccountId && accessToken) {
      try {
        console.log(`[IMAP Poller] Memulai sinkronisasi status baca/belum baca (Zoho REST) untuk ${config.imapUser}...`);
        const updatedStatus = await syncZohoReadStatus(accessToken, config.zohoAccountId, tenantId, emailConfigId);
        if (updatedStatus > 0) {
          console.log(`[IMAP Poller] Status sinkronisasi Zoho REST: ${updatedStatus} kartu diperbarui untuk ${config.imapUser}`);
        }
      } catch (statusErr: any) {
        console.warn(`[IMAP Poller] Status sinkronisasi Zoho REST error untuk ${config.imapUser}: ${statusErr?.message}`);
      }
    }

    // Zoho REST status sync untuk shared mailbox existing cards
    if (isZohoRest && config.zohoAccountId && accessToken) {
      try {
        const sharedMailboxes = await fetchZohoSharedMailboxes(accessToken);
        for (const smb of sharedMailboxes) {
          if (!smb.accountId) continue;
          if (smb.accountId === config.zohoAccountId) continue;
          try {
            const updated = await syncZohoReadStatus(accessToken, smb.accountId, tenantId, emailConfigId);
            if (updated > 0) {
              console.log(`[IMAP Poller] Status sinkronisasi shared mailbox ${smb.email}: ${updated} kartu diperbarui`);
            }
          } catch (smbStatusErr: any) {
            console.warn(`[IMAP Poller] Status sinkronisasi shared mailbox ${smb.email} error: ${smbStatusErr?.message}`);
          }
        }
      } catch (smbListErr: any) {
        console.warn(`[IMAP Poller] Gagal mengambil daftar shared mailbox untuk status sync: ${smbListErr?.message}`);
      }
    }

    console.log(`[IMAP Poller] Total: ${totalCreated} new cards created for ${config.imapUser}`);

    // Sync read/unread status for existing IMAP cards (Zoho REST already updates status during pollFolder)
    if (!isZohoRest) {
      console.log(`[IMAP Poller] Starting status sync for ${folders.length} folders...`);
      for (const folder of folders) {
        try {
          const statusMap = await emailAdapter.syncReadStatus(imapConfig, folder);
          if (statusMap.size === 0) {
            console.log(`[IMAP Poller] Status sync ${folder}: empty map, skipping`);
            continue;
          }

          const cards = await prisma.card.findMany({
            where: {
              tenantId,
              emailConfigId,
              imapFolder: folder,
            },
            select: { id: true, imapUid: true, messageId: true, status: true },
          });
          console.log(`[IMAP Poller] Status sync ${folder}: ${statusMap.size} entries, ${cards.length} cards`);

          let updated = 0;
          let matched = 0;
          for (const card of cards) {
            // Primary: match by Message-ID (stable)
            let status: { isRead: boolean; isReplied: boolean } | undefined;
            if (card.messageId) {
              status = statusMap.get(card.messageId);
            }
            // Fallback: match by UID (may be stale after compaction)
            if (!status && card.imapUid) {
              status = statusMap.get(`uid:${card.imapUid}`);
            }
            if (!status) continue;
            matched++;

            const updateData: any = {};

            // Sync read/unread status
            const newStatus = status.isRead ? 'read' : 'unread';
            if (card.status !== newStatus) {
              updateData.status = newStatus;
            }

            // Sync reply detection — if email has \Answered flag, mark card as highlighted (replied)
            if (status.isReplied) {
              updateData.highlighted = true;
              console.log(`[IMAP Poller] Detected reply for card ${card.messageId} — marking as highlighted`);
            }

            if (Object.keys(updateData).length > 0) {
              await prisma.card.update({ where: { id: card.id }, data: updateData });
              updated++;
            }
          }
          console.log(`[IMAP Poller] Status sync ${folder}: ${matched} matched, ${updated} updated`);
        } catch (err: any) {
          console.error(`[IMAP Poller] Status sync error for ${folder}: ${err.message}`);
        }
      }
    }

    await prisma.emailConfig.update({
      where: { id: config.id },
      data: { lastPolledAt: new Date() },
    });

    return totalCreated;
  } finally {
    activePollLocks.delete(emailConfigId);
  }
}
