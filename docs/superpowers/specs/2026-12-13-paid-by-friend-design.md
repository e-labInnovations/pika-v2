# Paid by a friend — design

Date: 2026-12-13. Scope: backend (pika-v2) and mobile app (pika-app).

## Intent

A friend sometimes pays for something of mine, such as lunch. Usually that friend
owes me money, so their payment should reduce what they owe. Today every
transaction needs an account, so there is no honest way to record this. The
workaround (a fake income plus an expense in the wallet) leaves two rows and
inflates income.

## Goals

- Record one expense: "Lunch ₹200, paid by Ashar". It has no account.
- Ashar's balance moves ₹200 toward "I owe them": their debt shrinks, or flips
  to me owing them when nothing was owed.
- The expense counts in category, tag, budget, calendar and monthly spending
  like any other expense.
- No account balance changes.
- Works in the web dashboard, the admin panel, the mobile app, MCP, AI quick-add
  and CSV export.

## Non-goals (v1)

- Splitting a friend-paid bill three ways inside one transaction. The user
  records only their own part as the amount. The form hint says so.
- A "you owe for…" list that mirrors `openShares`. The balance and the person's
  transaction list show it.
- Leaving settle-up payments out of spending stats. This is already how loans
  and repayments work; it stays consistent.
- `paidBy` on SMS captures, statement imports or transfers.

## Anti-goals

- An old app build crashes on a transaction with no account. Rollout order
  prevents this (see Rollout).
- Account balances or bank-balance checks drift.
- Who-owes-whom differs between the person page and the monthly people
  analytics.

## Approaches considered

- **A. `paidBy` field on expense, no account (picked).** One row, honest stats,
  no fake account. Costs: `account` becomes nullable everywhere.
- B. Shortcut that creates income + expense in a dummy account, joined by a
  `repaid` link. Little schema work, but keeps two rows, inflated income and a
  fake account.
- C. A "Settled by friends" account left out of net worth. No code, but still
  two rows per event.

The user chose A.

## Data model

`transactions`:
- New `paidBy`: relationship to `people`, optional, indexed, with the same
  user-scoped `filterOptions` as `person`. Admin `condition`: type is expense.
- `account`: `required` removed. A field `validate` keeps it required unless
  `type === 'expense'` and `paidBy` is set.
- New `validatePaidBy` beforeChange hook (after `validateShares`). When `paidBy`
  is set:
  - type must be `expense`, otherwise error;
  - `account` and `toAccount` are forced to null;
  - `shares` must be empty, otherwise error;
  - `person` must be empty, otherwise error. **Call:** a third party on a
    friend-paid expense is rare and makes the sign rules confusing.
  When type changes away from expense, `paidBy` is cleared.
  The hook merges `data` with `originalDoc` so partial updates are checked
  against the stored row.
- Migration (hand-written, idempotent, registered in `src/migrations/index.ts`):
  `ALTER COLUMN account_id DROP NOT NULL`, `ADD COLUMN IF NOT EXISTS paid_by_id
  uuid`, FK to `people` `ON DELETE set null` in a `duplicate_object` guard, and
  index `transactions_paid_by_idx`.
- `People`: `preventDeleteIfUsedInTransactions` and
  `lib/web/entities.ts` usage count also check `paidBy` (and `shares.person`,
  which the hook misses today).

## Balance rules

Sign is unchanged: > 0 means I owe them, < 0 means they owe me.

New rule: an expense with `paidBy = X` adds **+amount** to X.

- `sumPersonBalance` takes a new `paidFor: { transaction, title, amount, date }[]`
  list, like `shares`. It adds to `balance`, and counts in
  `totalSummary.totalReceived` (they gave me something).
- `calculatePersonBalance` adds a third query (`paidBy = X`, type expense) and
  de-duplicates `totalTransactions` across all three.
- `calculateMonthlyPeople` uses the same rule. Both call one shared helper, so
  they can't drift.
- A settle-up (I pay Ashar back) stays an ordinary expense tagged
  `person = Ashar` (−amount). No link logic changes.
- Monthly people analytics (**call**): a friend-paid row counts as income from
  that person (`incomeAmount`, `incomeCount`, `totalAmount`, `meta.totalIncome`),
  matching `totalReceived` on the person page. The dashboard and category stats
  still count it as an expense; people analytics describe money flows with a
  person, not my spending.
- **Open shares (user picked B, optional link).** A friend-paid expense may be
  linked `repaid` to a shared expense where that friend has an open share. It
  then pays that share, exactly like a linked payback income:
  `classifyPaybacks` accepts expenses whose `paidBy` is the person, not only
  incomes tagged with them. Unlinked, it only moves the balance. A friend-paid
  expense linked to something without a share for that person changes nothing
  extra (it is not treated as an old-style split payback).
  UI: next to "Got ₹X" on each open share (app person screen and web person
  page), a "They paid for something" action opens Add with `paidBy` and
  `linkTo` prefilled.
