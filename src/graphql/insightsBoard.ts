import { GraphQLNonNull, GraphQLScalarType, GraphQLString } from 'graphql'
import { insightsBoard } from '../utilities/insightsBoard'
import { getUserTimezone } from '../utilities/getUserTimezone'

const InsightsBoardJSON = new GraphQLScalarType({
  name: 'InsightsBoard',
  description:
    '{ period, compare, kpis, compareKpis, sparks, pace, months, yoy, categories, movers, payees, newPayees, heatmap, accounts, fixed, people, calendar }',
  serialize: (v) => v,
})

export const insightsBoardQueries = () => ({
  /**
   * query { insightsBoard(from: "...", to: "...", compareFrom: "...", compareTo: "...") }
   * Everything the app's Insights board shows for a period (and an optional period to
   * compare with), in the signed-in user's local time. See utilities/insightsBoard.ts.
   */
  insightsBoard: {
    type: new GraphQLNonNull(InsightsBoardJSON),
    args: {
      from: { type: new GraphQLNonNull(GraphQLString) },
      to: { type: new GraphQLNonNull(GraphQLString) },
      compareFrom: { type: GraphQLString },
      compareTo: { type: GraphQLString },
    },
    resolve: async (
      _: unknown,
      args: { from: string; to: string; compareFrom?: string | null; compareTo?: string | null },
      { req }: { req: any },
    ) => {
      if (!req.user) throw new Error('Unauthorized')
      return insightsBoard(req.payload, String(req.user.id), args, await getUserTimezone(req))
    },
  },
})
