import { Router } from "express";
import { z } from "zod";
import { TZDate } from "@date-fns/tz";
import { asynchrone, HttpError } from "../lib/http.js";
import { FUSEAU_METIER } from "../lib/temps.js";
import { perimetreLieux, type UtilisateurRequest } from "../middleware/utilisateur.js";
import { ficheSeance, seancesVers } from "../assistance/ficheSeance.js";
import { conversationsRecentes } from "../assistance/conversations.js";
import { analyserIdentifiantSeance } from "../assistance/verdict.js";

// Assistance aux invités, étape 1 (16/12/2026) : « que s'est-il passé pour cette séance ? », en lecture seule.
// Montée derrière paiements.view (détail des paiements) ; chacun ne voit que les séances de ses lieux.
export const assistanceRouter = Router();

// GET /api/assistance/seance?id=S513-20261212-K7PX2M — la fiche d'une séance, par son identifiant ou celui d'une de
// ses ventes (S513-20261212-K7PX2M-1)
assistanceRouter.get(
  "/seance",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { id } = z.object({ id: z.string().trim().min(1).max(160) }).parse(req.query);
    if (!analyserIdentifiantSeance(id))
      throw new HttpError(400, "IDENTIFIANT_INVALIDE", "Identifiant de séance attendu : <borne>-<AAAAMMJJ>-<code>, par exemple S513-20261212-K7PX2M");
    const fiche = await ficheSeance(id, perimetreLieux(req.utilisateur));
    if (!fiche) throw new HttpError(404, "INTROUVABLE");
    res.json(fiche);
  })
);

/** « 2026-12-12T23:40 » : heure de Paris ; avec un fuseau (Z, +01:00) : l'instant donné */
const instant = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})?$/, "Heure attendue : AAAA-MM-JJTHH:MM (heure de Paris)")
  .transform((s) => {
    if (/(Z|[+-]\d{2}:\d{2})$/.test(s)) return new Date(s);
    const [a, mo, j, h, mi, sec] = s.split(/[-T:.]/).map(Number);
    return new Date(new TZDate(a, mo - 1, j, h, mi, sec || 0, FUSEAU_METIER).getTime());
  })
  .refine((d) => !Number.isNaN(d.getTime()), "Heure impossible");

const filtresVers = z.object({
  borne: z.string().trim().regex(/^[A-Z0-9][A-Z0-9_-]{2,63}$/),
  vers: instant,
  // Minutes cherchées avant et après l'heure donnée
  marge: z.coerce.number().int().min(1).max(120).default(15),
  // 4 derniers chiffres de la carte : seulement les séances payées ou tentées avec elle
  carte: z.string().regex(/^\d{4}$/).optional(),
});

// GET /api/assistance/seances?borne=S513&vers=2026-12-12T23:40[&marge=15][&carte=1234] — les séances de la borne
// autour de cette heure (10 au plus, la plus proche d'abord), pour qui n'a pas le code de séance
assistanceRouter.get(
  "/seances",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const f = filtresVers.parse(req.query);
    const r = await seancesVers(f.borne, f.vers, { margeMin: f.marge, carte: f.carte }, perimetreLieux(req.utilisateur));
    if (!r) throw new HttpError(404, "INTROUVABLE");
    res.json(r);
  })
);

// GET /api/assistance/conversations[?lieuId=][&humain=1][&seance=S513-20261212-K7PX2M] — les 100 dernières conversations
// d'invités avec la page d'assistance (étape 3), messages et contact laissé compris, pour reprendre un dossier
assistanceRouter.get(
  "/conversations",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const f = z
      .object({
        lieuId: z.coerce.number().int().positive().optional(),
        humain: z.enum(["0", "1"]).optional(),
        seance: z.string().trim().max(100).optional(),
      })
      .parse(req.query);
    res.json(await conversationsRecentes(perimetreLieux(req.utilisateur), { lieuId: f.lieuId, humain: f.humain === "1", seance: f.seance }));
  })
);
