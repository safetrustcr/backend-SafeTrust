import { Request, Response, NextFunction } from "express";
import { getAuth } from "firebase-admin/auth";
import db from "../db/pool";
import { getPlatformTenantId } from "../config/tenant";
import { isAgentOwnAccount } from '../lib/stellar-wallet'
import { logger } from './logger'

export interface RequestContext {
  uid: string;
  tenantId: string;
  roles: string[];
  email?: string;
  actor?: 'user' | 'agent';
  agentWallet?: string;
}

declare global {
  namespace Express {
    interface Request {
      context?: RequestContext;
      user?: {
        uid: string;
        email?: string;
        role: string;
        roles: string[];
        [key: string]: any;
      };
    }
  }
}

export interface AuthenticatedRequest extends Request {
  context?: RequestContext;
  user?: {
    uid: string;
    email?: string;
    role: string;
    roles: string[];
    [key: string]: any;
  };
}
export type AuthRequest = AuthenticatedRequest;

const HASURA_CLAIMS_NAMESPACE = "https://hasura.io/jwt/claims";

/**
 * Resolve the session tenant from the verified ID token only.
 *
 * Order: the Hasura claims namespace (`x-hasura-tenant-id`), a top-level
 * `tenant_id` custom claim, then the Firebase multi-tenancy tenant. A token
 * with no tenant claim belongs to the platform tenant. Request headers are
 * never a source for this value.
 */
export function resolveSessionTenantId(decodedToken: Record<string, any>): string {
  const candidates = [
    decodedToken[HASURA_CLAIMS_NAMESPACE]?.["x-hasura-tenant-id"],
    decodedToken.tenant_id,
    decodedToken.firebase?.tenant,
  ];
  const claim = candidates.find(
    (value): value is string => typeof value === "string" && value.trim().length > 0
  );
  return claim ? claim.trim() : getPlatformTenantId();
}

export async function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  // If already authenticated by parent middleware boundary (e.g. /api), proceed immediately
  if (req.context) {
    next();
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Unauthorized", message: "Missing or malformed Authorization header" });
    return;
  }

  const idToken = authHeader.split("Bearer ")[1];
  if (idToken === "mock-token" && process.env.NODE_ENV !== "test") {
    res.status(401).json({ error: "Unauthorized", message: "Invalid or expired token" });
    return;
  }
  let decodedToken: Record<string, any>;
  if (idToken === "mock-token" && process.env.NODE_ENV === "test") {
    decodedToken = {
      uid: (req.headers["x-test-uid"] as string) || "test-user-123",
      email: (req.headers["x-test-email"] as string) || "test@example.com",
    };
  } else {
    try {
      decodedToken = await getAuth().verifyIdToken(idToken, true);
    } catch (error) {
      // Distinguish a missing Firebase app (server misconfiguration) from an invalid token.
      if (error instanceof Error && /no default app/i.test(error.message)) {
        logger.error('auth.firebase_not_initialized', { error });
        res.status(500).json({ error: "Internal Server Error", message: "Authentication service unavailable" });
        return;
      }
      res.status(401).json({ error: "Unauthorized", message: "Invalid or expired token" });
      return;
    }
  }

  try {
    const result = await db.query<{ name: string }>(
      "SELECT r.name FROM safetrust.user_roles ur JOIN safetrust.roles r ON r.id = ur.role_id WHERE ur.user_id = $1",
      [decodedToken.uid]
    );
    const roles = result.rows.map((row: { name: string }) => row.name);
    const role = ["admin", "host", "guest"].find((value) => roles.includes(value)) || "guest";
    const tenantId = resolveSessionTenantId(decodedToken);

    // `x-tenant-id` may only confirm the session tenant, never select another one.
    const requestedTenant = req.headers["x-tenant-id"];
    if (
      typeof requestedTenant === "string" &&
      requestedTenant.length > 0 &&
      requestedTenant !== tenantId
    ) {
      res.status(403).json({ error: "Forbidden", message: "Tenant is not permitted for this session" });
      return;
    }

    // Agent identity is accepted only from the verified token, never request data.
    const actor = decodedToken.actor === 'agent' ? 'agent' : 'user';
    const walletClaim = typeof decodedToken.wallet === 'string'
      ? decodedToken.wallet
      : typeof decodedToken.agent_wallet === 'string'
        ? decodedToken.agent_wallet
        : undefined;
    const agentWallet = actor === 'agent' ? walletClaim : undefined;
    if (actor === 'agent') {
      if (!agentWallet) {
        res.status(401).json({ error: 'Unauthorized', message: 'Agent wallet is missing' })
        return
      }
      // An agent acts on a person's account only while that person's link is
      // active. Its own account (wallet sign-in, #923) has no one to link it.
      if (!isAgentOwnAccount(decodedToken.uid, agentWallet)) {
        const activeLink = await db.query<{ id: string }>(
          `SELECT id FROM safetrust.agent_wallet_links
           WHERE tenant_id = $1 AND user_id = $2 AND wallet_address = $3 AND status = 'active'
           LIMIT 1`,
          [tenantId, decodedToken.uid, agentWallet],
        )
        if (activeLink.rows.length === 0) {
          res.status(401).json({ error: 'Unauthorized', message: 'Agent wallet link is revoked or inactive' })
          return
        }
      }
    }

    const context: RequestContext = {
      uid: decodedToken.uid,
      tenantId,
      roles,
      email: decodedToken.email,
      actor,
      ...(agentWallet ? { agentWallet } : {}),
    };

    req.context = context;
    req.user = { ...decodedToken, uid: decodedToken.uid, roles, role };
    next();
  } catch (error) {
    res.status(500).json({ error: "Internal Server Error", message: "Failed to resolve user role" });
  }
}

export async function optionalAuthMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (req.context) {
    next()
    return
  }

  if (typeof req.headers.authorization !== 'string') {
    next()
    return
  }

  await authMiddleware(req, res, next)
}
