import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";
import type { Response } from "express";
import { HttpError } from "./http.js";
import { extensionDuChemin } from "./stockage.js";
import { FUSEAU_METIER } from "./temps.js";

// Fichier d'un événement booth relayé depuis Booth (galerie client, téléchargement depuis le récap d'une commande) :
// la photo reste chez Booth, l'API la lit à son adresse publique et la transmet, sans rien copier.

/** En-têtes du fichier reçus de Booth en 15 s au plus */
const DELAI_ENTETES_BOOTH_MS = 15_000;
const EXTENSIONS_CONNUES = new Set(["jpg", "jpeg", "png", "webp", "gif", "mp4", "mov"]);
const EXTENSION_DU_TYPE: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "video/mp4": "mp4", "video/quicktime": "mov" };

export const BOOTH_INDISPONIBLE = () => new HttpError(502, "BOOTH_INDISPONIBLE", "Booth ne répond pas : ce fichier ne peut pas être lu pour l'instant.");

/**
 * Le fichier chez Booth : adresse publique, sans aucun secret. Abandonné si le visiteur s'en va ; 404 si Booth ne l'a
 * plus, 502 s'il ne répond pas. `range` : transmis tel quel (reprise d'un téléchargement, lecture d'une vidéo).
 */
export async function depuisBooth(url: string, res: Response, o: { range?: string; delaiTotalMs?: number }) {
  const visiteur = new AbortController();
  res.on("close", () => visiteur.abort());
  const entetesRecues = new AbortController();
  const minuteur = setTimeout(() => entetesRecues.abort(), DELAI_ENTETES_BOOTH_MS);
  const signaux = [visiteur.signal, entetesRecues.signal, ...(o.delaiTotalMs ? [AbortSignal.timeout(o.delaiTotalMs)] : [])];
  let r: Awaited<ReturnType<typeof fetch>>;
  try {
    r = await fetch(url, { headers: o.range ? { Range: o.range } : {}, signal: AbortSignal.any(signaux) });
  } catch {
    throw BOOTH_INDISPONIBLE();
  } finally {
    clearTimeout(minuteur);
  }
  if (r.status === 404 || r.status === 410) throw new HttpError(404, "INTROUVABLE");
  if (r.status !== 200 && r.status !== 206) throw BOOTH_INDISPONIBLE();
  return r;
}

/** Type et extension du fichier reçu de Booth : ceux de sa réponse, sinon de son adresse, sinon photo ou vidéo. */
export function typeFichierBooth(r: { headers: { get(nom: string): string | null } }, url: string, video: boolean) {
  const type = r.headers.get("content-type")?.split(";")[0].trim().toLowerCase() || (video ? "video/mp4" : "image/jpeg");
  const extUrl = extensionDuChemin(new URL(url).pathname);
  return { type, ext: EXTENSIONS_CONNUES.has(extUrl) ? extUrl : (EXTENSION_DU_TYPE[type] ?? (video ? "mp4" : "jpg")) };
}

/** « 2026_12_19_22_15_12 » : l'heure de Paris d'une prise de vue, comme les noms des fichiers de la Régie. */
export const nomDatePhoto = (iso: string | null) => (iso ? format(new TZDate(Date.parse(iso), FUSEAU_METIER), "yyyy_MM_dd_HH_mm_ss") : null);

/** Nom du fichier téléchargé : « selfizee-LIBM-2026_12_19_22_15_12.jpg » (« photo » sans date de prise de vue). */
export const nomFichierBooth = (code: string | null | undefined, date: string | null, ext: string) =>
  `selfizee-${(code ?? "booth").replace(/[^A-Za-z0-9-]/g, "") || "booth"}-${date ?? "photo"}.${ext}`;
