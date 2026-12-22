/**
 * Bank/wallet SMS → structured transaction facts. Pure functions, no database.
 *
 * One parser per message format, grouped by provider. The phone only forwards SMS
 * from senders matching SMS_SENDERS (see `providerForSender`), so promotional and
 * OTP messages from other senders never reach the server. Formats were taken from a
 * real Android SMS export (2022–2026); dates in the messages are IST.
 */

export type SmsProvider = 'federal' | 'pluxee' | 'gpay' | 'phonepe'

export type SmsKind =
  | 'upi_debit'
  | 'imps_debit'
  | 'imps_credit'
  | 'account_debit'
  | 'card_spend'
  | 'atm_withdrawal'
  | 'cash_deposit'
  | 'mandate'
  | 'meal_spend'
  | 'meal_credit'
  | 'reward_spend'
  | 'gift_card'
  | 'reversal'
  /** Money received, from a Google Pay / PhonePe notification (incoming UPI has no bank SMS). */
  | 'upi_credit'

export type ParsedSms = {
  provider: SmsProvider
  kind: SmsKind
  type: 'income' | 'expense' | 'transfer'
  /** Two-decimal string, matching how transactions store amounts. */
  amount: string
  /** ISO timestamp from the message; null when the message has no time. */
  occurredAt: string | null
  /** Payee or payer as written in the SMS (a name or a UPI ID). */
  merchant: string | null
  /** Bank reference (UPI/IMPS ref, card ref), when the message has one. */
  ref: string | null
  /** Tokens matched against an account's SMS identifiers: last 4 digits and keywords. */
  accountHints: string[]
  balance: string | null
  /** For refunds: when the original transaction happened (ISO). */
  reversalOf?: string | null
}

/**
 * Sender ID substrings the phone forwards, and the provider each maps to. `exact`:
 * not an SMS sender but the name the phone gives a UPI app's notification, so an SMS
 * from a sender that merely contains it ("VM-GPAYIN") is not read as one.
 */
export const SMS_SENDERS: { pattern: string; provider: SmsProvider; exact?: boolean }[] = [
  { pattern: 'FEDBNK', provider: 'federal' },
  { pattern: 'PLUXEE', provider: 'pluxee' },
  { pattern: 'GPAY', provider: 'gpay', exact: true },
  { pattern: 'PHONEPE', provider: 'phonepe', exact: true },
]

/** Providers fed by app notifications rather than SMS. */
export const UPI_APP_PROVIDERS: SmsProvider[] = ['gpay', 'phonepe']

export function providerForSender(sender: string): SmsProvider | null {
  const s = sender.toUpperCase().trim()
  return SMS_SENDERS.find((x) => (x.exact ? s === x.pattern : s.includes(x.pattern)))?.provider ?? null
}

/** True for a Google Pay / PhonePe notification: anything it says that isn't money received is dropped, not kept as unparsed. */
/**
 * The sender substrings served to the phone (GET /api/sms/senders). The phone matches
 * them as substrings, so exact app senders are left out: "GPAY" would also forward
 * "VM-GPAYIN" promos. The phone allows its own GPAY / PHONEPE pseudo-senders itself.
 */
export const smsSenderPatterns = (): string[] => SMS_SENDERS.filter((s) => !s.exact).map((s) => s.pattern)

export const isUpiAppSender = (sender: string) => UPI_APP_PROVIDERS.includes(providerForSender(sender) as SmsProvider)

// ─── helpers ──────────────────────────────────────────────────────────────────

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const IST_OFFSET_MS = 330 * 60_000

const money = (s: string) => (Math.round(parseFloat(s.replace(/,/g, '')) * 100) / 100).toFixed(2)
const month = (s: string) => {
  const i = MONTHS.indexOf(s.slice(0, 3).toUpperCase())
  if (i < 0) throw new Error(`bad month ${s}`)
  return i + 1
}
const year = (s: string) => (s.length === 2 ? 2000 + Number(s) : Number(s))
const last4 = (s: string) => s.replace(/\D/g, '').slice(-4)

