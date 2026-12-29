import { currencyQueries } from './currencies'
import { timezoneQueries } from './timezones'
import { analyticsQueries } from './analytics'
import { aiMutations } from './ai'
import { smsMutations } from './sms'
import { balanceCheckQueries } from './balanceChecks'
import { statementMutations } from './statements'
import { recurringQueries } from './recurring'
import { duplicateQueries } from './duplicates'
import { smsIdentifyQueries } from './smsIdentify'
import { searchQueries } from './search'
import { categoryReviewQueries } from './categoryReview'
import { personStatementQueries } from './personStatement'
import { yearWrapQueries } from './yearWrap'
import { cleanupMutations, cleanupQueries } from './cleanup'
import { insightsBoardQueries } from './insightsBoard'

export const graphQLQueries = () => ({
  ...currencyQueries(),
  ...timezoneQueries(),
  ...analyticsQueries(),
  ...balanceCheckQueries(),
  ...recurringQueries(),
  ...duplicateQueries(),
  ...smsIdentifyQueries(),
  ...searchQueries(),
  ...categoryReviewQueries(),
  ...personStatementQueries(),
  ...yearWrapQueries(),
  ...cleanupQueries(),
  ...insightsBoardQueries(),
})

export const graphQLMutations = () => ({
  ...aiMutations(),
  ...smsMutations(),
  ...statementMutations(),
  ...cleanupMutations(),
})
