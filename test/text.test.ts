import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnose, redact } from '../server/text.ts';

test('redact removes credentials and leaves ordinary text alone', () => {
  for (const [input, secret] of [
    ['Authorization: Bearer abc123def456', 'abc123def456'], ['{"password":"hunter2"}', 'hunter2'], ['Cookie: sid=s3cr3t; theme=dark', 's3cr3t'],
    ['https://user:pa55word@host/x', 'pa55word'], ['eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.sig_nature', 'eyJzdWIi'], ['api_key=abcd1234&x=1', 'abcd1234'], ["access_token: 'tok-99'", 'tok-99'],
  ]) assert.ok(!redact(input).includes(secret), `${input} -> ${redact(input)}`);
  for (const plain of ["getByLabel('Password')", 'Expected: 200', 'the token bucket is full', 'getByRole(\'button\', { name: \'Add to basket\' })']) assert.equal(redact(plain), plain);
});

test('the same failure groups together despite changing details', () => {
  const click = (ms: number) => `TimeoutError: locator.click: Timeout ${ms}ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Save' })\n    at /ci/a.spec.ts:${ms}:1`;
  assert.equal(diagnose(click(1500), 'a.ts:1').fingerprint, diagnose(click(30000), 'b.ts:9').fingerprint);
  const refused = (id: number) => `Error: page.goto: net::ERR_CONNECTION_REFUSED at https://shop.test/orders/${id}?t=${id}`;
  assert.equal(diagnose(refused(1), 'a').fingerprint, diagnose(refused(22), 'b').fingerprint);
});

test('different failures stay apart', () => {
  const value = (e: string, r: string) => `Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: ${e}\nReceived: ${r}`;
  assert.notEqual(diagnose(value('200', '503'), 'api.ts:12').fingerprint, diagnose(value('42.5', '43'), 'api.ts:7').fingerprint);
  assert.equal(diagnose(value('200', '503'), 'api.ts:12').headline, 'Expected 200, received 503');
});

test('errors in the old "TimeoutError:" and plain forms are both recognised', () => {
  assert.equal(diagnose("TimeoutError: locator.click: Timeout 5ms exceeded.\n - waiting for locator('#x')", 'a').kind, 'Element not ready');
  assert.equal(diagnose("Error: locator.fill: Test timeout of 30000ms exceeded.\n - waiting for locator('#x')", 'a').kind, 'Element not ready');
  assert.equal(diagnose('Test timeout of 30000ms exceeded.', 'a').kind, 'Test timeout');
});