/** IST wall-clock time → ISO (UTC). */
function ist(y: number, mo: number, d: number, h = 12, mi = 0, s = 0): string {
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s) - IST_OFFSET_MS).toISOString()
}

const cleanMerchant = (s: string) => s.replace(/\s+/g, ' ').replace(/[\s.]+$/, '').trim() || null

type Rule = {
  re: RegExp
  build: (m: RegExpMatchArray) => Omit<ParsedSms, 'provider'>
}

// ─── Federal Bank ─────────────────────────────────────────────────────────────

const AMT = String.raw`([\d,]+(?:\.\d+)?)`

const FEDERAL: Rule[] = [
  {
    // Rs 75.00 sent via UPI on 17-06-2026 at 18:46:50 to Kaicho.Ref:124892039761.Not you? …
    re: new RegExp(String.raw`^Rs\.? ?${AMT} sent via UPI on (\d{2})-(\d{2})-(\d{4}) at (\d{2}):(\d{2}):(\d{2}) to (.+?)\.Ref:? ?(\d+)`, 'i'),
    build: (m) => ({
      kind: 'upi_debit', type: 'expense', amount: money(m[1]),
      occurredAt: ist(+m[4], +m[3], +m[2], +m[5], +m[6], +m[7]),
      merchant: cleanMerchant(m[8]), ref: m[9], accountHints: [], balance: null,
    }),
  },
  {
    // Rs 1000.00 debited via UPI on 18-08-2025 11:16:59 to VPA x@oksbi.Ref No 559682766132.Small txns?…
    // Rs 26.00 debited from your A/c via UPI on 01-05-2024 18:19:19 to VPA x@oksbi.Ref No 412259440794.…
    re: new RegExp(String.raw`^Rs\.? ?${AMT} debited (?:from your A\/c )?via UPI on (\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) to VPA (\S+?)\.Ref No:? ?(\d+)`, 'i'),
    build: (m) => ({
      kind: 'upi_debit', type: 'expense', amount: money(m[1]),
      occurredAt: ist(+m[4], +m[3], +m[2], +m[5], +m[6], +m[7]),
      merchant: cleanMerchant(m[8]), ref: m[9], accountHints: [], balance: null,
    }),
  },
  {
    // Rs 239.00 debited from your A/c using UPI on 01-02-2023 21:44:46 and VPA x@icici credited (UPI Ref No 303273547465)
    // Rs 36.00 debited from your A/c using UPI on 07-03-2024 20:46:04 to VPA x@ybl - (UPI Ref No 406764843542)
    re: new RegExp(String.raw`^Rs\.? ?${AMT} debited from your A\/c using UPI on (\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) (?:and|to) VPA (\S+)(?: credited)?(?: -)? \(UPI Ref No:? ?(\d+)\)`, 'i'),
    build: (m) => ({
      kind: 'upi_debit', type: 'expense', amount: money(m[1]),
      occurredAt: ist(+m[4], +m[3], +m[2], +m[5], +m[6], +m[7]),
      merchant: cleanMerchant(m[8]), ref: m[9], accountHints: [], balance: null,
    }),
  },
  {
    // Debited Rs 45.00 from a/c X7497 on 28Sep26 08:56 via UPI to HOTEL AKSHAY. Ref 627193615547.Bal Rs 258127.54.…
    // Debited Rs 320000.00 from a/c X7497 on 29Jul26 12:19 via IMPS to XX588.Ref 621012478539. Bal Rs 114006.04.…
    re: new RegExp(String.raw`^Debited Rs\.? ?${AMT} from a\/c (X+\d+) on (\d{1,2})([A-Za-z]{3})(\d{2,4}) (\d{2}):(\d{2}) via (UPI|IMPS|NEFT|RTGS) to (.+?)\. ?Ref:? ?(\d+)\.? ?Bal:? ?Rs\.? ?${AMT}`, 'i'),
    build: (m) => ({
      kind: m[8].toUpperCase() === 'UPI' ? 'upi_debit' : 'imps_debit', type: 'expense', amount: money(m[1]),
      occurredAt: ist(year(m[5]), month(m[4]), +m[3], +m[6], +m[7]),
      merchant: cleanMerchant(m[9]), ref: m[10], accountHints: [last4(m[2])], balance: money(m[11]),
    }),
  },
  {
    // Rs 8000 credited to your A/c XX7497 via IMPS on 17JUL2026 18:49:46 IMPS Ref no 619827062008 Bal:Rs 440138.80
    re: new RegExp(String.raw`^Rs\.? ?${AMT} credited to your A\/c (X+\d+) via (IMPS|NEFT|UPI|RTGS) on (\d{1,2})([A-Za-z]{3})(\d{4}) (\d{2}):(\d{2}):(\d{2}) (?:\w+ )?Ref no:? ?(\w+) Bal:? ?Rs\.? ?${AMT}`, 'i'),
    build: (m) => ({
      kind: 'imps_credit', type: 'income', amount: money(m[1]),
      occurredAt: ist(year(m[6]), month(m[5]), +m[4], +m[7], +m[8], +m[9]),
      merchant: null, ref: m[10], accountHints: [last4(m[2])], balance: money(m[11]),
    }),
  },
  {
    // Your a/c no. XXXXXXXXXX7497 is debited for Rs.58518.44 on 30-09-2025 and a/c XXXXXXXX185 credited (IMPS Ref no. 527310321419)
    // A/c. XXXXXXXXXX7497 debited for Rs.58472.00 on 31-10-2025 and XXXXXXXX581 credited (IMPS Ref no. 530409984492).
    re: new RegExp(String.raw`a\/c(?:\.| no\.) (X+\d+) (?:is )?debited for Rs\.? ?${AMT} on (\d{2})-(\d{2})-(\d{4}) and (?:a\/c )?(X+\d+) credited \((?:IMPS|NEFT|RTGS) Ref no\.? ?(\d+)\)`, 'i'),
    build: (m) => ({
      kind: 'imps_debit', type: 'expense', amount: money(m[2]),
      occurredAt: null,
      merchant: `A/c XX${m[6].replace(/\D/g, '')}`, ref: m[7], accountHints: [last4(m[1])], balance: null,
    }),
  },
  {
    // Rs 503 spent@ WWW AMAZON on 29MAY26 09:46 Bal Rs 299939.57 Ref 783126. Not you? Call …/ SMS NO 7497 to 9895088888
    // Rs170 spent@E Treasury on 04DEC21 12:20.BAL:Rs129.29.Dispute/Not you?… /SMS 7497 to 9895088888
    re: new RegExp(String.raw`^Rs\.? ?${AMT} (spent|withdrawn)@ ?(.+?) on (\d{2})([A-Za-z]{3})(\d{2}) (\d{2}):(\d{2})\.? ?Bal:? ?Rs\.? ?${AMT}\.?(?: Ref (\d+))?.*?SMS (?:NO )?(\d{4}) to`, 'i'),
    build: (m) => {
      const atm = m[2].toLowerCase() === 'withdrawn'
      return {
        kind: atm ? 'atm_withdrawal' : 'card_spend', type: atm ? 'transfer' : 'expense', amount: money(m[1]),
        occurredAt: ist(year(m[6]), month(m[5]), +m[4], +m[7], +m[8]),
        merchant: cleanMerchant(m[3]), ref: m[10] ?? null, accountHints: [m[11]], balance: money(m[9]),
      }
    },
  },
  {
    // Thanks for choosing FedMobile.Rs.50000 is debited from your A/c XX7497 on 30SEP2025 10:31:50. Bal:Rs.87167.25
    // Thank you for using FEDNET.Rs.585 debited from your A/c XX7497 on 08JAN2025 14:24:44. BAL-Rs.121476.58
    re: new RegExp(String.raw`Rs\.? ?${AMT} (?:is )?debited from your A\/c (X+\d+) on (\d{1,2})([A-Za-z]{3})(\d{4}) (\d{2}):(\d{2}):(\d{2})\. ?Bal[:-]? ?Rs\.? ?${AMT}`, 'i'),
    build: (m) => ({
      kind: 'account_debit', type: 'expense', amount: money(m[1]),
      occurredAt: ist(year(m[5]), month(m[4]), +m[3], +m[6], +m[7], +m[8]),
      merchant: null, ref: null, accountHints: [last4(m[2])], balance: money(m[9]),
    }),
  },
  {
    // …mandate with ref no- …@okaxis registered against LinkedIn for Rs 2.00 successfully executed on 23-07-2026 19:21:18. TXN Ref No -110280395752-
    re: new RegExp(String.raw`registered against (.+?) for Rs\.? ?${AMT} successfully executed on (\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})\. ?TXN Ref No ?-?(\d+)`, 'i'),
    build: (m) => ({
      kind: 'mandate', type: 'expense', amount: money(m[2]),
      occurredAt: ist(+m[5], +m[4], +m[3], +m[6], +m[7], +m[8]),
      merchant: cleanMerchant(m[1]), ref: m[9], accountHints: [], balance: null,
    }),
  },
  // Older (2021) formats, kept in case they come back.
  {
    // Rs.1622.08 spent on card XX5348 at GODADDY INDIA D on 04NOV2021 15:50:59. BAL-Rs.6853.69. … SMS NO 7497 to …
    re: new RegExp(String.raw`^Rs\.? ?${AMT} spent on card X+\d+ at (.+?) on (\d{1,2})([A-Za-z]{3})(\d{4}) (\d{2}):(\d{2}):(\d{2})\. ?BAL[:-]? ?Rs\.? ?${AMT}.*?SMS (?:NO )?(\d{4}) to`, 'i'),
    build: (m) => ({
      kind: 'card_spend', type: 'expense', amount: money(m[1]),
      occurredAt: ist(year(m[5]), month(m[4]), +m[3], +m[6], +m[7], +m[8]),
      merchant: cleanMerchant(m[2]), ref: null, accountHints: [m[10]], balance: money(m[9]),
    }),
  },
  {
    // Rs.500 debited from A/c XX7497 via KOZHICHENA ATM on 16OCT2021 16:03:52.BAL-Rs.1717.32.
    re: new RegExp(String.raw`^Rs\.? ?${AMT} debited from A\/c (X+\d+) via (.+?) ATM on (\d{1,2})([A-Za-z]{3})(\d{4}) (\d{2}):(\d{2}):(\d{2})\. ?BAL[:-]? ?Rs\.? ?${AMT}`, 'i'),
    build: (m) => ({
      kind: 'atm_withdrawal', type: 'transfer', amount: money(m[1]),
      occurredAt: ist(year(m[6]), month(m[5]), +m[4], +m[7], +m[8], +m[9]),
      merchant: cleanMerchant(m[3]), ref: null, accountHints: [last4(m[2])], balance: money(m[10]),
    }),
  },
  {
    // Hi,Rs.8000credited in your A/c XX7497 on 07OCT2021 10:49:19 using cash deposit machine at FBL-CHELARI. Current Bal: Rs.13163.32
    re: new RegExp(String.raw`Rs\.? ?${AMT} ?credited in your A\/c (X+\d+) on (\d{1,2})([A-Za-z]{3})(\d{4}) (\d{2}):(\d{2}):(\d{2}) using cash deposit machine at (.+?)\. ?Current Bal:? ?Rs\.? ?${AMT}`, 'i'),
    build: (m) => ({
      kind: 'cash_deposit', type: 'transfer', amount: money(m[1]),
      occurredAt: ist(year(m[5]), month(m[4]), +m[3], +m[6], +m[7], +m[8]),
      merchant: cleanMerchant(m[9]), ref: null, accountHints: [last4(m[2])], balance: money(m[10]),
    }),
  },
]

