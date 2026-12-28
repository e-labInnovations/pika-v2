export { Users } from './Users'
export { Media } from './Media'

import { Users } from './Users'
import { Media } from './Media'
import { Accounts } from './Accounts'
import { People } from './People'
import { Categories } from './Categories'
import { Tags } from './Tags'
import { Transactions } from './Transactions'
import { Reminders } from './Reminders'
import { UserSettings } from './UserSettings'
import { AIUsages } from './AIUsages'
import { AIPrompts } from './AIPrompts'
import { TransactionEmbeddings } from './TransactionEmbeddings'
import { OAuthAccounts } from './OAuthAccounts'
import { TransactionLinks } from './TransactionLinks'
import { Pages } from './Pages'
import { CapturedSms } from './CapturedSms'
import { Budgets } from './Budgets'
import { PushDevices } from './PushDevices'
import { PushLog } from './PushLog'
import { PushCampaigns } from './PushCampaigns'
import { DuplicateDismissals } from './DuplicateDismissals'

export const collections = [
  Users,
  Media,
  Pages,
  Accounts,
  People,
  Categories,
  Tags,
  Transactions,
  TransactionLinks,
  CapturedSms,
  Budgets,
  Reminders,
  UserSettings,
  AIUsages,
  AIPrompts,
  TransactionEmbeddings,
  OAuthAccounts,
  PushDevices,
  PushLog,
  PushCampaigns,
  DuplicateDismissals,
]
