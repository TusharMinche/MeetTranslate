/** JSON error the extension can show as-is; `code` lets it react (e.g. sign in again). */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: 'unauthorized' | 'bad-request' | 'limit' | 'server',
    message: string,
  ) {
    super(message);
  }
}

export async function handle(fn: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json(await fn(), { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    if (e instanceof ApiError) return Response.json({ error: e.message, code: e.code }, { status: e.status });
    console.error(e);
    return Response.json({ error: 'Server error', code: 'server' }, { status: 500 });
  }
}