// ─── Pluxee ───────────────────────────────────────────────────────────────────

const PLUXEE: Rule[] = [
  {
    // Rs. 164.69 spent from Pluxee Meal wallet, card no.xx7618 on 27-09-2026 19:05:54 at ETERNAL LIM . Avl bal Rs.20602.63.
    // Rs. 10299.00 spent from Pluxee Reward wallet, card no.xx6916 on 25-01-2025 21:04:6 at FLIPKARTINT . Avl bal Rs.5101.00.
    re: new RegExp(String.raw`^Rs\.? ?${AMT} spent from Pluxee (Meal|Reward) wallet, card no\.? ?(?:xx(\d{4}))?,? on (\d{1,2})-(\d{1,2})-(\d{4}) (\d{1,2}):(\d{1,2}):(\d{1,2}) at (.+?) ?\. ?Avl bal Rs\.? ?${AMT}`, 'i'),
    build: (m) => {
      const meal = m[2].toLowerCase() === 'meal'
      return {
        kind: meal ? 'meal_spend' : 'reward_spend', type: 'expense', amount: money(m[1]),
        occurredAt: ist(+m[6], +m[5], +m[4], +m[7], +m[8], +m[9]),
        merchant: cleanMerchant(m[10]), ref: null,
        accountHints: [m[3], meal ? 'pluxee-meal' : 'pluxee-reward'].filter(Boolean), balance: money(m[11]),
      }
    },
  },
  {
    // Rs. 115.00 was spent from Meal Wallet linked to your Pluxee Card xx7618 on 24-02-2024 19:32:18 at SWIGGY. Txn no. 447043147692. Avl bal is Rs. 1365.00.
    re: new RegExp(String.raw`^Rs\.? ?${AMT} was spent from Meal Wallet linked to your Pluxee Card xx(\d{4}) on (\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) at (.+?)\. Txn no\.? ?(\d+)\. Avl bal is Rs\.? ?${AMT}`, 'i'),
    build: (m) => ({
      kind: 'meal_spend', type: 'expense', amount: money(m[1]),
      occurredAt: ist(+m[5], +m[4], +m[3], +m[6], +m[7], +m[8]),
      merchant: cleanMerchant(m[9]), ref: m[10], accountHints: [m[2], 'pluxee-meal'], balance: money(m[11]),
    }),
  },
  {
    // Your Pluxee Card has been successfully credited with Rs.10800 towards Meal Wallet on Fri Sep 11 2026 11:42:21. Your current Meal Wallet balance is Rs.22888.65.
    re: new RegExp(String.raw`credited with Rs\.? ?${AMT} towards Meal Wallet on \w{3} ([A-Za-z]{3}) (\d{1,2}) (\d{4}) (\d{2}):(\d{2}):(\d{2})\. ?Your current Meal Wallet balance is Rs\.? ?${AMT}`, 'i'),
    build: (m) => ({
      kind: 'meal_credit', type: 'income', amount: money(m[1]),
      occurredAt: ist(+m[4], month(m[2]), +m[3], +m[5], +m[6], +m[7]),
      merchant: null, ref: null, accountHints: ['pluxee-meal'], balance: money(m[8]),
    }),
  },
  {
    // Your Pluxee Card xx7618 has been credited with INR 92.75 on Fri May 01 2026 12:47:11as a reversal against a previous transaction on May 01,2026 09:42:42.
    re: new RegExp(String.raw`Pluxee Card xx(\d{4}) has been credited with INR ${AMT} on \w{3} ([A-Za-z]{3}) (\d{1,2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) ?as a reversal against a previous transaction on ([A-Za-z]{3}) (\d{1,2}), ?(\d{4}) (\d{2}):(\d{2}):(\d{2})`, 'i'),
    build: (m) => ({
      kind: 'reversal', type: 'income', amount: money(m[2]),
      occurredAt: ist(+m[5], month(m[3]), +m[4], +m[6], +m[7], +m[8]),
      merchant: null, ref: null, accountHints: [m[1]], balance: null,
      reversalOf: ist(+m[11], month(m[9]), +m[10], +m[12], +m[13], +m[14]),
    }),
  },
  {
    // You have received a Pluxee Card worth Rs. 7000 from THOUGHTSPOT INDIA PRIVATE LIMITED.
    re: new RegExp(String.raw`received a Pluxee Card worth Rs\.? ?${AMT} from (.+?)\.?$`, 'i'),
    build: (m) => ({
      kind: 'gift_card', type: 'income', amount: money(m[1]),
      occurredAt: null, merchant: cleanMerchant(m[2]), ref: null, accountHints: ['pluxee-reward'], balance: null,
    }),
  },
]

