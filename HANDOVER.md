# HANDOVER.md — Kanban CRM

## 1. Project Overview & Core Objective

Kanban CRM is a web-based CRM + Outreach platform for B2B sales teams. It combines a Kanban board for lead management with an automated cold-email outreach engine (sourcing, drafting, dispatch). Target users: sales/ops teams managing prospects across pipeline stages.

**Tech Stack:** Next.js 16 (App Router), React 18, TypeScript, Tailwind CSS, Prisma 5, PostgreSQL (Supabase), NextAuth (JWT), BullMQ + Redis, Playwright E2E. Runtime: Node.js 20, PM2 on VPS, Cloudflare Tunnel. External gateways: Treg (B2B lead search, primary), Outscraper, Apify, Reoon/Bouncer/Hunter (email verification), Zoho OAuth (email), OpenAI-compatible AI router.

## 2. Environment Setup & Deployment

- Install: `npm install`
- DB: `npx prisma generate && npx prisma db push` (use DIRECT_URL port 5432)
- Dev: `npm run dev` (port 3099) or `npm run dev:all` (includes worker)
- Prod: `npm run build && npm run start:all` under PM2
- Worker: `npm run worker` (BullMQ consumer)
- E2E: `npx playwright test`
- Required env (keys only): DATABASE_URL, DIRECT_URL, REDIS_URL, NEXTAUTH_SECRET, NEXTAUTH_URL, AUTH_TRUST_HOST, ENCRYPTION_KEY, ADMIN_EMAIL, ADMIN_PASSWORD, AI_API_KEY, AI_API_BASE, AI_MODEL, ZOHO_CLIENT_ID/SECRET/REDIRECT_URI, APIFY_API_TOKEN, REOON_API_KEY, BOUNCER_API_KEY, HUNTER_API_KEY, OUTSCRAPER_API_KEY, TREG_API_KEY, TAVILY_API_KEY.

## 3. Architecture & Codebase Map

```
src/
  app/           # Next.js routes (dashboard, api/*)
  components/    # UI (kanban/, layout/)
  lib/           # prisma, auth-guards, treg*, outreach-*, ai
  server/        # auth, actions (user, invitation, profile)
  providers/     # SocketProvider
worker/          # BullMQ worker (index.ts)
queue/           # Queue definitions
prisma/          # schema, seed
tests/e2e/       # Playwright specs
```

Flow: Browser → Next.js API routes → Prisma/PostgreSQL; long tasks (scrape/dispatch) enqueued to BullMQ, processed by worker; real-time via SocketProvider.

## 4. Completed Features & Status

- [Ready/QA Tested] Kanban board CRUD, columns, cards, drag/move, quick actions Move/Snooze (optimistic).
- [Ready/QA Tested] Board Lead Inspection drawer (bird-eye), bulk sender assign, move-to-board, delete.
- [Ready/QA Tested] Draft preview modal (z-70 above drawer).
- [Ready/QA Tested] Outreach campaigns: create/edit/delete, multi-sender, sourcing (Treg→Outscraper→Apify), email verification, dispatch queue.
- [Ready/QA Tested] Auth: credentials + Google, JWT session, admin/member roles, email invitations (48h token).
- [Ready/QA Tested] Tenant isolation on boards/cards/campaigns; admin-only guards on users/invitations/boards/columns/email-configs/zoho/dispatch/billing/lead-delete.
- [Implemented - Needs Final Check] DB pool tuning (connection_limit 10); auth flakiness via tunnel.

## 5. Known Issues, Edge Cases & Technical Debt

- Auth session occasionally redirects to /login when accessed via Cloudflare tunnel (NEXTAUTH_URL mismatch).
- Outreach sourcing fails when Treg saldo < $0.05 (HTTP 402); quota not yet replenished.
- Member role can still view Outreach billing view (now guarded) but frontend menus not role-gated.
- Optimistic quick actions lack per-card loading indicator.
- No keyboard shortcuts (intentionally rejected).
- DB pool still session mode (port 5432); consider transaction mode for runtime.

## 6. To-Do Next & Roadmap

**Priority 1 (Immediate/Pre-Launch):**
- Set NEXTAUTH_URL to final domain; verify auth stability (src/server/auth.ts, middleware if added).
- Replenish Treg quota or disable sourcing with clear banner.
- Smoke test role gating end-to-end.

**Priority 2 (Core Enhancements):**
- Add loading indicators to Kanban quick actions (src/components/kanban/KanbanBoard.tsx).
- Outreach shortfall empty-state with "Start Sourcing" CTA (src/app/dashboard/outreach/[id]).
- Role-based menu visibility in Sidebar for member.

**Priority 3 (Future Scale):**
- Transaction pooler (port 6543) for runtime; keep direct URL for migrations.
- Per-user board access UI (userBoardMap editor).
- E2E coverage for member role & invitation flow.
- Named Cloudflare Tunnel for stable domain.
