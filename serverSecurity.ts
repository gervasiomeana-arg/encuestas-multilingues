import type { RequestHandler, ErrorRequestHandler } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';

const keyDigest = (key: string) => createHash('sha256').update(key.trim()).digest();

export type AdminSessionResult = string | { email: string; password: string } | null;

export function createAdminSession(
  createToken: (email: string) => Promise<AdminSessionResult>,
  { accessKey, email }: { accessKey?: string; email?: string },
): RequestHandler {
  const expected = accessKey?.trim() ? keyDigest(accessKey) : null;
  const adminEmail = email?.trim() || '';
  return async (req, res) => {
    if (!expected || !adminEmail) {
      res.status(503).json({ error: 'El acceso de administración requiere configuración en el servidor.' });
      return;
    }
    const submitted = req.body?.accessKey;
    if (typeof submitted !== 'string' || !timingSafeEqual(keyDigest(submitted), expected)) {
      res.status(401).json({ error: 'Clave de acceso incorrecta.' });
      return;
    }
    try {
      const result = await createToken(adminEmail);
      if (!result) {
        res.status(403).json({ error: 'La cuenta configurada no tiene permiso de administración.' });
        return;
      }
      if (typeof result === 'string') {
        res.json({ token: result });
        return;
      }
      res.json(result);
    } catch (error) {
      console.error('Firebase administrator session failed', (error as { code?: string })?.code ?? 'unavailable');
      res.status(503).json({ error: 'Firebase no pudo iniciar la sesión administrativa. Revisa la configuración del servidor.' });
    }
  };
}

// Do not expose parser messages, request contents, file paths or stacks.
export const apiErrorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) { next(error); return; }
  const tooLarge = error?.type === 'entity.too.large' || error?.code === 'LIMIT_FILE_SIZE';
  const malformed = error?.type === 'entity.parse.failed';
  const uploadError = typeof error?.code === 'string' && error.code.startsWith('LIMIT_');
  res.status(tooLarge ? 413 : malformed || uploadError ? 400 : 500).json({
    error: tooLarge ? 'El archivo o la solicitud supera el tamaño permitido.' :
      malformed ? 'El contenido de la solicitud no es JSON válido.' :
      uploadError ? 'La carga de archivos no es válida.' : 'No se pudo completar la operación. Reintenta más tarde.'
  });
};

type Claims = { admin?: unknown };
export function requireAdministrator(verify: (token: string) => Promise<Claims>): RequestHandler {
  return async (req, res, next) => {
    const match = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || '');
    if (!match) { res.status(401).json({ error: 'Inicia sesión para utilizar esta función.' }); return; }
    try {
      const claims = await verify(match[1]);
      if (claims.admin !== true) { res.status(403).json({ error: 'Se requiere permiso de administración.' }); return; }
      next();
    } catch {
      res.status(401).json({ error: 'La sesión no es válida. Vuelve a iniciar sesión.' });
    }
  };
}

// Per-instance protection, not a substitute for infrastructure quotas or App Check.
export function createApiLimiter(limit = 20, windowMs = 60_000, capacity = 10_000): RequestHandler {
  const clients = new Map<string, { count: number; until: number }>();
  return (req, res, next) => {
    const now = Date.now();
    for (const [key, entry] of clients) if (entry.until <= now) clients.delete(key);
    const key = req.ip || 'unknown';
    let entry = clients.get(key);
    if (!entry) {
      if (clients.size >= capacity) { res.status(429).json({ error: 'Servicio ocupado. Reintenta más tarde.' }); return; }
      entry = { count: 0, until: now + windowMs };
      clients.set(key, entry);
    }
    if (++entry.count > limit) {
      res.setHeader('Retry-After', Math.ceil((entry.until - now) / 1000));
      res.status(429).json({ error: 'Demasiadas solicitudes. Espera un minuto y vuelve a intentar.' });
      return;
    }
    next();
  };
}