// ─── Google Pay / PhonePe notifications ──────────────────────────────────────
//
// The phone forwards these apps' notifications with sender GPAY / PHONEPE and body
// "<title>\n<text>". Their wording isn't documented and changes, so the rules are
// loose; only money received is read, everything else (payments sent, cashback,
// requests, reminders) returns null and is dropped. The account is the one whose SMS
// identifiers include "gpay" / "phonepe" (the bank the app pays into).

const RUPEES = String.raw`(?:₹|Rs\.?|INR)\s?${AMT}`
/** Where a payer's name ends: "from RONY K on Google Pay", "Rony K.", "from rony.k@okaxis". */
const NAME_END = String.raw`(?=\s+(?:on|via|in|into|to|through|using|for)\b|\s*[!,|•·]|\.(?:\s|$)|\s+-\s|$)`
/** "from Mr. Arun T." → "Arun T": a title before the name would end it at its dot. */
const FROM = String.raw`from\s+(?:(?:mr|mrs|ms|dr)\.?\s+)?(.+?)${NAME_END}`
const CREDIT_RULES: { re: RegExp; amount: number; name: number }[] = [
  // ₹500 received from Rony · ₹1,250.00 credited from RONY K
  { re: new RegExp(String.raw`${RUPEES}\s+(?:has been\s+|was\s+)?(?:received|credited)\s+${FROM}`, 'i'), amount: 1, name: 2 },
  // Received ₹1,250.00 from RONY K · You have received ₹50 from x@okaxis
  { re: new RegExp(String.raw`received\s+(?:a payment of\s+|money\s+)?${RUPEES}\s+${FROM}`, 'i'), amount: 1, name: 2 },
  // Rony paid you ₹500 · RONY K sent you ₹500.00 — the name starts the line and is at
  // most four plain words, so a chat line ("Hey, I paid you ₹500") is not a payment.
  { re: new RegExp(String.raw`^([^\s,!?:;"'()]+(?:\s+[^\s,!?:;"'()]+){0,3}?)\s+(?:has\s+)?(?:paid|sent)\s+you\s+${RUPEES}`, 'i'), amount: 2, name: 1 },
  // Money received / Payment received — ₹500 from Rony
  { re: new RegExp(String.raw`(?:money|payment)\s+received\b.*?${RUPEES}\s+${FROM}`, 'i'), amount: 1, name: 2 },
]
/** Not a payment from someone: offers, cashback, requests, reminders, failures. */
const NOT_A_CREDIT = /cashback|reward|scratch ?card|coupon|offer|\bwon\b|\bwin\b|request|remind|\bdue\b|\bbill\b|fail|declin|pending|expire|refund|\byou paid\b|\bpaid to\b|\bsent to\b|debited|\bmessages?\b/i

