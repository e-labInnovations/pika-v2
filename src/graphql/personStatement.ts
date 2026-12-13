import { GraphQLNonNull, GraphQLScalarType, GraphQLString } from 'graphql'
import { personStatement } from '../utilities/personStatement'

const PersonStatementJSON = new GraphQLScalarType({
  name: 'PersonStatement',
  description:
    '{ person, from, to, opening, closing, balance, rows: [{transaction, title, date, effect, kind, balance}], totals, openShares }. Negative = they owe you.',
  serialize: (v) => v,
})

export const personStatementQueries = () => ({
  /** query { personStatement(person: "<id>", from: "<ISO>", to: "<ISO>") } — null when not your person. */
  personStatement: {
    type: PersonStatementJSON,
    args: {
      person: { type: new GraphQLNonNull(GraphQLString) },
      from: { type: GraphQLString },
      to: { type: GraphQLString },
    },
    resolve: async (_: unknown, args: { person: string; from?: string | null; to?: string | null }, { req }: { req: any }) => {
      if (!req.user) throw new Error('Unauthorized')
      return personStatement(req.payload, req.user, args)
    },
  },
})
