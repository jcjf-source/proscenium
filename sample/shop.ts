// A tiny fictional outdoor shop used to generate realistic sample reports.
// FAULTS is a comma-separated list: payments, basket-label, rounding, flaky-search, flaky-basket, slow-account
import { createServer } from 'node:http';

const faults = new Set((process.env.FAULTS ?? '').split(',').filter(Boolean));
const port = Number(process.env.SHOP_PORT ?? 4555);

const products = [
  { id: 'ridge-tent', title: 'Ridge Tent', price: 42.5, tone: '#2c5f6f' },
  { id: 'trail-pack', title: 'Trail Pack', price: 38, tone: '#8a4b3c' },
  { id: 'camp-stove', title: 'Camp Stove', price: 31.25, tone: '#b98a2e' },
  { id: 'down-jacket', title: 'Down Jacket', price: 45, tone: '#4b4a6b' },
  { id: 'head-torch', title: 'Head Torch', price: 36.75, tone: '#55713f' },
];

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>
body{font:16px/1.5 system-ui;margin:0;background:#f6f3ee;color:#221f1c}header{background:#221f1c;color:#fff;padding:18px 40px;display:flex;gap:28px;align-items:center}
header a{color:#fff;text-decoration:none}header strong{font-size:20px;margin-right:auto}main{max-width:920px;margin:36px auto;padding:0 24px}
ul{list-style:none;padding:0;display:grid;grid-template-columns:repeat(3,1fr);gap:18px}li a{display:block;color:#fff;text-decoration:none;padding:70px 18px 18px;border-radius:6px;font-weight:600}
button{font:inherit;padding:10px 18px;border:0;border-radius:6px;background:#8a2f22;color:#fff}input{font:inherit;padding:9px 12px;border:1px solid #aaa;border-radius:6px}
.options{display:flex;gap:8px;margin:24px 0}.options button{background:#d9d2c6;color:#221f1c}.options button[aria-pressed=true]{background:#8a2f22;color:#fff}[role=alert]{color:#8a2f22}
</style></head><body><header><strong>Halcyon Outfitters</strong><a href="/">Products</a><a href="/basket">Basket</a><a href="/account">Account</a></header><main>${body}</main></body></html>`;

const seen = new Map<string, number>();
const firstTime = (key: string) => {
  const n = (seen.get(key) ?? 0) + 1;
  seen.set(key, n);
  return n === 1;
};

createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${port}`);
  const html = (title: string, body: string) => res.writeHead(200, { 'content-type': 'text/html' }).end(page(title, body));
  const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

  if (url.pathname === '/api/products') return json(200, products);
  if (url.pathname === '/api/search') {
    const q = (url.searchParams.get('q') ?? '').toLowerCase();
    if (faults.has('flaky-search') && q === 'torch' && firstTime('search')) return json(200, []);
    return json(200, products.filter(s => s.title.toLowerCase().includes(q)));
  }
  if (url.pathname === '/api/pay') {
    if (faults.has('payments')) return json(503, { error: 'payment gateway unavailable', requestId: crypto.randomUUID() });
    return json(200, { reference: 'HAL-20418' });
  }
  if (url.pathname === '/api/quote') {
    const product = products.find(p => p.id === url.searchParams.get('product'))!;
    const total = product.price * Number(url.searchParams.get('qty') ?? 1);
    return json(200, { total: faults.has('rounding') ? Math.round(total) : total });
  }
  if (url.pathname === '/api/orders') return json(200, [{ reference: 'HAL-19822', product: 'Head Torch' }]);

  if (url.pathname === '/') {
    return html('Products', `<h1>All products</h1><p><input aria-label="Search products" id="q"> <button id="go">Search</button></p><ul id="list">${products.map(s => `<li><a style="background:${s.tone}" href="/product/${s.id}">${s.title}</a></li>`).join('')}</ul>
<script>go.onclick=async()=>{const r=await(await fetch('/api/search?q='+encodeURIComponent(q.value))).json();list.innerHTML=r.map(s=>'<li><a style="background:'+s.tone+'" href="/product/'+s.id+'">'+s.title+'</a></li>').join('')||'<li>No products found</li>'}</script>`);
  }
  if (url.pathname.startsWith('/product/')) {
    const product = products.find(s => s.id === url.pathname.split('/')[2]);
    if (!product) return html('Not found', '<h1>Product not found</h1>');
    const label = faults.has('basket-label') ? 'Buy now' : 'Add to basket';
    return html(product.title, `<h1>${product.title}</h1><p>£${product.price.toFixed(2)}</p><div class="options">${['Small', 'Medium', 'Large', 'Navy', 'Moss', 'Rust'].map(o => `<button aria-pressed="false">${o}</button>`).join('')}</div><button id="add">${label}</button><p id="status" role="status"></p>
<script>document.querySelectorAll('.options button').forEach(b=>b.onclick=()=>b.setAttribute('aria-pressed',b.getAttribute('aria-pressed')!=='true'));add.onclick=()=>{const n=document.querySelectorAll('[aria-pressed=true]').length;document.getElementById('status').textContent=n+' options, added to basket'}</script>`);
  }
  if (url.pathname === '/basket') {
    const empty = faults.has('flaky-basket') && firstTime('basket');
    return html('Basket', `<h1>Your basket</h1><p>Ridge Tent x 2</p><p>Total <strong data-testid="total"></strong></p><button id="pay">Pay now</button><p role="status" id="ok"></p><p role="alert" id="err"></p>
<script>${empty ? '' : `fetch('/api/quote?product=ridge-tent&qty=2').then(r=>r.json()).then(q=>document.querySelector('[data-testid=total]').textContent='£'+q.total.toFixed(2));`}
pay.onclick=async()=>{const r=await fetch('/api/pay',{method:'POST'});const b=await r.json();if(r.ok)ok.textContent='Order confirmed: '+b.reference;else err.textContent='Payment could not be taken'}</script>`);
  }
  if (url.pathname === '/account') {
    const send = () => html('Account', '<h1>Your orders</h1><p>HAL-19822, Head Torch</p>');
    return faults.has('slow-account') ? void setTimeout(send, 6000) : send();
  }
  res.writeHead(404).end();
}).listen(port, '127.0.0.1');
