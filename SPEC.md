# NimbusLab — Technical Specification (`SPEC.md`)

**Problem:** Cloud Hackathon 2026 — Problem 1 (NimbusLab: Mini IaaS Console)  
**Roll Number:** `2500321540058`  
**Problem ID:** `1`

This document is the single source of truth for all architecture, data model, placement, concurrency, billing, auth, and API decisions. Every implementation task must follow this spec.

---

## 1. Stack & Monorepo Layout

- **Monorepo root:** `c:\nimbuslab`
- **Frontend (`/frontend`):** Plain HTML, CSS, and vanilla JavaScript. No build step, no frameworks. Deployed to **Vercel**.
- **Backend (`/backend`):** Node.js + Express + official `mongodb` driver. No Mongoose, no ORM, no other frameworks. Deployed to **Render**.
- **Database:** **MongoDB Atlas** (M0 free tier). Stateless backend — nothing important in server memory or local disk.
- **Code quality:** Small, readable, well-commented files so every file can be explained in a 3-minute viva and modified live if requested.

### Directory Structure

```text
nimbuslab/
├── .env.example          # Env var names only (no values)
├── .gitignore            # .env, node_modules/, etc.
├── README.md             # Follows Hackathon PDF Page 3 template
├── SPEC.md               # This specification
├── frontend/
│   ├── index.html        # Login + Console UI
│   ├── styles.css        # Clean, responsive styling
│   └── app.js            # Vanilla JS API client & DOM rendering
└── backend/
    ├── package.json      # Scripts: start, test (`node --test`)
    ├── config.js         # ALL system parameters & OS image catalogue
    ├── db.js             # MongoDB Atlas connection, seeding, transaction lock
    ├── placement.js      # Pure functions for host usage, First-Fit, Best-Fit, rejections
    ├── billing.js        # Pure functions for event-log-based metering & billing
    ├── auth.js           # bcryptjs + JWT helpers and Express auth middleware
    ├── routes.js         # Express API routes
    ├── server.js         # Express app, CORS, /health, startup & error handling
    └── tests/
        ├── placement.test.js
        └── billing.test.js
```

---

## 2. System Parameters (`backend/config.js`)

All system parameters live in `backend/config.js` so they are easy to locate and modify live:

| Parameter | Value | Notes |
| --- | --- | --- |
| Physical hosts | `4` | `host-1`, `host-2`, `host-3`, `host-4` (numbered `1..4`) |
| Physical cores per host | `16` | |
| Physical RAM per host | `32` GB | RAM is **never** overcommitted |
| CPU overcommit ratio | `1.5` | `16 * 1.5 = 24` vCPU per host |
| Default placement policy | `'bestfit'` | Switchable by admin to `'firstfit'` |
| vCPU billing rate | `3` | ₹3 per vCPU-hour |
| RAM billing rate | `0.5` | ₹0.50 per GB-hour of RAM |
| OS image catalogue | `4+` images | e.g. `ubuntu-24.04`, `debian-12`, `alpine-3.20`, `rocky-9` |

---

## 3. Data Model (MongoDB Atlas)

Collections: `hosts`, `vms`, `events`, `users`, `settings`.

### 3.1 `hosts`
Static host definitions seeded on startup (4 documents):
- `_id`: `'host-1'` .. `'host-4'`
- `number`: `1` .. `4` (used for lowest-numbered host ordering)
- `name`: `'Host 1'` .. `'Host 4'`
- `physicalCores`: `16`
- `vcpuCapacity`: `24` (`16 * 1.5`)
- `ramCapacityGb`: `32`

> **Rule:** Never store `usedVcpu`, `freeVcpu`, `usedRam`, or `freeRam` in `hosts`. Live used and free resources are always calculated dynamically from VMs with `status === 'Running'`.

### 3.2 `vms`
- `_id`: ObjectId (or string UUID)
- `name`: string (VM name)
- `tenantId`: string (always taken from JWT, never from request body)
- `vcpu`: number (positive integer)
- `ram`: number (GB, positive number/integer)
- `osImage`: string (must be in `config.OS_IMAGES`)
- `hostId`: string (`'host-1'` .. `'host-4'`) — retained when `Stopped`
- `status`: `'Running' | 'Stopped' | 'Terminated'`
- `createdAt`: Date (server time)
- `updatedAt`: Date (server time)

