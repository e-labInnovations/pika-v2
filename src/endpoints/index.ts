import { currenciesHandler, currencyByCodeHandler } from './currencies'
import { reseedHandler } from './seed'
import { randomSeedHandler } from './randomSeed'
import { timezonesHandler, timezoneByIdHandler } from './timezones'
import { weeklyExpensesHandler, monthlyCalendarHandler, dashboardHandler, monthlyCategoriesHandler, monthlyTagsHandler, monthlyPeopleHandler } from './analytics'
import {
  textToTransactionHandler,
  imageToTransactionHandler,
  suggestCategoryHandler,
  predictCategoryHandler,
  backfillEmbeddingsHandler,
  embeddingsStatusHandler,
} from './ai'
import { migrateConnectHandler, migrateFetchHandler, migrateRunHandler } from './migrate'
import { seedPagesHandler } from './seedPages'
import { exportTransactionsHandler } from './export'
import { iconPngHandler } from './icons'
import { pushRegisterHandler, pushUnregisterHandler, pushImageHandler, pushOpenedHandler } from './push'
import { smsSendersHandler, smsIngestHandler, smsConfirmHandler, smsDismissHandler, smsUndoHandler, smsReplyHandler, smsRefineHandler, smsDigestHandler, smsConfirmCompleteHandler } from './sms'

export const endpoints = [
  {
    path: '/export/transactions',
    method: 'post' as const,
    handler: exportTransactionsHandler,
  },
  {
    path: '/currencies',
    method: 'get' as const,
    handler: currenciesHandler,
  },
  {
    path: '/currencies/:code',
    method: 'get' as const,
    handler: currencyByCodeHandler,
  },
  {
    path: '/timezones',
    method: 'get' as const,
    handler: timezonesHandler,
  },
  {
    path: '/timezones/:id',
    method: 'get' as const,
    handler: timezoneByIdHandler,
  },
  {
    path: '/analytics/weekly-expenses',
    method: 'get' as const,
    handler: weeklyExpensesHandler,
  },
  {
    path: '/analytics/monthly-calendar',
    method: 'get' as const,
    handler: monthlyCalendarHandler,
  },
  {
    path: '/analytics/dashboard',
    method: 'get' as const,
    handler: dashboardHandler,
  },
  {
    path: '/analytics/monthly-categories',
    method: 'get' as const,
    handler: monthlyCategoriesHandler,
  },
  {
    path: '/analytics/monthly-tags',
    method: 'get' as const,
    handler: monthlyTagsHandler,
  },
  {
    path: '/analytics/monthly-people',
    method: 'get' as const,
    handler: monthlyPeopleHandler,
  },
  {
    path: '/ai/text-to-transaction',
    method: 'post' as const,
    handler: textToTransactionHandler,
  },
  {
    path: '/ai/image-to-transaction',
    method: 'post' as const,
    handler: imageToTransactionHandler,
  },
  {
    path: '/ai/suggest-category',
    method: 'post' as const,
    handler: suggestCategoryHandler,
  },
  {
    path: '/ai/predict-category',
    method: 'post' as const,
    handler: predictCategoryHandler,
  },
  {
    path: '/ai/backfill-embeddings',
    method: 'post' as const,
    handler: backfillEmbeddingsHandler,
  },
  {
    path: '/ai/backfill-embeddings/status',
    method: 'get' as const,
    handler: embeddingsStatusHandler,
  },
  {
    path: '/seed/reseed',
    method: 'post' as const,
    handler: reseedHandler,
  },
  {
    path: '/seed/random',
    method: 'post' as const,
    handler: randomSeedHandler,
  },
  {
    path: '/seed/pages',
    method: 'post' as const,
    handler: seedPagesHandler,
  },
  {
    path: '/migrate/connect',
    method: 'post' as const,
    handler: migrateConnectHandler,
  },
  {
    path: '/migrate/fetch',
    method: 'post' as const,
    handler: migrateFetchHandler,
  },
  {
    path: '/migrate/run',
    method: 'post' as const,
    handler: migrateRunHandler,
  },
  { path: '/icons/:file', method: 'get' as const, handler: iconPngHandler },
  { path: '/push/register', method: 'post' as const, handler: pushRegisterHandler },
  { path: '/push/register', method: 'delete' as const, handler: pushUnregisterHandler },
  { path: '/push/image/:file', method: 'get' as const, handler: pushImageHandler },
  { path: '/push/opened', method: 'post' as const, handler: pushOpenedHandler },
  { path: '/sms/senders', method: 'get' as const, handler: smsSendersHandler },
  { path: '/sms/ingest', method: 'post' as const, handler: smsIngestHandler },
  { path: '/sms/digest', method: 'get' as const, handler: smsDigestHandler },
  { path: '/sms/confirm-complete', method: 'post' as const, handler: smsConfirmCompleteHandler },
  { path: '/sms/:id/confirm', method: 'post' as const, handler: smsConfirmHandler },
  { path: '/sms/:id/dismiss', method: 'post' as const, handler: smsDismissHandler },
  { path: '/sms/:id/undo', method: 'post' as const, handler: smsUndoHandler },
  { path: '/sms/:id/reply', method: 'post' as const, handler: smsReplyHandler },
  { path: '/sms/:id/refine', method: 'post' as const, handler: smsRefineHandler },
]