export function parseUpiAppCredit(provider: 'gpay' | 'phonepe', body: string): ParsedSms | null {
  const lines = body.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)
  const whole = lines.join(' ')
  if (!whole || NOT_A_CREDIT.test(whole)) return null
  // Each line alone first: a title like "Google Pay" must not become part of the payer's name.
  for (const text of [...lines, whole]) {
    for (const rule of CREDIT_RULES) {
      const m = text.match(rule.re)
      if (!m) continue
      const merchant = cleanMerchant(m[rule.name])
      const amount = parseFloat(m[rule.amount].replace(/,/g, ''))
      if (!merchant || !(amount > 0) || /^(?:you|your|i|we|he|she|they)\b/i.test(merchant)) continue
      return {
        provider, kind: 'upi_credit', type: 'income', amount: money(m[rule.amount]),
        occurredAt: null, merchant, ref: null, accountHints: [provider], balance: null,
      }
    }
  }
  return null
}

const RULES: Record<'federal' | 'pluxee', Rule[]> = { federal: FEDERAL, pluxee: PLUXEE }

/** Parses one SMS. Returns null for messages that are not a transaction (OTP, promo, …). */
export function parseSms(sender: string, body: string): ParsedSms | null {
  const provider = providerForSender(sender)
  if (!provider) return null
  if (provider === 'gpay' || provider === 'phonepe') return parseUpiAppCredit(provider, body)
  const text = body.replace(/\s+/g, ' ').trim()
  for (const rule of RULES[provider]) {
    const m = text.match(rule.re)
    if (!m) continue
    try {
      return { provider, ...rule.build(m) }
    } catch {
      return null
    }
  }
  return null
}

