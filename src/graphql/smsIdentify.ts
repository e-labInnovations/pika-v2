import { GraphQLNonNull, GraphQLScalarType, GraphQLString } from 'graphql'
import { identifySms } from '../utilities/sms/accountLearning'

const SmsIdentifyJSON = new GraphQLScalarType({
  name: 'SmsIdentifyResult',
  description: '{ found, provider, kind, identifiers: string[], matchedAccount: {id,name}|null, conflicts: [{identifier, account}] }',
  serialize: (v) => v,
})

export const smsIdentifyQueries = () => ({
  /** query { smsIdentify(body: "Debited Rs 45.00 from a/c X7497 …", account: "<id being edited>") } */
  smsIdentify: {
    type: SmsIdentifyJSON,
    args: {
      body: { type: new GraphQLNonNull(GraphQLString) },
      account: { type: GraphQLString, description: 'The account being edited, left out of conflicts' },
    },
    resolve: async (_: unknown, args: { body: string; account?: string | null }, { req }: { req: any }) => {
      if (!req.user) throw new Error('Unauthorized')
      return identifySms(req.payload, req.user, String(args.body ?? '').slice(0, 2000), args.account ?? null)
    },
  },
})
