import { GraphQLInt, GraphQLNonNull, GraphQLScalarType } from 'graphql'
import { yearWrap } from '../utilities/yearWrap'

const YearWrapJSON = new GraphQLScalarType({
  name: 'YearWrap',
  description:
    '{ year, currency, timezone, totals, months, topCategories, biggestMonth, topPayee, biggestExpense, topFriend, noSpendStreak }',
  serialize: (v) => v,
})

export const yearWrapQueries = () => ({
  /** query { yearWrap(year: 2026) } — the signed-in user's year in review, in their local time. */
  yearWrap: {
    type: YearWrapJSON,
    args: { year: { type: new GraphQLNonNull(GraphQLInt) } },
    resolve: async (_: unknown, args: { year: number }, { req }: { req: any }) => {
      if (!req.user) throw new Error('Unauthorized')
      if (!Number.isInteger(args.year) || args.year < 2000 || args.year > 2100) throw new Error('Pick a year between 2000 and 2100.')
      return yearWrap(req.payload, req.user, args.year)
    },
  },
})
