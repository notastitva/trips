import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { handleAiRequest, isAiRateLimited, isOriginAllowed } from './api/ai.ts';
import { getHealthPayload } from './api/health.ts';
import reportHandler from './api/report.ts';
import inviteEmailHandler from './api/invite-email.ts';
import placesHandler from './api/places.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    if (IS_PROD) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    res.setHeader(
      'Content-Security-Policy-Report-Only',
      "default-src 'self'; script-src 'self' 'unsafe-inline' https://apis.google.com https://www.gstatic.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https://api.open-meteo.com https://marine-api.open-meteo.com https://geocoding-api.open-meteo.com https://*.googleapis.com https://*.firebaseio.com https://*.firebaseapp.com wss://*.firebaseio.com; frame-src 'self' blob: https://*.firebaseapp.com https://accounts.google.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; report-uri /api/report"
    );
    next();
  });
  app.use(express.json({ limit: '5mb', type: ['application/json', 'application/csp-report', 'application/reports+json'] }));

  app.get('/api/health', (_req, res) => {
    res.json(getHealthPayload());
  });

  app.post('/api/report', async (req, res) => {
    await reportHandler(req, res);
  });

  app.post('/api/invite-email', async (req, res) => {
    await inviteEmailHandler(req, res);
  });

  app.post('/api/places', async (req, res) => {
    await placesHandler(req, res);
  });

  app.post('/api/ai', async (req, res) => {
    if (!isOriginAllowed(req.headers)) {
      res.status(403).json({ error: 'Cross-site requests to Trip Assistant are not allowed.' });
      return;
    }
    const clientIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (isAiRateLimited(clientIp)) {
      res.status(429).json({ error: 'Too many requests in a minute — please pause briefly and try again.' });
      return;
    }
    const result = await handleAiRequest(req.body);
    res.status(result.status).json(result.body);
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Trip Pocket Guide server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
