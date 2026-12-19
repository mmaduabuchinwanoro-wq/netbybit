import 'dotenv/config';
import 'express';
import 'bcryptjs';
import 'jsonwebtoken';
import 'nodemailer';
import '@google/genai';
import 'mongodb';
import 'firebase/app';
import 'firebase/firestore';
import 'web-push';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
let cachedApp: any = null;

function getExpressApp() {
  if (cachedApp) return cachedApp;
  const serverMod = require('../dist/server.cjs');
  cachedApp = serverMod.default || serverMod.app || serverMod;
  return cachedApp;
}

export default function handler(req: any, res: any) {
  try {
    const rawUrl = req.url || '/api/health';
    const parsed = new URL(rawUrl, 'http://localhost');
    const vercelPath = parsed.searchParams.get('__vercel_path');

    if (vercelPath !== null) {
      parsed.searchParams.delete('__vercel_path');
      const cleanedPath = vercelPath.replace(/^\/+/, '');
      const qs = parsed.searchParams.toString();
      req.url = `/api/${cleanedPath}${qs ? '?' + qs : ''}`;
    } else if (parsed.pathname === '/api/index' || parsed.pathname === '/api/index.ts') {
      const qs = parsed.searchParams.toString();
      req.url = `/api/health${qs ? '?' + qs : ''}`;
    }

    const app = getExpressApp();
    return app(req, res);
  } catch (err: any) {
    console.error('[VERCEL API HANDLER ERROR]', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        error: 'Server initialization error',
        message: err?.message || String(err),
      })
    );
  }
}
