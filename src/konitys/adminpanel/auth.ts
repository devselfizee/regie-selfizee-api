// Protection des routes /adminpanel/* : jeton Keycloak du realm Konitys avec le rôle `admin`, vérifié par le module
// lui-même (JWKS). Ne dépend pas de l'authentification de l'API : le module est monté avant elle.
// Port du code de référence (dossier de conformité Konitys, code/node/adminpanel/middleware/auth.js).
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import jwksRsa from "jwks-rsa";

export interface ConfigKeycloak {
  /** Adresse des clés publiques du realm (…/protocol/openid-connect/certs) */
  jwksUri?: string;
  /** Émetteur attendu (…/realms/konitys) : un jeton d'un autre realm, dont celui des clients de la Régie, est refusé */
  issuer?: string;
  /** Tests : clé publique rendue sans appel réseau */
  cle?: (kid: string | undefined) => Promise<string>;
}

/**
 * Configuration lue dans l'environnement : KEYCLOAK_ISSUER et KEYCLOAK_JWKS_URL (variables du dossier Konitys), ou à
 * défaut KEYCLOAK_URL + KEYCLOAK_REALM que l'API a déjà. Sans aucune des deux : toutes les routes admin répondent 401.
 */
export function configKeycloak(env: NodeJS.ProcessEnv = process.env): ConfigKeycloak {
  const base = (env.KEYCLOAK_URL || "").trim().replace(/\/+$/, "");
  const issuer = (env.KEYCLOAK_ISSUER || "").trim().replace(/\/+$/, "") || (base ? `${base}/realms/${env.KEYCLOAK_REALM || "konitys"}` : "");
  const jwksUri = (env.KEYCLOAK_JWKS_URL || "").trim() || (issuer ? `${issuer}/protocol/openid-connect/certs` : "");
  return { issuer, jwksUri };
}

interface JetonKeycloak {
  sub?: string;
  email?: string;
  realm_access?: { roles?: string[] };
  resource_access?: Record<string, { roles?: string[] }>;
}

export function rolesDuJeton(d: JetonKeycloak): string[] {
  const roles = new Set<string>(d.realm_access?.roles ?? []);
  for (const c of Object.values(d.resource_access ?? {})) for (const r of c?.roles ?? []) roles.add(r);
  return [...roles];
}

export interface AdminRequest extends Request {
  admin?: { id?: string; email?: string };
}

export function creerExigerAdmin(config: ConfigKeycloak) {
  const jwks = config.jwksUri && !config.cle ? jwksRsa({ jwksUri: config.jwksUri, cache: true, cacheMaxAge: 600_000, rateLimit: true, jwksRequestsPerMinute: 10 }) : null;
  const cle = config.cle ?? (async (kid: string | undefined) => (await jwks!.getSigningKey(kid)).getPublicKey());

  return function exigerAdmin(req: AdminRequest, res: Response, next: NextFunction) {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) return res.status(401).json({ error: "Unauthorized", message: "Missing authorization header" });
    // Keycloak non configuré : personne ne passe (jamais d'accès ouvert à la base, même en développement)
    if (!config.issuer || (!jwks && !config.cle)) return res.status(401).json({ error: "Unauthorized", message: "Invalid or expired token" });
    jwt.verify(
      h.slice(7),
      (entete, rappel) => {
        cle(entete.kid).then((k) => rappel(null, k), (e) => rappel(e as Error));
      },
      { issuer: config.issuer, algorithms: ["RS256"] },
      (err, decode) => {
        if (err || !decode || typeof decode === "string") {
          console.error("[AdminPanel] jeton refusé :", err?.message ?? "contenu illisible");
          return res.status(401).json({ error: "Unauthorized", message: "Invalid or expired token" });
        }
        const d = decode as JetonKeycloak;
        if (!rolesDuJeton(d).includes("admin")) return res.status(403).json({ error: "Forbidden", message: "Admin role required" });
        req.admin = { id: d.sub, email: d.email };
        next();
      }
    );
  };
}
