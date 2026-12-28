import { GraphQLBoolean, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLScalarType, GraphQLString } from 'graphql'
import { dismissDuplicates, duplicateGroups, mergeDuplicates } from '../utilities/cleanup/duplicates'
import { categoryCleanup, keepCategories, mergeCategories } from '../utilities/cleanup/categories'

const CleanupJSON = new GraphQLScalarType({
  name: 'CleanupJSON',
  description: 'Settings → Clean up results (JSON)',
  serialize: (v) => v,
})

const ids = new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString)))

const userOf = (req: any): string => {
  if (!req.user) throw new Error('Unauthorized')
  return String(req.user.id)
}

export const cleanupQueries = () => ({
  /** query { duplicateGroups } — [{ key, reason, items: [{ id, title, amount, date, source, account, category… }] }] */
  duplicateGroups: {
    type: new GraphQLList(CleanupJSON),
    args: { months: { type: GraphQLInt, description: 'How far back to look (default 12, 1-24)' } },
    resolve: async (_: unknown, args: { months?: number | null }, { req }: { req: any }) => {
      const userId = userOf(req)
      return duplicateGroups(req.payload, userId, { months: Math.min(24, Math.max(1, args.months ?? 12)) })
    },
  },
  /** query { categoryCleanup } — { similar: [{ from, into, score }], unused: [{ …, reason, canDelete }] } */
  categoryCleanup: {
    type: CleanupJSON,
    resolve: async (_: unknown, __: unknown, { req }: { req: any }) => categoryCleanup(req.payload, userOf(req)),
  },
})

export const cleanupMutations = () => ({
  /** mutation { mergeDuplicates(keep: "…", remove: ["…"]) } — the removed go to the trash */
  mergeDuplicates: {
    type: CleanupJSON,
    args: { keep: { type: new GraphQLNonNull(GraphQLString) }, remove: { type: ids } },
    resolve: async (_: unknown, args: { keep: string; remove: string[] }, { req }: { req: any }) => {
      userOf(req)
      return mergeDuplicates(req, args.keep, args.remove)
    },
  },
  /** mutation { dismissDuplicates(ids: ["…", "…"]) } — "Not duplicates" */
  dismissDuplicates: {
    type: GraphQLBoolean,
    args: { ids: { type: ids } },
    resolve: async (_: unknown, args: { ids: string[] }, { req }: { req: any }) =>
      dismissDuplicates(req.payload, userOf(req), args.ids),
  },
  /** mutation { mergeCategories(from: "…", into: "…") } — moves everything, then deletes `from` */
  mergeCategories: {
    type: CleanupJSON,
    args: { from: { type: new GraphQLNonNull(GraphQLString) }, into: { type: new GraphQLNonNull(GraphQLString) } },
    resolve: async (_: unknown, args: { from: string; into: string }, { req }: { req: any }) => {
      userOf(req)
      return mergeCategories(req, args.from, args.into)
    },
  },
  /** mutation { keepCategories(ids: ["…"]) } — one id: keep a rarely used one; two: a pair stays separate */
  keepCategories: {
    type: GraphQLBoolean,
    args: { ids: { type: ids } },
    resolve: async (_: unknown, args: { ids: string[] }, { req }: { req: any }) =>
      keepCategories(req.payload, userOf(req), args.ids),
  },
})
