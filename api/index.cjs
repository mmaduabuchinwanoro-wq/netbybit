const path = require('path');

let cachedApp = null;

function getExpressApp() {
  if (cachedApp) return cachedApp;
  const bundlePath = path.join(__dirname, '..', 'dist', 'server.cjs');
  const serverMod = require(bundlePath);
  cachedApp = serverMod.default || serverMod.app || serverMod;
  return cachedApp;
}

module.exports = (req, res) => {
  try {
    const rawUrl = req.url || '/api/health';
    const parsed = new URL(rawUrl, 'http://localhost');
    const vercelPath = parsed.searchParams.get('__vercel_path');

    if (vercelPath !== null) {
      parsed.searchParams.delete('__vercel_path');
      const cleanedPath = vercelPath.replace(/^\/+/, '');
      const qs = parsed.searchParams.toString();
      req.url = `/api/${cleanedPath}${qs ? '?' + qs : ''}`;
    } else if (parsed.pathname === '/api/index.cjs' || parsed.pathname === '/api/index') {
      const qs = parsed.searchParams.toString();
      req.url = `/api/health${qs ? '?' + qs : ''}`;
    }

    const app = getExpressApp();
    return app(req, res);
  } catch (err) {
    console.error('[VERCEL API HANDLER ERROR]', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        error: 'Server initialization error',
        message: err && err.message ? err.message : String(err),
      })
    );
  }
};
