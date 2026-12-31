import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import tls from 'node:tls';
import { checkLogin, describeLogin, inspect, readSystems, type ApiSystem } from '../server/apis.ts';

const system = (more: Partial<ApiSystem>): ApiSystem => ({ id: '1', name: 'Partner', url: 'https://api.example.test/', cert: null, key: null, certPassword: null, username: null, password: null, ...more });

describe('login settings', () => {
  it('reads numbered systems and finds files from the settings folder', () => {
    const list = readSystems({ API_1_URL: ' https://a.test ', API_1_CERT: 'certs/a.pfx', API_1_CERT_PASSWORD: ' p#1 ', API_3_NAME: 'Three', API_3_URL: 'https://c.test', API_4_NAME: 'Only a name' }, tmpdir());
    assert.deepEqual(list.map(s => [s.id, s.name, s.url]), [['1', 'API 1', 'https://a.test'], ['3', 'Three', 'https://c.test']]);
    assert.equal(list[0].cert, join(tmpdir(), 'certs', 'a.pfx'));
    assert.equal(list[0].certPassword, ' p#1 ');
  });
  it('explains mistakes', () => {
    for (const [more, text] of [[{ url: 'nope' }, /isn’t a web address/], [{ url: 'http://api.example.test' }, /isn’t secure/], [{ url: 'https://me:pw@api.example.test' }, /login inside it/], [{ username: 'me' }, /Only one of/], [{ cert: join(tmpdir(), 'none.pfx') }, /can’t be opened/]] as const) {
      const found = inspect(system(more));
      assert.equal(found.status, 'fail');
      assert.match(found.detail, text);
    }
  });
  it('never tells the page a password, username or file path', () => {
    const text = JSON.stringify(describeLogin(system({ cert: 'C:/secret-place/a.pfx', certPassword: 'hunter2', username: 'svc-user', password: 'hunter3' })));
    assert.doesNotMatch(text.replace(/"problem":"[^"]*"/, ''), /secret-place|hunter|svc-user/);
    assert.doesNotMatch(text, /hunter|svc-user/);
  });
  it('sends the username and password, and never follows a redirect', async t => {
    const seen: (string | undefined)[] = [];
    let status = 200;
    const server = createHttp((req, res) => { seen.push(req.headers.authorization); res.writeHead(status, status === 302 ? { location: '/elsewhere' } : {}).end('{}'); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const s = system({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/me`, username: 'me', password: 'pä:ss' });
    assert.equal((await checkLogin(s)).status, 'ok');
    assert.equal(Buffer.from(seen[0]!.slice(6), 'base64').toString(), 'me:pä:ss');
    status = 401; assert.match((await checkLogin(s)).detail, /refused the login/);
    status = 302; assert.equal((await checkLogin(s)).status, 'warn');
    assert.equal(seen.length, 3);
  });
});

const openssl = spawnSync('openssl', ['version']).status === 0;
describe('certificates', { skip: !openssl && 'openssl isn’t installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'proscenium-certs-'));
  const at = (name: string) => join(dir, name);
  const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
  const trusted = tls.getCACertificates('default');
  let url = '';
  let server: ReturnType<typeof createServer>;
  before(async () => {
    writeFileSync(at('san.txt'), 'subjectAltName=DNS:localhost,IP:127.0.0.1');
    writeFileSync(at('c.cnf'), '[req]\ndistinguished_name=dn\n[dn]\n');
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Test CA', '-config', 'c.cnf', '-addext', 'basicConstraints=critical,CA:TRUE');
    for (const [name, days] of [['server', '2'], ['client', '90'], ['soon', '5']]) {
      run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`, '-config', 'c.cnf');
      run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${name}.pem`, '-days', days, '-extfile', 'san.txt');
    }
    run('pkcs12', '-export', '-in', 'client.pem', '-inkey', 'client.key', '-out', 'client.pfx', '-passout', 'pass:right');
    server = createServer({ key: readFileSync(at('server.key')), cert: readFileSync(at('server.pem')), ca: readFileSync(at('ca.pem')), requestCert: true, rejectUnauthorized: true }, (req, res) => { res.end((req.socket as tls.TLSSocket).getPeerCertificate().subject.CN); });
    server.on('tlsClientError', () => {});
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    url = `https://localhost:${(server.address() as AddressInfo).port}/`;
  });
  after(() => { tls.setDefaultCACertificates(trusted); server?.close(); rmSync(dir, { recursive: true, force: true }); });

  it('doesn’t sign in to a server this computer doesn’t trust', async () => {
    assert.match((await checkLogin(system({ url, cert: at('client.pfx'), certPassword: 'right' }))).detail, /doesn’t trust/);
    tls.setDefaultCACertificates([...trusted, readFileSync(at('ca.pem'), 'utf8')]);
  });
  it('signs in with a .pfx or with .pem files', async () => {
    const pfx = await checkLogin(system({ url, cert: at('client.pfx'), certPassword: 'right' }));
    assert.equal(pfx.status, 'ok', pfx.detail);
    assert.match(pfx.detail, /answered 200\. The certificate runs out on \d/);
    assert.equal((await checkLogin(system({ url, cert: at('client.pem'), key: at('client.key') }))).status, 'ok');
  });
  it('says what’s wrong with a certificate', async () => {
    assert.match(inspect(system({ url, cert: at('client.pfx'), certPassword: 'wrong' })).detail, /password is wrong/);
    assert.match(inspect(system({ url, cert: at('client.pfx') })).detail, /password is wrong or missing/);
    assert.match(inspect(system({ url, cert: at('client.pem') })).detail, /no private key/);
    assert.match(inspect(system({ url, cert: at('client.pem'), key: at('server.key') })).detail, /doesn’t belong/);
    assert.match(inspect(system({ url, cert: at('soon.pem'), key: at('soon.key') })).detail, /runs out on/);
    assert.match((await checkLogin(system({ url }))).detail, /wants a certificate/);
  });
});
