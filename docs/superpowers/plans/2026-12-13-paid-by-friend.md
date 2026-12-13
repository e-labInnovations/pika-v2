# Paid by a friend — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An expense can be "paid by" a friend: no account, the friend's balance moves toward "I owe them", optionally linked to one of their open shares.

**Architecture:** New `paidBy` relationship on `transactions`; `account` becomes nullable. One pure validator (`src/utilities/paidBy.ts`) used by a beforeChange hook. Balance math gets a `paidFor` input; monthly people reuses the same rule. Every create/edit/display path in web, admin, MCP, AI and the Expo app learns the field.

**Tech Stack:** Payload 3 + Next.js + Postgres (pika-v2), Expo + Apollo GraphQL (pika-app), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-paid-by-friend-design.md` (read it; the UI inventory tables there are the checklist for Tasks 5 and 11–13).

## Global Constraints

- Backend package manager: `npx -y pnpm@10.32.1` (never bare `pnpm`). App: `npm`.
- Never install from the corp jfrog registry; no new dependencies are needed.
- Commits: local only, one per task, on branch `feat/paid-by` in each repo. No Co-Authored-By / Claude attribution lines. Never push or deploy.
- Do not read `.env`. Do not run `next dev` / `payload migrate` (dev schema push would alter whatever DB `.env` names). Run only pure tests (`tests/unit/*`, and `tests/int/personBalance.int.spec.ts`, which imports pure functions only). DB-backed int specs: ask the user first.
- Sign convention: person balance > 0 → I owe them; < 0 → they owe me.
- Error copy (exact):
  - `Only expenses can be paid by a friend.` (path `paidBy`)
  - `An expense paid by a friend has no split shares.` (path `shares`)
  - `An expense paid by a friend cannot also be tagged with a person.` (path `person`)
  - `Choose an account, or who paid.` (path `account`)
- UI copy: label `Paid by`; display `Paid by <name>`; form hint `Amount = your part`; person-screen buttons `They paid` and `They paid for something`.
- App style: `className`, no `StyleSheet.create`, Obsidian design tokens (pika-app `CLAUDE.md`).

## Review Focus

1. Editing an existing account expense into a friend-paid one (and back): the account must actually be cleared/set; untouched fields untouched. → Task 4 `formToEdit` tests, Task 1 hook test on update with `originalDoc`.
2. Changing type from expense to income on a friend-paid row: `paidBy` cleared, account then required. → Task 1 test.
3. A friend-paid expense linked `repaid` to a shared expense where that friend has **no** share: must not be counted as an old-style split payback (balance still +amount). → Task 2 test.
4. Amount larger than what the friend owed: balance flips sign, no clamping. → Task 2 test.
5. Old app builds reading `t.account.name` on a friend-paid row. → Task 9 ships null guards first, as its own commit.

---

## Backend (pika-v2)

### Task 1: Schema, validation, migration

**Files:**
- Create: `src/utilities/paidBy.ts`
- Modify: `src/collections/Transactions.ts` (account field ~278, person field ~316, hooks ~159, defaultColumns ~149)
- Create: `src/migrations/20261213_000000_add_transaction_paid_by.ts`; Modify: `src/migrations/index.ts`
- Test: `tests/unit/paidBy.spec.ts`

**Interfaces:**
- Produces: `paidByErrors(tx: PaidByInput): { message: string; path: string }[]`, `idOrNull(v: unknown): string | null`, `type PaidByInput = { type?: string | null; paidBy?: unknown; account?: unknown; toAccount?: unknown; person?: unknown; shares?: unknown[] | null }`.

- [ ] **Step 1: Write failing tests** in `tests/unit/paidBy.spec.ts`:
  - `paidByErrors({ type: 'expense', paidBy: 'p1' })` → `[]`
  - `{ type: 'income', paidBy: 'p1' }` → one error, path `paidBy`, exact copy above
  - `{ type: 'expense', paidBy: 'p1', shares: [{ person: 'p2', amount: '5' }] }` → path `shares`
  - `{ type: 'expense', paidBy: 'p1', person: 'p2' }` → path `person`
  - `{ type: 'expense', paidBy: { id: 'p1' } }` → `[]` (populated relation accepted)
  - `{ type: 'expense' }` (no paidBy, no account) → `[]` (account requirement is the field validator's job)
- [ ] **Step 2:** `npx -y pnpm@10.32.1 test:unit` → FAIL (module missing).
- [ ] **Step 3: Implement** `src/utilities/paidBy.ts` (pure, no Payload imports).
- [ ] **Step 4: Wire the collection:**
  - `paidBy` field after `person`: `type: 'relationship'`, `relationTo: 'people'`, `index: true`, same user-scoped `filterOptions` as `person`, `admin.condition: (d) => d?.type === 'expense'`, description `Someone else paid this for you. You now owe them; no account is used.`
  - `account`: drop `required: true`; add `validate: (value, { data }) => (value || (data?.type === 'expense' && data?.paidBy) ? true : 'Choose an account, or who paid.')`; `admin.condition: (d) => !d?.paidBy`.
  - Hook `validatePaidBy: CollectionBeforeChangeHook` appended after `validateShares`. Merge: `merged = { ...originalDoc, ...data }` on update. If `merged.type !== 'expense'` and `originalDoc?.paidBy` and `data.paidBy === undefined` → set `data.paidBy = null` (type switched away). If merged `paidBy` set → `data.account = null; data.toAccount = null`. Throw `ValidationError({ errors: paidByErrors(merged) })` when non-empty.
  - `defaultColumns`: `['title', 'amount', 'type', 'date', 'account', 'paidBy', 'user']`.
- [ ] **Step 5: Migration** (hand-written, idempotent, style of `20260930_000000_add_transaction_shares.ts`):
  - `ALTER TABLE "transactions" ALTER COLUMN "account_id" DROP NOT NULL;`
  - `ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "paid_by_id" uuid;`
  - FK `transactions_paid_by_id_people_id_fk` → `people(id)` `ON DELETE set null` in a `duplicate_object` guard
  - `CREATE INDEX IF NOT EXISTS "transactions_paid_by_idx" ON "transactions" USING btree ("paid_by_id");`
  - `down`: drop index, FK, column. Do **not** re-add NOT NULL (rows may be null).
  - Register in `src/migrations/index.ts`.
- [ ] **Step 6:** `npx -y pnpm@10.32.1 generate:types`, then `npx tsc --noEmit`. Fix fallout only where `account` is now `string | Account | null` and the code is in this task's files; record other errors for the tasks that own them.
- [ ] **Step 7:** `npx -y pnpm@10.32.1 test:unit` → PASS. Commit `feat(paid-by): paidBy field, validation and migration`.

### Task 2: Balance math and open shares

**Files:**
- Modify: `src/utilities/calculatePersonBalance.ts`, `src/utilities/calculateMonthlyPeople.ts`
- Test: `tests/int/personBalance.int.spec.ts` (pure functions only)

**Interfaces:**
- Consumes: `idOrNull` from Task 1.
- Produces:
  - `type PaidForEntry = { transaction: string; title: string; amount: string | number; date?: string | null }`
  - `sumPersonBalance(txs, splitPaybackIds = new Set(), shares: ShareEntry[] = [], paidFor: PaidForEntry[] = [])` — each `paidFor` adds `+amount` to `balance` and `totalSummary.totalReceived`, and updates `lastTransactionAt`.
  - `classifyPaybacks(payload, incomes: IncomeRef[], paidFor: IncomeRef[] = [])` — a `paidFor` ref linked `repaid`/`returned` to an expense holding a share for that person goes into `sharePaybacks` (its id in the `income` field); otherwise it is ignored (never into `splitPaybackIds`).
  - `paidByOf(tx: { type?: string | null; paidBy?: unknown }): string | null` — payer id for an expense, else null. Used by monthly people.

- [ ] **Step 1: Failing tests** (append to `personBalance.int.spec.ts`):
  - `sumPersonBalance([tx('loan','expense','1000')], new Set(), [], [paid('lunch','200')]).balance` → `-800`; `totalSummary.totalReceived` → `200`.
  - nothing owed: `sumPersonBalance([], new Set(), [], [paid('lunch','200')]).balance` → `200` (flips; no clamp).
  - with settle-up: `[tx('back','expense','200')]` + `paid('lunch','200')` → `0`.
  - `computeOpenShares([share('dinner','300')], [payback('lunch','dinner','200')])` → remaining `100` (a friend-paid expense used as payback behaves like an income).
  - `paidByOf({ type: 'expense', paidBy: { id: 'p1' } })` → `'p1'`; `paidByOf({ type: 'income', paidBy: 'p1' })` → `null`.
- [ ] **Step 2:** `npx -y pnpm@10.32.1 exec vitest run --config ./vitest.config.mts tests/int/personBalance.int.spec.ts` → FAIL.
- [ ] **Step 3: Implement** the signatures above. `calculatePersonBalance` adds a third query `{ and: [{ paidBy: { equals: personId } }, { type: { equals: 'expense' } }] }`, builds `paidFor`, passes paidFor refs to `classifyPaybacks`, and de-duplicates `totalTransactions` across all three result sets.
- [ ] **Step 4: Monthly people:** for each all-time expense with `paidByOf(tx)` → `allTimeBalance[payer] += amount` and update `lastTxAt`. In the monthly loop, a friend-paid expense counts for the payer as `incomeSum += amount; incomeCount++; record(...)` (spec: counts as income from that person in people analytics).
- [ ] **Step 5:** Re-run the spec → PASS. `npx tsc --noEmit` clean for these files. Commit `feat(paid-by): friend-paid expenses in person balances and open shares`.

### Task 3: People references (delete guard, usage count, filters, export)

**Files:**
- Modify: `src/hooks/preventDeleteIfUsedInTransactions.ts` (or its call in `src/collections/People.ts:24`), `src/lib/web/entities.ts:86`, `src/lib/web/filters.ts:125`, `src/utilities/mcp/transactions.ts` (search people/text filters ~300-331), `src/utilities/export/csv.ts`
- Test: `tests/unit/webFilters.spec.ts`; `tests/int/exportCsv.int.spec.ts` only if it is pure (check imports; otherwise ask)

- [ ] **Step 1: Failing test** in `webFilters.spec.ts`: people filter where-clause equals `{ or: [{ person: { in: ['p1'] } }, { 'shares.person': { in: ['p1'] } }, { paidBy: { in: ['p1'] } }] }`.
- [ ] **Step 2:** Run `test:unit` → FAIL.
- [ ] **Step 3: Implement:**
  - People delete guard checks `person`, `shares.person` and `paidBy` (one `or` count).
  - `entities.ts` usage count same three.
  - `filters.ts` people clause as tested. Account clause unchanged.
  - MCP search: people filter and free-text name match include `paidBy`.
  - CSV: add `Paid by` column right after the account column; value = payer name or empty.
- [ ] **Step 4:** `test:unit` → PASS; `tsc --noEmit`. Commit `feat(paid-by): people filters, delete guard and CSV column`.

### Task 4: Web create/edit logic

**Files:**
- Modify: `src/lib/web/transactions.ts` (`TxNew` ~170, validation ~207-217, create data ~234, `TxEdit` ~98/139), `src/lib/web/edit.ts`, `src/lib/web/prefill.ts`, `src/app/(app)/app/actions.ts` (~45, 57, 92)
- Test: `tests/unit/webEdit.spec.ts`, `tests/unit/webPrefill.spec.ts`

**Interfaces:**
- Produces: `TxNew.account?: string | null`, `TxNew.paidBy?: string | null`; `TxEdit.account?: string | null`, `TxEdit.paidBy?: string | null`; `EditOriginal.paidBy: string | null`; prefill output gains `paidBy: string | null`. Form field name `paidBy`.

- [ ] **Step 1: Failing tests:**
  - `formToEdit({ account: '', paidBy: 'p1' }, orig({ account: 'a1', paidBy: null }))` → `{ account: null, paidBy: 'p1' }`.
  - `formToEdit({ account: 'a1', paidBy: '' }, orig({ account: null, paidBy: 'p1' }))` → `{ account: 'a1', paidBy: null }`.
  - `formToEdit({ title: 'x' }, orig({ account: 'a1', paidBy: null }))` → `{ title: 'x' }` (untouched stays untouched).
  - prefill from AI data `{ paidBy: { id: 'p1' }, account: null }` → `paidBy: 'p1'`, `account: null`.
- [ ] **Step 2:** `test:unit` → FAIL.
- [ ] **Step 3: Implement.** `formToEdit`: when `f.paidBy !== undefined`, compare `f.paidBy || null` with `o.paidBy`; when `f.account !== undefined`, compare `f.account || null` with `o.account` (null now allowed). Create validation in `transactions.ts`, in order: `paidBy` set → type must be `expense` (copy above), `has(l.people, paidBy)`, no person, no shares; else `has(l.accounts, account)` with `Choose an account, or who paid.`. Create data sends `account: paidBy ? null : account`, `paidBy`. `actions.ts` reads `paidBy` from the form for add and edit.
- [ ] **Step 4:** `test:unit` → PASS; `tsc --noEmit`. Commit `feat(web): create and edit friend-paid expenses`.

### Task 5: Web and admin UI

**Files (see spec "Web dashboard" and "Admin panel" tables):**
- Modify: `src/components/web/AddTransaction.tsx`, `EditTxForm.tsx`, `TxEditToggle.tsx`, `TxDetail.tsx`, `TxTable.tsx`, `TxList.tsx`, `SplitParts.tsx`, `src/app/(app)/app/(main)/people/[id]/page.tsx`, `src/components/admin/AccountPickerField.tsx`, `src/components/admin/AITransactionPanel.tsx`

- [ ] **Step 1: Add/Edit forms:** for type expense, a `Paid by` picker (`Picker kind="person"`, name `paidBy`, `allowNone`) above Account. When it has a value: hide Account, Person and SharesEditor; don't prefill the first account; show hint `Amount = your part`. Switching type away from expense clears it.
- [ ] **Step 2: Display:** `TxTable`, `TxList`, `TxDetail` show `Paid by <name>` where the account would be (TxDetail: a row labelled `Paid by` linking to `/app/people/<id>`). `TxDetail` passes `paidBy` into edit values.
- [ ] **Step 3: SplitParts:** when the source row has `paidBy`, hide the Person column and don't submit part persons.
- [ ] **Step 4: Person page:** next to each open share's "Got" action, a `They paid for something` link to Add with `?paidBy=<personId>&type=expense&linkTo=<shareTxId>`; Add reads `paidBy` from search params (check how `linkTo` is read today and mirror it). Labels: friend-paid rows count under "Received from them".
- [ ] **Step 5: Admin:** `AccountPickerField` gets a clear button and reads requiredness from `!paidBy` (via `useFormFields`) instead of `field.required`. `AITransactionPanel` applies `paidBy` and skips account when set. Run `npx -y pnpm@10.32.1 generate:importmap`.
- [ ] **Step 6:** `tsc --noEmit` and `npx -y pnpm@10.32.1 lint` clean. Commit `feat(web): paid-by picker and display in dashboard and admin`.

### Task 6: MCP tools

**Files:** `src/plugins/mcp-tools.ts` (txFields ~41-45, update ~94-109, split desc ~184), `src/utilities/mcp/transactions.ts` (`AddItem` ~17, required check ~87, `one()` ~80, `describe()` ~137), `src/utilities/mcp/context.ts:75`
- Test: `tests/int/mcpTools.int.spec.ts` is DB-backed → ask the user before running; add cases regardless.

- [ ] **Step 1: Add test cases** to `mcpTools.int.spec.ts`: add with `paid_by: '<person name>'` and no account → created, `account` null, `paidBy` set; add with neither → error text contains `account or paid_by is required`; `paid_by` with `type: 'income'` → error contains `Only expenses can be paid by a friend.`
- [ ] **Step 2: Implement:** `account` → `z.string().optional()`; new `paid_by: z.string().optional().describe('Friend who paid this expense for the user (name or id). Leave account empty when set.')` on add and update. Resolve with the existing person resolver. Required check: `!account && !paid_by` → `account or paid_by is required.` `describe()` outputs `paid_by` name. `person` description: `Who was paid, or who paid you. For a friend who paid for you, use paid_by.` Context text mentions paid_by in one line.
- [ ] **Step 3:** `tsc --noEmit`. Ask user before running the int spec. Commit `feat(mcp): paid_by on add and update transactions`.

### Task 7: AI parsing

**Files:** `src/utilities/ai/prompts.ts`, `gemini.ts:19-28`, `huggingface.ts:11-56`, `service.ts:497-570`, `tagged-entities.ts:66-76`
- Test: `tests/int/taggedEntities.int.spec.ts` (check it is pure; if so run it)

- [ ] **Step 1: Failing test** (tagged entities): with a tagged account and AI data `paidBy: 'p1'`, `applyTaggedEntities` result has `account` null and `paidBy` `'p1'`.
- [ ] **Step 2: Implement:**
  - Output schemas: add `paidBy` (string, nullable), keep it in `required` like `person`.
  - Prompt rule and one example: `"Rony paid for my lunch 200"` → `type: expense`, `paidBy: <Rony id>`, `account: ""`, `person: ""`. Rule text: a friend paying *for the user* is `paidBy`, never `person` or income. Remove "account MUST be the UUID" absoluteness: account empty when paidBy is set.
  - `resolveAITransactionData`: resolve `paidBy` scoped to the user (copy the shares pattern at ~541-550). When resolved: `account = toAccount = person = null`, `shares = []`, `type = 'expense'`.
  - `applyTaggedEntities`: don't set account when `paidBy` present.
- [ ] **Step 3:** run the spec if pure → PASS; `tsc --noEmit`. Commit `feat(ai): parse "X paid for me" as paidBy`.

### Task 8: Split into parts + backend wrap-up

**Files:** `src/utilities/sms/split.ts:218-301`
- Test: `tests/int/smsSplit.int.spec.ts` (DB-backed → ask)

- [ ] **Step 1:** `splitTransaction` copies `paidBy` to each part and sets `account: null` when the source has `paidBy`; part-level `person` is dropped for such sources.
- [ ] **Step 2:** Add a test case (source friend-paid → each part has same `paidBy`, null account).
- [ ] **Step 3: Full check:** `generate:types`, `tsc --noEmit`, `lint`, `test:unit`, pure int spec. Ask user to run (or approve running) DB-backed specs: `personBalance`, `webTransactions`, `webPeople`, `mcpTools`, `smsSplit`, `exportCsv`, `archive`.
- [ ] **Step 4:** `npx -y pnpm@10.32.1 exec payload generate:graphQLSchema` (writes the schema file; no DB writes). Confirm `Transaction.account` nullable and `paidBy` present in the output. Commit `feat(paid-by): split copies paidBy; GraphQL schema`.

---

## Mobile app (pika-app)

### Task 9: Null guards only (ships first, own OTA)

**Files:** `src/app/(protected)/(tabs)/transactions/index.tsx:387-398`, `src/app/(protected)/transactions/[id]/index.tsx:601-643`, `src/app/(protected)/people/[id]/index.tsx:146-157`, `src/components/transaction/TransactionPickerSheet.tsx:119`, `src/app/(protected)/transactions/[id]/edit.tsx:254`

- [ ] **Step 1:** Each `x.account.*` read becomes conditional; when null, render nothing in that slot (detail: hide the Account section). Edit screen: `account: tx.account ?? null`.
- [ ] **Step 2:** `npx tsc --noEmit` clean. Commit `fix: don't crash on a transaction with no account`. Tell the user this commit must go out as a mandatory OTA before the backend deploy.

### Task 10: Types and form

**Files:** `src/services/gql/transactions/transactions.gql:54-90`, generated `src/services/gql/types/*`, `src/components/transaction/TransactionForm.tsx`, `src/app/(protected)/(tabs)/add.tsx`, `src/app/(protected)/transactions/[id]/edit.tsx`, `src/components/home/WalletCheckCard.tsx`, `src/app/(protected)/sms/[id].tsx`

**Interfaces:**
- Consumes: backend GraphQL schema file from Task 8.
- Produces: `TxFormValues.paidBy: PersonFieldsFragment | null`; `TransactionFields.paidBy { ...TransactionPersonFields }`; route param `paidById`.

- [ ] **Step 1:** Add `paidBy { ...TransactionPersonFields }` to `TransactionFields`. Run codegen against the file: `npx graphql-codegen --config codegen.ts` with schema overridden to the Task 8 schema path (temporary config in scratchpad, or env var if codegen.ts is extended to accept `GRAPHQL_SCHEMA_FILE`; prefer the latter, defaulting to the URL).
- [ ] **Step 2:** `npx tsc --noEmit` — every `TxFormValues` literal now errors; add `paidBy: null` to each (add defaults, WalletCheckCard, sms screen, AIAssistantSheet mapping).
- [ ] **Step 3: Form:** for expenses, the account card gets a `Me / a friend` switch; `a friend` opens `PersonPickerSheet` for `paidBy` and hides account, person and split rows; hint `Amount = your part`. `canSave` accepts `paidBy` instead of `account`. `handleTypeChange` clears `paidBy` for non-expense. Prediction doesn't fill `person` when `paidBy` set. `baseFields`: `account: clearable(v.paidBy ? null : v.account?.id)`, `paidBy: clearable(v.paidBy?.id)`. SMS screen hides the switch (prop on the form, e.g. `allowPaidBy={false}`).
- [ ] **Step 4:** `add.tsx` reads `paidById` param and prefills `paidBy` + type expense (mirror `personId`). `edit.tsx` maps `tx.paidBy`.
- [ ] **Step 5:** `npx tsc --noEmit` clean. Commit `feat: paid-by in the transaction form`.

### Task 11: Display

**Files:** see spec "Mobile app" tables: list row, detail, person recent row, picker sheet, four home cards, `TransactionPreviewCard.tsx`.

- [ ] **Step 1:** Where Task 9 renders nothing for a null account, render the payer: `PersonAvatar` + `Paid by <name>`. Detail: a `Paid by` section (avatar, name, tap → `/people/<id>`). Person recent row: friend-paid row shows as "paid for you", amount in the "you owe" colour. Home cards' `accountName` falls back to `Paid by <name>`. Preview card: show payer; no "account missing" hint when `paidBy`.
- [ ] **Step 2:** `npx tsc --noEmit`. Commit `feat: show who paid on friend-paid transactions`.

### Task 12: Flows and filters

**Files:** `src/components/transaction/AIAssistantSheet.tsx`, `src/components/split/TransactionSplitButton.tsx`, `SplitPartsSheet.tsx`, `src/app/(protected)/people/[id]/index.tsx`, `src/app/(protected)/(tabs)/transactions/index.tsx:143-166`, `src/components/home/SplitsDebtsCard.tsx:223-231`

- [ ] **Step 1:** AI sheet: `AITransactionData.paidBy`, mapped in `aiDataToFormValues`; `canCreateDirect` accepts `paidBy` instead of account.
- [ ] **Step 2:** Split into parts: for a friend-paid source, hide per-part person and send `person: null`.
- [ ] **Step 3:** Person screen: recent-list filter adds `{ paidBy: { in: [id] } }`; `They paid` button next to Add Transaction → `/add?paidById=<id>&type=expense`; each open share gets `They paid for something` → `/add?paidById=<id>&type=expense&linkTo=<shareTxId>`. History person filter + name search and SplitsDebtsCard filter add `paidBy`.
- [ ] **Step 4:** `npx tsc --noEmit`; `npm test`. Commit `feat: paid-by in AI quick-add, splits, person screen and filters`.

### Task 13: Final verification

- [ ] Both repos: types clean, tests listed above pass (DB-backed ones only with user OK).
- [ ] Walk the spec's UI inventory tables row by row and tick each against the diff.
- [ ] Report rollout order to the user: (1) Task 9 as mandatory OTA, (2) backend deploy (migration runs on first request), (3) app feature OTA.
