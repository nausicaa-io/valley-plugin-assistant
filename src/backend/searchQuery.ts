import type { DatasetRecord, PluginDatasetApi } from '@valley/plugin-sdk'

/** One query page of the search cache. The host refuses a response over 8 MiB, so the same cursor is asked again for half as many rows. */
export async function boundedQuery<T extends DatasetRecord>(dataset: Pick<PluginDatasetApi<T>, 'query'>, query: NonNullable<Parameters<PluginDatasetApi<T>['query']>[0]> & { limit: number }): ReturnType<PluginDatasetApi<T>['query']> {
  for (let limit = query.limit; ; limit = Math.ceil(limit / 2)) {
    try { return await dataset.query({ ...query, limit }) } catch (error) { if (limit <= 1 || (error as { code?: unknown } | null)?.code !== 'limit-exceeded') throw error }
  }
}
