export function loginUrl(raw: string) {
  const url = new URL(raw);
  const query = url.searchParams;
  const redirect = new URL(query.get('redirect_uri') ?? '');
  if (url.origin !== 'https://auth.openai.com' || url.username || url.password || url.hash ||
      url.pathname !== '/oauth/authorize' || !query.get('state') || !query.get('code_challenge') ||
      query.get('code_challenge_method') !== 'S256' || query.get('response_type') !== 'code' ||
      Array.from(query.keys()).some(key => query.getAll(key).length !== 1) ||
      redirect.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(redirect.hostname) ||
      !redirect.port || redirect.pathname !== '/auth/callback' || redirect.search || redirect.hash ||
      redirect.username || redirect.password) throw new Error('Недопустимый адрес входа.');
  return url.href;
}
