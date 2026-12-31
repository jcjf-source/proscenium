import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiDocError, findOperation, readApiPdf } from '../server/apidocs.ts';

interface Text { x: number; y: number; size?: number; bold?: boolean; text: string }
const HEIGHT = 842;

/** The smallest PDF that will do. Each page is a list of text with its place, measured from the top left. */
function pdf(pages: Text[][], extra = { trailer: '', title: '' }): Uint8Array {
  const objects = ['<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> >>', `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${6 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>', `<< /Title (${extra.title}) >>`];
  for (const page of pages) {
    const stream = page.map(t => `BT /${t.bold ? 'B' : 'R'} ${t.size ?? 10} Tf 1 0 0 1 ${t.x} ${HEIGHT - t.y} Tm (${t.text.replace(/[\\()]/g, '\\$&')}) Tj ET`).join('\n');
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 ${HEIGHT}] /Resources << /Font << /R 3 0 R /B 4 0 R >> >> /Contents ${objects.length + 2} 0 R >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const offsets = objects.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const start = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R ${extra.trailer} >>\nstartxref\n${start}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

type Row = string | [string, ...string[]] | { big: string } | { bold: string };
/** Rows down a page: text, table cells 130 apart, or headings. */
const rows = (list: Row[], from = 80): Text[] => {
  let y = from;
  return list.flatMap((r): Text[] => {
    if (typeof r === 'object' && 'big' in r) { y += 30; return [{ x: 50, y: y - 8, size: 16, text: r.big }]; }
    if (typeof r === 'object' && 'bold' in r) { y += 20; return [{ x: 50, y: y - 5, bold: true, text: r.bold }]; }
    y += 14;
    return (typeof r === 'string' ? [r] : r).map((text, i) => ({ x: 50 + i * 130, y: y - 14, text }));
  });
};
const names = (ops: { id: string }[]) => ops.map(o => o.id);
const PROSE = ['Every call needs a token, which lasts for ten minutes once it has been made.', 'Amounts are in pounds and dates are in the order of year, month and then day.', 'Results are given newest first, and no more than a hundred at any one time.'];

describe('reading endpoints from a PDF', () => {
  it('reads a heading, a method and path, and what each response means', async () => {
    const doc = await readApiPdf(pdf([rows([{ big: 'Platform API' }, ...PROSE,
      { big: 'Get an account' }, 'GET /accounts/{accountId}', 'Returns one account with its cash balance and the type of wrapper it has.', { bold: 'Responses' }, ['200', 'The account was found'], ['404', 'No account has that number'], ['', 'or it belongs to another firm']]),
      rows([{ big: 'Place an order' }, 'POST /accounts/{accountId}/orders', 'Places an order to buy or sell a fund, which is dealt at the next valuation.', { bold: 'Responses' }, '202 - Accepted for dealing', '422 - Not enough cash'])], { trailer: '', title: 'Harbour platform' }));
    assert.deepEqual([doc.title, doc.pages, doc.warnings], ['Harbour platform', 2, []]);
    assert.deepEqual(doc.operations.map(o => [o.id, o.title, o.page]), [['GET /accounts/{accountId}', 'Get an account', 1], ['POST /accounts/{accountId}/orders', 'Place an order', 2]]);
    assert.deepEqual(doc.operations[0].statuses, [{ code: 200, text: 'The account was found' }, { code: 404, text: 'No account has that number or it belongs to another firm' }]);
    assert.deepEqual(doc.operations[1].statuses, [{ code: 202, text: 'Accepted for dealing' }, { code: 422, text: 'Not enough cash' }]);
    assert.match(doc.operations[0].text, /^Get an account\n+GET \/accounts\/\{accountId\}\n[^]*200 {3}The account was found/);
    assert.doesNotMatch(doc.operations[0].text, /order/);
  });

  it('reads Word-style tables, with every style of parameter and a full address', async () => {
    const section = (title: string, method: string, url: string): Row[] => [{ big: title }, 'Used by the portal when a customer looks at their transfers and orders.', ['Method', method], ['URL', url], ['Authorisation', 'Bearer token'], { bold: 'Response codes' }, ['Code', 'Name', 'Meaning'], ['200', 'OK', 'It worked'], ['409', 'Conflict', 'Too late to change']];
    const { operations } = await readApiPdf(pdf([rows([...section('2.1 See a transfer', 'GET', 'https://api.example.com/v1/transfers/<transferId>'), ...section('2.2 Stop a transfer', 'DELETE', '/v1/transfers/:transferId?reason={reason}')])]));
    assert.deepEqual(operations.map(o => [o.id, o.title]), [['GET /v1/transfers/{transferId}', 'See a transfer'], ['DELETE /v1/transfers/{transferId}', 'Stop a transfer']]);
    assert.deepEqual(operations[1].statuses, [{ code: 200, text: 'OK – It worked' }, { code: 409, text: 'Conflict – Too late to change' }]);
  });

  it('reads a method in a badge, on its own line, or after the path', async () => {
    const { operations } = await readApiPdf(pdf([[
      { x: 55, y: 100, size: 8, bold: true, text: 'GET' }, { x: 100, y: 101.5, size: 12, text: '/isas' }, { x: 300, y: 101, text: 'List ISAs' },
      { x: 50, y: 200, bold: true, text: 'POST' }, { x: 50, y: 214, text: '/isas' }, { x: 50, y: 240, text: 'Opens an ISA' },
      { x: 50, y: 300, text: '/isas/{id}' }, { x: 110, y: 300, bold: true, text: 'PATCH' },
      { x: 50, y: 400, text: 'https://api.example.com/isas/{id}' }, { x: 50, y: 414, bold: true, text: 'DELETE' }, { x: 50, y: 450, text: 'Closes an ISA' },
    ]]));
    assert.deepEqual(names(operations), ['GET /isas', 'POST /isas', 'PATCH /isas/{id}', 'DELETE /isas/{id}']);
    assert.deepEqual([operations[0].title, operations[1].title], ['List ISAs', 'Opens an ISA']);
  });

  it('puts a path back together when it runs over a line', async () => {
    const { operations } = await readApiPdf(pdf([rows([...PROSE, 'GET /accounts/{accountId}/transfers/{transferId}/', 'documents/{documentId}', 'Returns a document.', 'GET /accounts/{accountId}/orders/{order', 'Id}/contract-note', 'Returns a contract note.'])]));
    assert.deepEqual(names(operations), ['GET /accounts/{accountId}/transfers/{transferId}/documents/{documentId}', 'GET /accounts/{accountId}/orders/{orderId}/contract-note']);
  });

  it('leaves out contents pages, examples and mentions in sentences', async () => {
    const { operations } = await readApiPdf(pdf([
      rows([{ big: 'Contents' }, 'GET /orders ........................................ 2', 'GET /orders/{id} ................................... 2', 'POST /orders ....................................... 2']),
      rows([{ big: 'List orders' }, 'GET /orders', 'Call this first, and then for each one that the customer opens call', 'GET /orders/{id} to see what stage it has reached.', { bold: 'Example' }, 'curl -X GET https://api.example.com/v1/orders', 'GET /v1/orders HTTP/1.1',
        { big: 'Get an order' }, 'GET /orders/{id}', 'Returns one order.', { bold: 'Example' }, 'GET /orders/1234', 'GET https://api.example.com/v1/orders/1234?expand=all', 'HTTP/1.1 200 OK', '{', '"status": 404', '}',
        { big: 'Place an order' }, 'POST /orders', 'Fails with a 409 when the market is closed. No more than', '200 orders can be placed in a day.']),
    ]));
    assert.deepEqual(operations.map(o => [o.id, o.page, o.title]), [['GET /orders', 2, 'List orders'], ['GET /orders/{id}', 2, 'Get an order'], ['POST /orders', 2, 'Place an order']]);
    assert.deepEqual(operations[1].statuses, [{ code: 200, text: 'OK' }]);
    assert.deepEqual(operations[2].statuses.map(s => s.code), [409]);
  });

  it('drops headers, footers and page numbers', async () => {
    const page = (n: number, name: string) => [{ x: 50, y: 30, text: 'Harbour interface guide' }, ...rows([{ big: `Get a ${name}` }, `GET /${name}s/{id}`, `Returns one ${name} from the platform.`]), { x: 50, y: 815, text: 'Confidential' }, { x: 480, y: 815, text: `Page ${n} of 4` }];
    const { operations } = await readApiPdf(pdf(['fund', 'share', 'bond', 'gilt'].map((n, i) => page(i + 1, n))));
    assert.equal(operations.length, 4);
    for (const o of operations) assert.doesNotMatch(o.text, /Harbour|Confidential|Page/);
  });

  it('reads a page in two columns, with the path beside its description', async () => {
    const block = (y: number, title: string, method: string, path: string): Text[] => [
      { x: 30, y, size: 16, text: title },
      ...['Used by the portal and by the', 'phone app to show customers', 'what they hold with us, and', 'how it has done this year.', '404 The account is closed'].map((text, i) => ({ x: 30, y: y + 25 + i * 15, text })),
      { x: 320, y: y + 4, size: 8, bold: true, text: method }, { x: 350, y: y + 4, text: path },
      ...['{', '"id": 12,', '"wrapper": "ISA",', '"cash": 20,', '"units": 4,', '"open": true', '}'].map((text, i) => ({ x: 320, y: y + 22 + i * 11.3, size: 9, text })),
    ];
    const { operations } = await readApiPdf(pdf([[...block(80, 'Get holdings', 'GET', '/accounts/{id}/holdings'), ...block(300, 'Close an account', 'DELETE', '/accounts/{id}')]]));
    assert.deepEqual(operations.map(o => [o.id, o.title]), [['GET /accounts/{id}/holdings', 'Get holdings'], ['DELETE /accounts/{id}', 'Close an account']]);
    assert.match(operations[0].text, /phone app to show customers\nwhat they hold/);
    assert.match(operations[0].text, /"id": 12,\n"wrapper"/);
    assert.deepEqual(operations[1].statuses, [{ code: 404, text: 'The account is closed' }]);
  });

  it('reads a table of endpoints whose cells are centred in their rows', async () => {
    const row = (y: number, method: string, path: string, about: [string, string]) => [{ x: 50, y: y + 6, text: method }, { x: 120, y: y + 6, text: path }, { x: 300, y, text: about[0] }, { x: 300, y: y + 12, text: about[1] }];
    const { operations } = await readApiPdf(pdf([[...row(100, 'GET', '/funds', ['Lists every fund that can be', 'held in an ISA']), ...row(140, 'POST', '/funds/{isin}/orders', ['Buys or sells', 'a fund'])]]));
    assert.deepEqual(operations.map(o => [o.id, o.title]), [['GET /funds', 'Lists every fund that can be held in an ISA'], ['POST /funds/{isin}/orders', 'Buys or sells a fund']]);
  });

  it('caps long sections, and says so when nothing was found', async () => {
    const { operations } = await readApiPdf(pdf([rows(['GET /funds']), ...Array.from({ length: 5 }, (_, p) => rows(Array.from({ length: 45 }, (_, i) => `Line ${p}-${i} says something about how funds are priced each day.`)))]));
    assert.ok(operations[0].text.length <= 6000 && operations[0].text.endsWith('…'));
    const none = await readApiPdf(pdf([rows(PROSE)]));
    assert.deepEqual(none.operations, []);
    assert.match(none.warnings[0], /No endpoints were found/);
  });

  it('explains what’s wrong with a file it can’t read, and leaves the bytes alone', async () => {
    const fails = (bytes: Uint8Array, message: RegExp) => assert.rejects(readApiPdf(bytes), (e: Error) => e instanceof ApiDocError && message.test(e.message));
    await fails(Buffer.from('PK not a pdf'), /isn’t a PDF/);
    await fails(new Uint8Array(), /isn’t a PDF/);
    await fails(Buffer.from('%PDF-1.7\nnothing that makes sense'), /damaged/);
    await fails(pdf([[], []]), /scanned/);
    const secret = 'A'.repeat(32);
    await fails(pdf([rows(PROSE)], { title: '', trailer: `/ID [(a) (a)] /Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O (${secret}) /U (${secret}) >>` }), /password/);
    const bytes = new Uint8Array(pdf([rows([...PROSE, 'GET /funds'])]));
    const before = bytes.slice();
    await readApiPdf(bytes);
    assert.deepEqual(bytes, before);
  });
});

describe('matching a request to an endpoint', () => {
  const ops = ['GET /accounts', 'POST /accounts', 'GET /accounts/{id}', 'GET /accounts/summary', 'GET /accounts/{id}/orders/{orderId}', 'GET /orders/{orderId}', 'GET /{id}', 'GET /api/v1/transfers/{id}', 'GET /transfers'].map(s => ({ method: s.split(' ')[0], path: s.split(' ')[1] }));
  const find = (method: string | null, url: string, list = ops) => { const hit = findOperation(list, method, url); return hit && `${hit.method} ${hit.path}`; };

  it('ignores the host and query, and prefers the most exact path', () => {
    assert.equal(find('GET', 'https://api.example.com/accounts/ACC-1?x=/orders/2#top'), 'GET /accounts/{id}');
    assert.equal(find('get', 'https://api.example.com:8443/accounts/summary/'), 'GET /accounts/summary');
    assert.equal(find('GET', '/accounts/1/orders/2'), 'GET /accounts/{id}/orders/{orderId}');
    assert.equal(find('GET', 'api.example.com/Accounts/1'), 'GET /accounts/{id}');
  });
  it('allows a prefix that only one of them has', () => {
    assert.equal(find('GET', 'https://x.example/api/v1/accounts/1'), 'GET /accounts/{id}');
    assert.equal(find('GET', 'https://x.example/platform/v2/accounts/1/orders/2'), 'GET /accounts/{id}/orders/{orderId}');
    assert.equal(find('GET', 'https://x.example/transfers/9'), 'GET /api/v1/transfers/{id}');
    assert.equal(find('GET', 'https://x.example/isa/transfers'), null);
    assert.equal(find('GET', '/v2/transfers/9', [{ method: 'GET', path: '/v1/transfers/{id}' }]), null);
  });
  it('needs the method to match when there is one', () => {
    assert.equal(find('DELETE', '/accounts'), null);
    assert.equal(find(null, '/accounts'), null);
    assert.equal(find(null, '/accounts/1'), 'GET /accounts/{id}');
  });
  it('says nothing when a match would be weak or a guess', () => {
    for (const url of ['/funds', '/12', '/', '', 'https://x.example', '/api/v1/12', '/accounts/1/notes', 'not a url']) assert.equal(find('GET', url), null, url);
    assert.equal(find('GET', '/v1/12', [{ method: 'GET', path: '/v1/{id}' }]), null);
    assert.equal(find('GET', '/accounts', [{ method: 'GET', path: '/v1/accounts' }, { method: 'GET', path: '/v2/accounts' }]), null);
    assert.equal(find('GET', '/%E0%A4%A', ops), null);
  });
  it('reads other styles of parameter, and ones that fill part of a name', () => {
    assert.equal(find('GET', '/notes/12.pdf', [{ method: 'GET', path: '/notes/:id' }, { method: 'GET', path: '/notes/{id}.pdf' }]), 'GET /notes/{id}.pdf');
    assert.equal(find('GET', '/notes/12', [{ method: 'GET', path: '/notes/<id>' }]), 'GET /notes/<id>');
  });
});
