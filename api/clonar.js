// Función serverless de Vercel: GET /api/clonar?url=...
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

async function get(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} en ${url}`);
  return { text: await r.text(), finalUrl: r.url };
}

const CDN = /^https:\/\/(cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|unpkg\.com|fonts\.googleapis\.com|use\.fontawesome\.com|stackpath\.bootstrapcdn\.com|maxcdn\.bootstrapcdn\.com|use\.typekit\.net)\//i;

const abs = (u, base) => {
  u = (u || '').trim();
  if (!u || /^(data:|#|javascript:|mailto:|tel:|about:)/i.test(u)) return u;
  try { return new URL(u, base).href; } catch { return u; }
};

// url(...) e @import dentro de CSS → absolutas respecto a la hoja
function fixCssUrls(css, base) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (_, q, u) => `url("${abs(u, base)}")`)
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (_, q, u) => `@import "${abs(u, base)}"`);
}

// Resuelve @import recursivamente (máx. 3 niveles)
async function expandImports(css, base, depth = 0) {
  if (depth > 3) return css;
  const re = /@import\s+(?:url\()?\s*["']([^"']+)["']\s*\)?([^;]*);/gi;
  const parts = [];
  let last = 0, m;
  while ((m = re.exec(css))) {
    parts.push(css.slice(last, m.index));
    const media = m[2].trim();
    try {
      const { text, finalUrl } = await get(m[1]);
      let inner = await expandImports(fixCssUrls(text, finalUrl), finalUrl, depth + 1);
      parts.push(media ? `@media ${media}{${inner}}` : inner);
    } catch { parts.push(`/* no se pudo importar ${m[1]} */`); }
    last = re.lastIndex;
  }
  parts.push(css.slice(last));
  return parts.join('');
}

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[2] ?? m[3] ?? m[4]) : null;
};

async function clonar(url) {
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  let { text: html, finalUrl: base } = await get(url);

  const baseTag = html.match(/<base\s[^>]*href\s*=\s*["']([^"']+)["']/i);
  if (baseTag) base = abs(baseTag[1], base);

  // Fuera JS y cosas que no son HTML/CSS
  html = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '')
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<link\b[^>]*rel\s*=\s*["']?(preload|modulepreload|prefetch|dns-prefetch|preconnect|manifest)["']?[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?(refresh|content-security-policy)["']?[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Hojas de estilo enlazadas → <style> en línea
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map(m => m[0])
    .filter(t => /rel\s*=\s*["']?[^"'>]*stylesheet/i.test(t));
  const hojas = await Promise.all(links.map(async tag => {
    const href = abs(attr(tag, 'href'), base);
    const media = attr(tag, 'media');
    // Librerías de CDN (Bootstrap, iconos, Google Fonts...): se quedan como <link>, igual que en una maqueta hecha a mano
    if (CDN.test(href)) return { tag, out: `<link rel="stylesheet" href="${href}"${media ? ` media="${media}"` : ''} crossorigin="anonymous" data-cdn>` };
    try {
      const { text, finalUrl } = await get(href);
      let css = await expandImports(fixCssUrls(text, finalUrl), finalUrl);
      if (media && media !== 'all' && media !== 'screen') css = `@media ${media}{${css}}`;
      return { tag, out: `<style data-src="${href}">\n${css}\n</style>` };
    } catch { return { tag, out: `<!-- no se pudo cargar ${href} -->` }; }
  }));
  for (const { tag, out } of hojas) html = html.replace(tag, () => out);

  // <style> internos
  const styles = [...html.matchAll(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi)];
  for (const m of styles) {
    if (/data-src=/.test(m[1])) continue;
    const css = await expandImports(fixCssUrls(m[2], base), base);
    html = html.replace(m[0], () => `<style${m[1]}>${css}</style>`);
  }

  // Imágenes lazy → src real
  html = html.replace(/<(img|source)\b[^>]*>/gi, tag => {
    const lazy = attr(tag, 'data-src') || attr(tag, 'data-lazy-src') || attr(tag, 'data-original');
    const lazySet = attr(tag, 'data-srcset') || attr(tag, 'data-lazy-srcset');
    if (lazy) tag = /\ssrc\s*=/.test(tag) ? tag.replace(/\ssrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, ` src="${lazy}"`) : tag.replace(/^<(\w+)/, `<$1 src="${lazy}"`);
    if (lazySet) tag = tag.replace(/^<(\w+)/, `<$1 srcset="${lazySet}"`);
    return tag.replace(/\sloading\s*=\s*["']?lazy["']?/i, '');
  });

  // Rutas relativas → absolutas
  html = html
    .replace(/(\s(?:src|href|poster|action)\s*=\s*)(["'])(.*?)\2/gi, (_, a, q, u) => `${a}${q}${abs(u, base)}${q}`)
    .replace(/(\ssrcset\s*=\s*)(["'])(.*?)\2/gi, (_, a, q, v) =>
      a + q + v.split(',').map(p => { const [u, ...d] = p.trim().split(/\s+/); return [abs(u, base), ...d].join(' '); }).join(', ') + q)
    .replace(/(\sstyle\s*=\s*)(["'])(.*?)\2/gi, (_, a, q, s) => a + q + fixCssUrls(s, base) + q);

  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]?.trim() || new URL(base).hostname;
  return { html, base, title };
}


module.exports = async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x').searchParams.get('url') || '';
    if (!url) throw new Error('Falta la URL');
    const data = await clonar(url);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(data));
  } catch (e) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: e.message }));
  }
};
module.exports.clonar = clonar;
