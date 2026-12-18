import {
  ApiError,
  graphqlErrorStatus,
  NetworkError,
  UnexpectedResponseError,
} from './errors'
import { graphqlRequest } from './graphql'

export interface Repository {
  id: string
  url: string
  name: string
  added_at?: string
  last_error?: string | null
}

export interface RepositoryStatus extends Repository {
  description: string
  plugin_count: number
  theme_count: number
}

export interface RepositoryProblem {
  field: string
  message: string
}

export class RepositoryProblemsError extends ApiError {
  readonly problems: RepositoryProblem[]

  constructor(problems: RepositoryProblem[]) {
    super(
      422,
      problems.map((problem) => problem.message).join('; ') ||
        'Repository validation failed.',
    )
    this.name = 'RepositoryProblemsError'
    this.problems = problems
  }
}

async function repositoryGraphql<T>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  try {
    return await graphqlRequest<T>(query, variables)
  } catch (error) {
    if (error instanceof UnexpectedResponseError) throw error
    if (error instanceof ApiError) {
      if (error.problems && error.problems.length > 0) {
        throw new RepositoryProblemsError(
          error.problems.map((problem) => ({
            field: problem.field,
            message: problem.message,
          })),
        )
      }
      const status = graphqlErrorStatus(error.code, error.message, error.status)
      throw new ApiError(
        status,
        error.message,
        error.code,
        error.problems,
        error.acknowledged,
        error.fromHtml,
      )
    }
    throw new NetworkError(error)
  }
}

function parseRepositoryJson<T>(raw: unknown): T {
  if (typeof raw !== 'string') {
    throw new UnexpectedResponseError('The server did not answer with JSON')
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new UnexpectedResponseError('The server did not answer with JSON')
  }
}

export const repositoriesApi = {
  async list(): Promise<Repository[]> {
    const data = await repositoryGraphql<{ adminRepositories: string }>(
      `query AdminRepositories { adminRepositories }`,
    )
    const answer = parseRepositoryJson<Repository[] | null>(
      data.adminRepositories,
    )
    return Array.isArray(answer) ? answer : []
  },

  async status(): Promise<RepositoryStatus[]> {
    const data = await repositoryGraphql<{ adminRepositoriesStatus: string }>(
      `query AdminRepositoriesStatus { adminRepositoriesStatus }`,
    )
    const answer = parseRepositoryJson<RepositoryStatus[] | null>(
      data.adminRepositoriesStatus,
    )
    return Array.isArray(answer) ? answer : []
  },

  async add(url: string): Promise<Repository> {
    const data = await repositoryGraphql<{ addRepository: string }>(
      `mutation AddRepository($url: String!) { addRepository(url: $url) }`,
      { url },
    )
    return parseRepositoryJson<Repository>(data.addRepository)
  },

  async remove(id: string): Promise<void> {
    await repositoryGraphql<{ removeRepository: boolean }>(
      `mutation RemoveRepository($id: String!) { removeRepository(id: $id) }`,
      { id },
    )
  },
}
