import jwt from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { T } from '../config/i18n';

export interface TokenPayload {
  userId: string;
  phoneNumber: string;
  status: string;
}

export function generateToken(payload: TokenPayload): string {
  return jwt.sign(payload, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn,
  } as jwt.SignOptions);
}

export function verifyToken(token: string): TokenPayload {
  return jwt.verify(token, config.jwtSecret) as TokenPayload;
}

export interface AuthenticatedRequest extends Request {
  user?: TokenPayload;
}

export function authMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: T('Falta el encabezado de autorización o es inválido', 'Cabeçalho de autorização ausente ou inválido', 'Missing or malformed Authorization header') });
    return;
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = verifyToken(token);
    req.user = decoded;
    next();
  } catch (err) {
    res.status(401).json({ error: T('Sesión inválida o vencida. Iniciá sesión de nuevo.', 'Sessão inválida ou expirada. Faça login novamente.', 'Invalid or expired session. Please log in again.') });
  }
}

/**
 * Attaches req.user when a valid Bearer token is present, but never blocks the request.
 * Used by endpoints that behave differently for guests vs. authenticated users
 * (e.g. push subscribe: anonymous emergency-card viewers OR the account owner).
 */
export function optionalAuthMiddleware(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      req.user = verifyToken(authHeader.split(' ')[1]);
    } catch {
      /* ignore — treat as guest */
    }
  }
  next();
}
