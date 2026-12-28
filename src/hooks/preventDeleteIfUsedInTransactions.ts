import { APIError } from 'payload'
import type { CollectionBeforeDeleteHook } from 'payload'

/** Blocks the delete while any of these transaction fields points at the record. */
export const preventDeleteIfUsedInTransactions = (...fields: string[]): CollectionBeforeDeleteHook =>
  async ({ id, req }) => {
    const result = await req.payload.find({
      collection: 'transactions',
      where: { or: fields.map((field) => ({ [field]: { equals: id } })) },
      limit: 1,
      depth: 0,
      req,
    })
    if (result.totalDocs > 0) {
      throw new APIError(
        `Cannot delete: this record is referenced by ${result.totalDocs} transaction(s). Remove it from all transactions first.`,
        400,
        null,
        true,
      )
    }
  }
