import { expect, it } from 'vitest';
import { loginUrl } from './oauth';

const start = 'https://auth.openai.com/oauth/authorize?state=test&response_type=code&code_challenge=test&code_challenge_method=S256&redirect_uri=';
const local = 'http://127.0.0.1:1455/auth/callback';

it('accepts only the official browser flow with a single local callback', () => {
  expect(loginUrl(start + local)).toBe(start + local);
  for (const uri of [
    start + 'https://example.org/auth/callback',
    start.replace('auth.openai.com', 'auth.openai.com.example.org') + local,
    start + local + '&redirect_uri=' + local,
    start + 'http://user@localhost:1455/auth/callback',
    start.replace('state=test', 'state=') + local,
    start.replace('S256', 'plain') + local,
  ]) expect(() => loginUrl(uri)).toThrow();
});
