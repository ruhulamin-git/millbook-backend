# MillBooks Backend (Node.js + Express.js + PostgreSQL + Socket.IO)

Standalone REST API & WebSocket backend for **MillBooks — Flour Mill ERP**.

## Stack
- Node.js + Express.js + TypeScript (strict)
- PostgreSQL via `pg` (`node-postgres`) with CLI migration & seed scripts
- Socket.IO WebSocket server (authenticated org/owner/user rooms)
- JWT Access + HttpOnly Refresh Cookie Auth + Granular Role & Permission RBAC
- Zod validation, ExcelJS exports, pdf-lib invoice PDF, Vitest test suite

## Quick Start
```bash
cp .env.example .env
npm install
npm run db:migrate
npm run db:seed
npm run dev
```

API runs on `http://localhost:4000` (`/health`, `/api/v1/*`, Socket.IO on `/socket.io`).

## Database Scripts
- `npm run db:migrate` — Create/update all PostgreSQL tables, enums, and indexes
- `npm run db:seed` — Seed default organization, roles, demo users, units, products, and CoA
- `npm run db:clean` — Truncate all tables cleanly
- `npm run db:reset` — Drop all tables and enums (destructive)

## Verification
```bash
npm run typecheck
npm test
npm run build
```