Lifecycle resource rules:
- **Running:** consumes `vcpu` and `ram` on `hostId`.
- **Stopped:** keeps its `hostId` (affinity), consumes `0` CPU and `0` RAM.
- **Terminated:** consumes `0` CPU and `0` RAM.

### 3.3 `events`
Immutable audit & metering log. Every `create`, `start`, `stop`, `terminate`, and `migrate` writes an event with:
- `vmId`: string
- `tenantId`: string
- `action`: `'CREATE' | 'START' | 'STOP' | 'TERMINATE' | 'MIGRATE'`
- `vcpu`: number
- `ram`: number
- `fromHost`: string | null (`null` on `CREATE`; previous/current `hostId` on `START`/`STOP`/`TERMINATE`/`MIGRATE`)
- `toHost`: string | null (target `hostId` on `CREATE`/`START`/`MIGRATE`; `null` on `STOP`/`TERMINATE`)
- `timestamp`: Date (server time `new Date()`)

### 3.4 `users`
Seeded on startup if empty (passwords hashed with `bcryptjs` from env vars):
- `username`: `'admin'`, `role`: `'admin'`, `tenantId`: `'admin'`, password from `ADMIN_PASSWORD`
- `username`: `'tenant1'`, `role`: `'tenant'`, `tenantId`: `'tenant-1'`, password from `TENANT_PASSWORD`
- `username`: `'tenant2'`, `role`: `'tenant'`, `tenantId`: `'tenant-2'`, password from `TENANT_PASSWORD`

### 3.5 `settings`
- Policy document (`_id: 'policy'`): `{ _id: 'policy', placementPolicy: 'bestfit' | 'firstfit', updatedAt: Date }`
- Cluster lock document (`_id: 'cluster_lock'`): `{ _id: 'cluster_lock', version: 0 }`

---

## 4. Placement Logic (`backend/placement.js` — Pure Functions)

All placement functions are pure (no DB calls, no side effects) and tested with `node --test`.

1. **Compute Host Usage:**
   - Group `vms` where `vm.status === 'Running'` by `vm.hostId`.
   - For each host:
     - `usedVcpu = sum(vm.vcpu)`, `freeVcpu = host.vcpuCapacity - usedVcpu`
     - `usedRam = sum(vm.ram)`, `freeRam = host.ramCapacityGb - usedRam`
2. **Candidate Filtering:**
   - A host fits `{ vcpu, ram }` iff `freeVcpu >= vcpu && freeRam >= ram`.
3. **Policies:**
   - **First-Fit (`'firstfit'`):** Lowest `host.number` among fitting hosts.
   - **Best-Fit (`'bestfit'`):** Among fitting hosts, minimum `(freeRam - ram)`, tie-broken by minimum `(freeVcpu - vcpu)`, then lowest `host.number`.
4. **Exact Rejection Reasons:**
   - If no host has `freeRam >= ram`: `"no host has <ram> GB free RAM"`
   - Else if no host has `freeVcpu >= vcpu`: `"no host has <vcpu> free vCPU"`
   - Else (some host has enough RAM and some host has enough vCPU, but no single host has both): `"no single host has both"`
5. **Restarting a Stopped VM (`start`):**
   - Check the VM's current `hostId` first. If it has room, restart on that same host.
   - Otherwise, run the active placement policy (`bestfit` or `firstfit`) across all hosts to auto-migrate and start the VM on the selected host.
   - Otherwise, reject with the exact placement rejection reason.
6. **Live Migration (`migrate`):**
   - Allowed for `Running` VMs only (reject `Stopped` or `Terminated`).
   - Target host must exist, differ from current `hostId`, and have room (`freeVcpu >= vm.vcpu && freeRam >= vm.ram`); otherwise reject with the exact reason.

---

## 5. Concurrency Control

Every operation that consumes or alters host capacity (`create`, `start`, `stop`, `terminate`, `migrate`) executes inside a MongoDB transaction (`session.withTransaction(...)`).

Inside the transaction, **the very first operation** is:
```js
await db.collection('settings').updateOne(
  { _id: 'cluster_lock' },
  { $inc: { version: 1 } },
  { session }
);
```
This acquires a write lock on the single `cluster_lock` document, serializing concurrent capacity-changing transactions so two simultaneous requests can never overfill a host.