/**
 * A mandate (UPI AutoPay) being set up: no money moves yet, so parseSms ignores it, but
 * it says a recurring payment is coming. See mandate.ts.
 *   You have successfully created a mandate on LinkedIn for a maximum amount of Rs 1058.26 - Federal Bank
 */
export type MandateSetup = {
  provider: SmsProvider
  merchant: string
  /** Two-decimal string: the most each debit may take. */
  maxAmount: string
  /** ISO; null when the message gives no start date (the caller uses when it arrived). */
  startDate: string | null
  frequency: 'daily' | 'weekly' | 'monthly' | 'yearly' | null
}

export function parseMandateSetup(sender: string, body: string): MandateSetup | null {
  const provider = providerForSender(sender)
  if (!provider) return null
  const text = body.replace(/\s+/g, ' ').trim()
  const m = text.match(
    new RegExp(String.raw`created an? (?:UPI[- ]?)?(?:auto ?pay )?mandate (?:on|for|with|towards) (.+?) for (?:a )?max(?:imum)? (?:amount )?(?:of )?(?:Rs\.?|INR|₹) ?${AMT}`, 'i'),
  )
  if (!m) return null
  const merchant = cleanMerchant(m[1])
  if (!merchant) return null
  const freq = text.match(/\b(daily|weekly|monthly|yearly|annually)\b/i)?.[1].toLowerCase()
  const start =
    text.match(/(?:start(?:ing|s)?|from|effective)(?: date)?(?: on| from)?:? (\d{2})-(\d{2})-(\d{4})/i) ??
    text.match(/(?:start(?:ing|s)?|from|effective)(?: date)?(?: on| from)?:? (\d{1,2})([A-Za-z]{3})(\d{2,4})/i)
  let startDate: string | null = null
  if (start) {
    try {
      startDate = /^\d+$/.test(start[2]) ? ist(+start[3], +start[2], +start[1]) : ist(year(start[3]), month(start[2]), +start[1])
    } catch {
      startDate = null
    }
  }
  return {
    provider,
    merchant,
    maxAmount: money(m[2]),
    startDate,
    frequency: freq === 'annually' ? 'yearly' : ((freq as MandateSetup['frequency']) ?? null),
  }
}

/** True for messages that mention money moving but matched no rule: worth keeping to add a rule later. */
export function looksFinancial(body: string): boolean {
  return /\b(rs\.?|inr)\s?[\d,]+/i.test(body) && /(debited|credited|spent|withdrawn|sent|received)/i.test(body) && !/\botp\b|created a mandate|requested money/i.test(body)
}
