// GET /api/version — identifica el deploy activo para que el widget pueda auto-actualizarse.
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.status(200).json({
    version: process.env.VERCEL_GIT_COMMIT_SHA || process.env.VERCEL_DEPLOYMENT_ID || 'dev',
    at: new Date().toISOString(),
  });
}