- The shared helper adds only the `paidBy` rule. The existing `isActive`
  difference (person page counts archived rows, monthly analytics doesn't)
  is pre-existing and out of scope; the anti-goal applies to the new rule.

## Paths that create or edit transactions

| Path | Change |
|---|---|
| Web add (`lib/web/transactions.ts`, `actions.ts`, `AddTransaction.tsx`) | "Paid by" picker for expenses; when set, account picker hidden. Validation: an account **or** `paidBy` is required. |
| Web edit (`lib/web/edit.ts`, `EditTxForm.tsx`) | Allow clearing account when switching to `paidBy`, and setting an account when clearing `paidBy`. |
| Admin (`AccountPickerField`) | Clear button; hidden when `paidBy` is set; required star from the condition, not `field.required`. |
| MCP (`mcp-tools.ts`, `mcp/transactions.ts`) | `account` optional, new `paid_by` (person name/id via the existing resolver). Error: "account or paid_by is required". `describe()` and search include it. |
| AI (`prompts.ts`, `gemini.ts`, `huggingface.ts`, `service.ts`, `tagged-entities.ts`) | New `paidBy` output field and rule ("Rony paid for my lunch" → paidBy Rony, account empty, type expense). Resolve `paidBy` scoped to the user (like shares). If `paidBy` is resolved, drop account/toAccount/person/shares and force expense. |
| Split into parts (`sms/split.ts` `splitTransaction`) | Copy `paidBy` to each part with no account. |
| SMS confirm, statement import | Unchanged; `paidBy` not accepted. |
| CSV export | New "Paid by" column. |
| Filters (web `filters.ts`, MCP search, app `buildWhere`) | Person filter/search matches `person`, `shares.person` **or** `paidBy`. Account filters stay as they are (friend-paid rows correctly drop out). |

## UI inventory (every screen that shows or edits a transaction)

Rule: wherever the account (icon + name) is shown, a friend-paid row shows the
payer's avatar + "Paid by Ashar". In the app the paidBy row is drawn with the
person avatar, not the account icon.

### Mobile app (pika-app) — would crash today on a null account

| Screen / component | File | Change |
|---|---|---|
| History list row | `(tabs)/transactions/index.tsx:387-398` | Guard; show payer. Person chip (`:469`) unchanged (person is empty on paidBy rows). |
| Transaction detail — From / Account section | `transactions/[id]/index.tsx:601-609, 631-643` | Guard; new "Paid by" section (avatar, name, tap → person page) instead of Account. |
| Person screen — recent row | `people/[id]/index.tsx:146-157` | Guard; show "Paid for you" + amount in the "you owe" colour. Split logic at `:107-112` gets a paidBy case. |
| Transaction picker sheet (linking) | `TransactionPickerSheet.tsx:119` | Guard; show payer name. |

### Mobile app — null-safe, but must show payer

| Screen / component | File | Change |
|---|---|---|
| Home: Top categories drill-down | `home/TopCategoriesCard.tsx:138` | `accountName` falls back to "Paid by X". |
| Home: Spending tags drill-down | `home/SpendingTagsCard.tsx:144` | Same. |
| Home: Splits & debts card | `home/SplitsDebtsCard.tsx:166, 223-231` | Same; person filter adds `paidBy`. |
| Home: Monthly calendar day list | `home/MonthlyCalendarCard.tsx:149` | Same. |
| AI / share-intent preview card | `TransactionPreviewCard.tsx:178-238` | Show "Paid by X"; no "account missing" hint when `paidBy` is set. |
| Linked transactions card | `transaction-links.gql:14` selects account | Not rendered; just make the type nullable. |

All four home cards and the list read the `TransactionFields` fragment, so
adding `paidBy` there covers their data.

### Mobile app — forms and flows

| Screen / component | File | Change |
|---|---|---|
| Add | `(tabs)/add.tsx` | Defaults `paidBy: null`; new `paidById` route param. |
| Edit | `transactions/[id]/edit.tsx:254` | Map `tx.paidBy`; null account must not block save. |
| Form | `TransactionForm.tsx` | "Me / a friend" switch in the account card for expenses; hides account, person and split rows; "Amount = your part" hint; `canSave`; type change clears; `clearable()` for account and paidBy; prediction must not fill `person` when paidBy is set. |
| Split with sheet | `SplitSheet.tsx` | Unreachable when paidBy is set. |
| Split into parts | `split/TransactionSplitButton.tsx:45`, `SplitPartsSheet.tsx:42-59,193,304` | For a paidBy row: hide the per-part person picker and do not send `person`; backend copies `paidBy`. |
| AI assistant sheet | `AIAssistantSheet.tsx:55-117, 383-394` | Map `paidBy`; direct create allowed with `paidBy`. |
| SMS confirm | `sms/[id].tsx:52-68` | Literal gets `paidBy: null`; switch hidden. |
| Wallet check | `home/WalletCheckCard.tsx:68-80` | Literal gets `paidBy: null`. |
| Recurring card | `home/RecurringCard.tsx:80-88` | No change (prefills an account; reminders don't carry paidBy). |
| Person screen | `people/[id]/index.tsx:245-250, 403-445` | Recent list filter adds `paidBy`; "They paid" button; Settle Up unchanged. |
| History filters & search | `(tabs)/transactions/index.tsx:143-166`, `history/FilterSheet.tsx` | Person filter and name search add `paidBy`. Account filter unchanged. |

### Web dashboard (pika-v2 `src/app/(app)`, `src/components/web`)

| Screen / component | File | Change |
|---|---|---|
| Transactions table | `TxTable.tsx:33-35, 65` | Account cell → "Paid by X". |
| Compact list (dashboard, person page) | `TxList.tsx:20-28` | Same. |
| Transaction detail | `TxDetail.tsx:33-35, 60-63, 80` | "Paid by" row instead of Account; pass `paidBy` into the edit values. |
| Add form | `AddTransaction.tsx:50-170` | "Paid by" picker for expenses; hides account/person/shares; stops pre-filling the first account when set. |
| Edit form | `EditTxForm.tsx:19-94`, `TxEditToggle.tsx:33` | Same switch; account and paidBy clearable. |
| Split into parts | `SplitParts.tsx:119` | Hide the Person column for a paidBy source row. |
| Person page | `people/[id]/page.tsx:22-46` | Transaction list via the people filter (adds `paidBy`); labels count paid-for in "Received from them". |
| People list / reports | `people/page.tsx`, `reports` | Numbers come from the backend; no UI change. |
| Filter bar | `FilterBar.tsx`, `lib/web/filters.ts:125` | People filter adds `paidBy`. |
| SMS inbox, statement import | `SmsCard.tsx`, `StatementImport.tsx` | No change. |

### Admin panel

| Item | File | Change |
|---|---|---|
| List view column | `Transactions.ts:149` `defaultColumns` | Add `paidBy` next to `account`. |
| Account field | `AccountPickerField.tsx:26-139` | Clear button; hidden when `paidBy` is set. |
| AI panel | `AITransactionPanel.tsx:15,141,357` | Apply `paidBy`, skip account. |
| Monthly people widget | `MonthlyPeopleWidget.tsx` | Numbers from backend; no change. |
| Import map | — | Regenerate after the admin field change. |

## Mobile app (pika-app)

1. **Null guards (ship first, own OTA).** Make every `t.account.*` read
   null-safe: History list row, transaction detail, person recent row,
   `TransactionPickerSheet`. The edit screen must not block saving when account
   is null. No `paidBy` in this release.
2. **Feature release.**
   - `TransactionFields` fragment selects `paidBy { ...TransactionPersonFields }`;
     re-run `npm run codegen` against the deployed backend.
   - Form: `paidBy` in `TxFormValues`, defaults and every literal
     (`add.tsx`, `WalletCheckCard`, `sms/[id].tsx`). For expenses, the account
     card has a "Me / a friend" switch; choosing a friend opens
     `PersonPickerSheet` and hides the account, person and split rows. Hint:
     "Amount = your part". `canSave` accepts `paidBy` in place of an account.
     Type change away from expense clears `paidBy`.
   - `baseFields` sends `account` and `paidBy` through `clearable()` so edits
     can switch between the two.
   - Hidden on the SMS confirm screen. "Split into parts" button kept (backend
     copies `paidBy`).
   - AI sheet: `AITransactionData.paidBy`, mapped in `aiDataToFormValues`;
     `canCreateDirect` accepts `paidBy`.
   - Person screen: recent list and History `personId` filter include `paidBy`.
     A "They paid" button next to "Add Transaction" opens Add with `paidBy`
     prefilled (new `paidById` route param). `SplitsDebtsCard` person filter too.

## Rollout

1. App null guards → mandatory OTA (JS-only; runtime fingerprint unchanged).
   Wait until installs have it.
2. Backend: migration + schema + all backend paths → deploy.
3. App feature release → OTA (mandatory not needed).

Before step 2, no row has a null account, so the order holds even if step 1
is slow; step 2 is the first point a null account can exist.

## Tests

- Unit/int first: `sumPersonBalance` with `paidFor` (owed → reduced, nothing
  owed → flips, mixed with shares and settle-up), monthly people uses the same
  numbers, `validatePaidBy` cases (non-expense, with shares, with person,
  partial update on stored row, type switch clears it), web create/edit
  validation, MCP add with `paid_by`, AI resolve drops account, split copies
  `paidBy`, CSV column, filters, person delete blocked.
- App: no component tests exist; check with `npx tsc --noEmit` after codegen
  and by running the app.
- `generate:types`, `tsc --noEmit`, import map regenerate (admin field change).

## Left to the builder

Exact UI wording and layout within the existing design tokens, helper names,
migration file timestamp, and test file placement.
