import { describe, expect, it } from 'vitest'
import { boundedQuery } from '../src/backend/searchQuery'
import { datasetFixture } from './backendDatasetFixture'

const limited = (data: ReturnType<typeof datasetFixture>, maximum: number) => ({ ...data, dataset: ((name: string) => {
  const dataset = data.dataset(name)
  return { ...dataset, query: async (query: Parameters<typeof dataset.query>[0] = {}) => {
    if ((query.limit ?? 100) > maximum) throw Object.assign(new Error('Dataset response exceeds 8 MiB'), { code: 'limit-exceeded', outcome: 'not-applied' })
    return dataset.query(query)
  } }
}) as typeof data.dataset })

describe('bounded search cache queries', () => {
  // The host refuses a page over 8 MiB; rows with long indexed text reach that well below the requested row count.
  it('asks the same cursor again for fewer rows until the page fits', async () => {
    const data = datasetFixture()
    await data.dataset('chat_search').insert(Array.from({ length: 45 }, (_, index) => ({ id: `moss-${String(index).padStart(2, '0')}`, title: 'Moss', content: 'moss', preview: '', updatedAt: index })))
    const search = limited(data, 6).dataset('chat_search'), ids: string[] = []
    let cursor: string | undefined
    do { const page = await boundedQuery(search, { limit: 100, cursor }); ids.push(...page.rows.map(row => String(row.id))); cursor = page.cursor } while (cursor)
    expect(ids.sort()).toEqual(Array.from({ length: 45 }, (_, index) => `moss-${String(index).padStart(2, '0')}`))
  })

  it('fails when one row is still too large or the error is not about size', async () => {
    const data = datasetFixture()
    await data.dataset('chat_search').insert({ id: 'moss', title: 'Moss', content: 'moss', preview: '', updatedAt: 1 })
    await expect(boundedQuery(limited(data, 0).dataset('chat_search'), { limit: 500 })).rejects.toThrow('Dataset response exceeds 8 MiB')
    const broken = { query: async () => { throw new Error('Store unavailable') } }
    await expect(boundedQuery(broken, { limit: 500 })).rejects.toThrow('Store unavailable')
  })
})
