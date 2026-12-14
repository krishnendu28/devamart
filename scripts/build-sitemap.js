const fs = require('fs');
const path = require('path');

const SITE = 'https://devamart-shop.vercel.app';
const API = 'https://devamart-api.vercel.app';

(async () => {
  let products = [];
  let categories = [];
  try {
    const r = await fetch(`${API}/api/products?limit=500`);
    const data = await r.json();
    products = (data.products || data || []).filter(p => p && p.id && p.available !== 0 && p.coming_soon !== 1);
  } catch (e) { console.error('products fetch failed', e.message); }
  try {
    const r = await fetch(`${API}/api/categories`);
    const data = await r.json();
    categories = (data.categories || data || []).filter(c => c && c.slug);
  } catch (e) { console.error('categories fetch failed', e.message); }

  const today = new Date().toISOString().slice(0, 10);
  const rows = [];
  const add = (loc, changefreq, priority, lastmod = today) =>
    rows.push(`  <url><loc>${loc}</loc><lastmod>${lastmod}</lastmod><changefreq>${changefreq}</changefreq><priority>${priority}</priority></url>`);

  add(`${SITE}/`, 'daily', '1.0');
  add(`${SITE}/shop`, 'daily', '0.9');
  for (const c of categories) add(`${SITE}/shop?category=${encodeURIComponent(c.slug)}`, 'weekly', '0.8');
  for (const p of products) add(`${SITE}/product/${p.id}`, 'weekly', '0.7');
  add(`${SITE}/about`, 'monthly', '0.5');
  add(`${SITE}/contact`, 'monthly', '0.5');
  add(`${SITE}/privacy`, 'yearly', '0.3');
  add(`${SITE}/terms`, 'yearly', '0.3');
  add(`${SITE}/shipping`, 'yearly', '0.3');
  add(`${SITE}/refund`, 'yearly', '0.3');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join('\n')}\n</urlset>\n`;
  const out = path.join(__dirname, '..', 'client-user', 'public', 'sitemap.xml');
  fs.writeFileSync(out, xml);
  console.log(`sitemap: ${rows.length} urls (${products.length} products, ${categories.length} categories) -> ${out}`);
})();