---

## 6. Billing (`backend/billing.js` — Pure Functions)

Billing is computed **strictly from the `events` log** (never from `createdAt` or stored counters) and tested with `node --test`.

- For each VM's events sorted chronologically by `timestamp`:
  - `CREATE` or `START` opens a `Running` interval `[timestamp, null]` with `{ vcpu, ram }`.
  - `MIGRATE` does **not** close or break an open `Running` interval.
  - `STOP` or `TERMINATE` closes the open `Running` interval at `timestamp`.
  - If an interval remains open at billing time, it is closed at `now` (passed as an argument for deterministic unit testing).
- Stopped time is free (₹0).
- Duration in hours: `hours = (end - start) / (1000 * 60 * 60)`
- Interval cost: `hours * (vcpu * 3 + ram * 0.5)`
- Output includes per-VM breakdown (`vcpuHours`, `ramGbHours`, `cost`) and tenant totals (`totalVcpuHours`, `totalRamGbHours`, `totalCost`).

---

## 7. Authentication & Authorization (`backend/auth.js`)

- Password hashing: `bcryptjs`.
- Tokens: `jsonwebtoken` (JWT) signed with `JWT_SECRET`.
- **Tenant Isolation:**
  - `tenantId` is **always** read from the verified JWT payload (`req.user.tenantId`), never from `req.body`.
  - A tenant accessing or modifying another tenant's VM or bill receives `403` (or `404`).
  - Only `admin` can:
    - Migrate a VM (`PATCH /api/vms/:id` with `action: 'migrate'`)
    - Change placement policy (`PUT /api/settings`)
    - View host details showing all tenants' VMs (`GET /api/hosts`).

---

## 8. REST API Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Returns `{"roll_no":"2500321540058","problem":1,"commit":"<7-char-git-sha-or-local>"}` |
| `POST` | `/api/login` | Public | Validates credentials, returns `{ token, user }` |
| `POST` | `/api/vms` | Tenant / Admin | Creates & places VM in transaction; writes `CREATE` event |
| `GET` | `/api/vms` | Tenant / Admin | Lists own VMs (tenant) or all VMs (admin) |
| `PATCH` | `/api/vms/:id` | Tenant / Admin | `{ action: 'start' \| 'stop' \| 'terminate' \| 'migrate', targetHostId? }`. `migrate` is admin-only. |
| `GET` | `/api/hosts` | Tenant / Admin | Returns 4 hosts with physical/virtual capacity and live used/free CPU & RAM. Admin sees all VM details on each host; tenants see aggregate host capacity (and only their own VM details). |
| `GET` | `/api/tenants/:id/bill` | Tenant (own) / Admin | Computes itemized & total bill from `events` |
| `GET` | `/api/settings` | Tenant / Admin | Returns active placement policy |
| `PUT` | `/api/settings` | Admin only | Updates placement policy (`'bestfit'` \| `'firstfit'`) |
| `GET` | `/api/events` | Tenant / Admin | Lists own events (tenant) or all events (admin) |

---

## 9. Environment Variables & Git Hygiene

- `.env.example` (names only, no secrets):
  - `MONGODB_URI`
  - `JWT_SECRET`
  - `ADMIN_PASSWORD`
  - `TENANT_PASSWORD`
  - `FRONTEND_URL`
- `.gitignore`: `.env`, `node_modules/`, `.DS_Store`
- CORS: Allow origin `process.env.FRONTEND_URL` (plus localhost during local dev if `FRONTEND_URL` is unset or comma-separated).

---

## 10. Delivery Plan (Must-Haves First)

1. Backend core: `config.js`, `placement.js` + tests, `billing.js` + tests.
2. Persistence & auth: `db.js`, `auth.js`, `routes.js`, `server.js`, `/health`.
3. Frontend console (`/frontend`): Login, Host Dashboard, Create VM + OS catalogue, VM Lifecycle & Admin Migration, Policy Switcher, Event Log, Tenant Billing.
4. Bonus features (only after all must-haves are verified): e.g. VM Consolidation / Energy Saved, Utilisation Heatmap.
5. Documentation & Submission: `README.md` (Page 3 template), architecture diagram, 2–3 min demo video, live Vercel + Render + Atlas deployment.
