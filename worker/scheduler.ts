import prisma from '../src/lib/prisma';
import { emailPollQueue, autoAdvanceQueue } from '../queue';

const POLL_INTERVAL_MS = parseInt(process.env.IMAP_POLL_INTERVAL_MS || '', 10) || 2 * 60 * 1000; // default 2 minutes
const ADVANCE_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const WARMUP_CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

export function startSchedulers() {
  // Only run automatic cron polling in the worker process.
  // The Next.js web server (kanban-web) must NOT run background schedulers
  // to prevent duplicate polling between web and worker processes.
  // Manual "Sync" button via /api/sync remains functional in both.
  if (process.env.WORKER_MODE !== 'true') {
    console.log('[Scheduler] Skipping automatic cron scheduling (WORKER_MODE not set). Manual sync via /api/sync is still available.');
    return;
  }
  // Reset daily quotas & auto-increment warmup accounts
  async function checkDailyWarmupAndQuotaReset() {
    try {
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const accountsToReset = await prisma.outreachAccountConfig.findMany({
        where: {
          lastResetDate: { lt: today },
        },
      });

      for (const acc of accountsToReset) {
        let newLimit = acc.currentWarmupLimit;
        if (acc.warmupEnabled && acc.currentWarmupLimit < acc.targetDailyLimit) {
          newLimit = Math.min(acc.currentWarmupLimit + (acc.rampUpPerDay || 5), acc.targetDailyLimit);
          console.log(`[Scheduler] Warming up mailbox ${acc.senderEmail}: limit increased from ${acc.currentWarmupLimit} to ${newLimit}/day`);
        }

        await prisma.outreachAccountConfig.update({
          where: { id: acc.id },
          data: {
            sentToday: 0,
            currentWarmupLimit: newLimit,
            lastResetDate: new Date(),
          },
        });
      }

      if (accountsToReset.length > 0) {
        console.log(`[Scheduler] Reset daily quotas for ${accountsToReset.length} outreach mailboxes`);
      }
    } catch (err) {
      console.error('[Scheduler] Error in warmup & quota reset:', err);
    }
  }

  // Poll all tenants' inboxes every 30 minutes
  async function pollAllTenants() {
    console.log('[Scheduler] Starting email poll for all tenants...');
    try {
      const allConfigs = await prisma.emailConfig.findMany({
        where: { isActive: true },
        select: { tenantId: true, id: true, name: true, authType: true, imapPass: true, zohoAccountId: true },
      });

      const primaryZohoIdsByTenant = new Set(
        allConfigs
          .filter((c) => c.zohoAccountId && (Boolean(c.imapPass) || c.name?.startsWith('Zoho (')))
          .map((c) => `${c.tenantId}:${c.zohoAccountId}`)
      );

      const configs = allConfigs.filter((c) => {
        if (c.authType !== 'oauth2') return true;
        if (Boolean(c.imapPass)) return true;
        if (c.name?.startsWith('Zoho (')) return true;
        // Poll dedicated Zoho Shared Mailboxes whose mailboxId differs from primary Zoho accountId
        if (c.zohoAccountId && !primaryZohoIdsByTenant.has(`${c.tenantId}:${c.zohoAccountId}`)) return true;
        return false;
      });

      for (const config of configs) {
        await emailPollQueue.add('poll_inbox', {
          type: 'poll_inbox',
          tenantId: config.tenantId,
          emailConfigId: config.id,
        });
        // Stagger job dispatch ~1.5s to avoid simultaneous DB/IMAP connection spikes
        await new Promise((r) => setTimeout(r, 1500));
      }

      console.log(`[Scheduler] Queued ${configs.length} poll jobs`);
    } catch (err) {
      console.error('[Scheduler] Error polling tenants:', err);
    }
  }

  // Check auto-advance every hour
  async function checkAutoAdvance() {
    console.log('[Scheduler] Checking auto-advance...');
    try {
      const staleCards = await prisma.card.findMany({
        where: {
          highlighted: false,
          nextFollowUpAt: { lte: new Date() },
          column: {
            title: { startsWith: 'Follow up' },
          },
        },
        select: { id: true, tenantId: true },
      });

      for (const card of staleCards) {
        await autoAdvanceQueue.add('advance_card', {
          type: 'advance_card',
          tenantId: card.tenantId,
          cardId: card.id,
        });
      }
    } catch (err) {
      console.error('[Scheduler] Error checking auto-advance:', err);
    }
  }

  // Check automated multi-step drip follow-up sequences (1 to 3 steps)
  async function checkDripFollowUpSequence() {
    try {
      const activeDripCampaigns = await prisma.outreachCampaign.findMany({
        where: {
          status: 'RUNNING',
          dripEnabled: true,
        },
        select: {
          id: true,
          tenantId: true,
          dripStepsCount: true,
          dripDelayDays: true,
          dripDelayDays2: true,
          dripDelayDays3: true,
        },
      });

      if (activeDripCampaigns.length === 0) return;

      const { dispatchDripFollowUp } = await import('../src/lib/outreach-dispatcher');

      for (const camp of activeDripCampaigns) {
        const now = new Date();
        const maxSteps = camp.dripStepsCount || 1;

        // Query eligible leads for step 1, step 2, or step 3
        const eligibleLeads = await prisma.outreachLead.findMany({
          where: {
            campaignId: camp.id,
            status: 'DISPATCHED',
            repliedAt: null,
            dripStatus: 'IDLE',
            OR: [
              {
                currentDripStep: 0,
                sentAt: {
                  lte: new Date(now.getTime() - (camp.dripDelayDays || 7) * 24 * 60 * 60 * 1000),
                },
              },
              ...(maxSteps >= 2 ? [{
                currentDripStep: 1,
                dripSentAt: {
                  lte: new Date(now.getTime() - (camp.dripDelayDays2 || 7) * 24 * 60 * 60 * 1000),
                },
              }] : []),
              ...(maxSteps >= 3 ? [{
                currentDripStep: 2,
                dripSentAt: {
                  lte: new Date(now.getTime() - (camp.dripDelayDays3 || 7) * 24 * 60 * 60 * 1000),
                },
              }] : []),
            ],
          },
          select: { id: true, email: true, currentDripStep: true },
          take: 20,
        });

        for (const lead of eligibleLeads) {
          const nextStep = lead.currentDripStep + 1;
          try {
            const res = await dispatchDripFollowUp({
              leadId: lead.id,
              tenantId: camp.tenantId,
              stepNumber: nextStep,
            });
            if (res.success) {
              console.log(`[Scheduler] Drip follow-up step ${nextStep} sent to ${lead.email} for campaign ${camp.id}`);
            }
            // Stagger follow-up dispatches (2.5s) to strictly respect SMTP rate limits and avoid ESP bans
            await new Promise((resolve) => setTimeout(resolve, 2500));
          } catch (dripErr: any) {
            console.error(`[Scheduler] Error sending drip step ${nextStep} to ${lead.email}:`, dripErr?.message || dripErr);
          }
        }
      }
    } catch (err) {
      console.error('[Scheduler] Error in drip follow-up sequence check:', err);
    }
  }

  // Run immediately on startup
  pollAllTenants();
  checkDailyWarmupAndQuotaReset();
  checkDripFollowUpSequence();

  // Then schedule
  setInterval(pollAllTenants, POLL_INTERVAL_MS);
  setInterval(checkAutoAdvance, ADVANCE_CHECK_INTERVAL_MS);
  setInterval(checkDailyWarmupAndQuotaReset, WARMUP_CHECK_INTERVAL_MS);
  setInterval(checkDripFollowUpSequence, WARMUP_CHECK_INTERVAL_MS);

  console.log('[Scheduler] Cron jobs registered');
  console.log(`[Scheduler] Email poll every ${POLL_INTERVAL_MS / 60000} minutes`);
  console.log(`[Scheduler] Auto-advance check every ${ADVANCE_CHECK_INTERVAL_MS / 60000} minutes`);
  console.log(`[Scheduler] Warmup & Quota check every ${WARMUP_CHECK_INTERVAL_MS / 60000} minutes`);
  console.log(`[Scheduler] Drip Follow-up check every ${WARMUP_CHECK_INTERVAL_MS / 60000} minutes`);
}
