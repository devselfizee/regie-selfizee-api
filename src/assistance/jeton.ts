import { createHmac, timingSafeEqual } from "node:crypto";
import { analyserIdentifiantSeance } from "./verdict.js";

// Jeton de séance de la page d'assistance : `<identifiant de séance>.<expiration>.<signature>`. Signé par la Régie
// (HMAC du secret partagé avec la page), il prouve que l'invité est arrivé à cette séance par un chemin voulu (la
// recherche par borne et heure aujourd'hui, le QR code de la borne demain) : on n'en fabrique pas pour la séance d'un
// autre. Il ne sert qu'à ouvrir une conversation ; ensuite c'est l'identifiant de la conversation qui fait foi.

/** Le temps de choisir sa séance dans la liste et d'ouvrir la page */
export const DUREE_JETON_S = 3600;

const secret = () => process.env.ASSISTANCE_API_SECRET ?? "";
const signer = (seance: string, exp: number) => createHmac("sha256", secret()).update(`seance\n${seance}\n${exp}`).digest("base64url");

export function ecrireJeton(seance: string, dureeS = DUREE_JETON_S, maintenant = Date.now()): string {
  const exp = Math.floor(maintenant / 1000) + dureeS;
  return `${seance}.${exp}.${signer(seance, exp)}`;
}

/** L'identifiant de séance d'un jeton bien signé et pas expiré, sinon null. */
export function lireJeton(brut: string, maintenant = Date.now()): string | null {
  const m = /^([A-Za-z0-9_-]{1,120})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(brut);
  if (!m || !secret()) return null;
  const exp = Number(m[2]);
  if (exp * 1000 < maintenant || !analyserIdentifiantSeance(m[1])) return null;
  const attendu = Buffer.from(signer(m[1], exp));
  const recu = Buffer.from(m[3]);
  return attendu.length === recu.length && timingSafeEqual(attendu, recu) ? m[1] : null;
}
