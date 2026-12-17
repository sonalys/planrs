import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, NetworkError, UnexpectedResponseError } from './client'
import { RepositoryProblemsError, repositoriesApi } from './repositories'

function gqlOk(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ data, errors: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function gqlErr(
  message: string,
  code: string,
  problems?: Array<{ field: string; message: string }>,
): Response {
  return new Response(
    JSON.stringify({
      data: null,
      errors: [
        {
          message,
          extensions: problems ? { code, problems } : { code },
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

function parseCall(call: unknown[]): {
  path: string
  query: string
  variables: Record<string, unknown>
} {
  const path = String(call[0])
  const init = call[1] as RequestInit | undefined
  const body = JSON.parse(String(init?.body)) as {
    query: string
    variables: Record<string, unknown>
  }
  return { path, query: body.query, variables: body.variables }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('repositories API client', () => {
  it('routes list, status, add, and remove operations over /api/graphql', async () => {
    const fetchMock = vi.fn(async (_path: string, init?: RequestInit) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string }
      if (query.includes('adminRepositoriesStatus')) {
        return gqlOk({
          adminRepositoriesStatus: JSON.stringify([
            {
              id: 'repo-1',
              url: 'https://example.com/repository/index.json',
              name: 'planrs',
              description: 'Official repository',
              added_at: '2026-12-17T00:00:00Z',
              last_error: null,
              plugin_count: 2,
              theme_count: 1,
            },
          ]),
        })
      }
      if (query.includes('adminRepositories')) {
        return gqlOk({
          adminRepositories: JSON.stringify([
            {
              id: 'repo-1',
              url: 'https://example.com/repository/index.json',
              name: 'planrs',
              added_at: '2026-12-17T00:00:00Z',
              last_error: null,
            },
          ]),
        })
      }
      if (query.includes('addRepository')) {
        return gqlOk({
          addRepository: JSON.stringify({
            id: 'repo-2',
            url: 'https://community.test/repository/index.json',
            name: 'Community',
            added_at: '2026-12-17T00:00:00Z',
            last_error: null,
          }),
        })
      }
      if (query.includes('removeRepository')) {
        return gqlOk({ removeRepository: true })
      }
      throw new Error(`unexpected query: ${query}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const list = await repositoriesApi.list()
    expect(list).toHaveLength(1)
    expect(list[0].name).toBe('planrs')

    const status = await repositoriesApi.status()
    expect(status[0].plugin_count).toBe(2)
    expect(status[0].theme_count).toBe(1)

    const added = await repositoriesApi.add(
      'https://community.test/repository/index.json',
    )
    expect(added.id).toBe('repo-2')
    expect(parseCall(fetchMock.mock.calls[2]).variables).toEqual({
      url: 'https://community.test/repository/index.json',
    })

    await repositoriesApi.remove('repo-2')
    expect(parseCall(fetchMock.mock.calls[3]).variables).toEqual({
      id: 'repo-2',
    })
  })

  it('maps GraphQL field problems to RepositoryProblemsError', async () => {
    const problems = [
      { field: 'url', message: 'This repository is already added.' },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        gqlErr(
          'This repository is already added.',
          'UNPROCESSABLE_ENTITY',
          problems,
        ),
      ),
    )
    const error = await repositoriesApi
      .add('https://example.com/repository/index.json')
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RepositoryProblemsError)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as RepositoryProblemsError).problems).toEqual(problems)
    expect((error as RepositoryProblemsError).status).toBe(422)
  })

  it('maps network errors and malformed JSON responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    )
    await expect(repositoriesApi.list()).rejects.toBeInstanceOf(NetworkError)

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => gqlOk({ adminRepositories: '{broken' })),
    )
    await expect(repositoriesApi.list()).rejects.toBeInstanceOf(
      UnexpectedResponseError,
    )
  })
})
