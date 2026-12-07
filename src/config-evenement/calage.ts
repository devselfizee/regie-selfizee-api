import sharp from "sharp";
import { calerSurLeRendu, zoneDessinee, zonesDuCadre, type ZonesPhoto } from "./composition.js";
import { compositionsDeLEvenement } from "./generation.js";
import type { Reglages } from "./reglages.js";
import { depuisDataUrl } from "./zip.js";

// Calage des zones photo d'un cadre du studio sur son image (retour du 08/12/2026 : traits blancs au bord des
// photos sur les tirages). Le config.json dit à la borne où poser chaque photo, l'image du cadre où est le trou :
// les deux viennent du studio, mais par deux chemins (le JSON des objets, le rendu du canvas). Au moindre écart, la
// photo ne couvre plus tout le trou et le blanc de la page apparaît. Ici, avant de générer le config.json, chaque
// zone est mesurée dans l'image : c'est elle que la borne imprime, c'est elle qui fait foi.

interface CadreACaler {
  compositionId: string;
  canvas: string;
  formatId?: string | null;
  /** Rendu du studio, data URL PNG */
  image?: string | null;
}

export interface CadreCale {
  compositionId: string;
  canvas: string;
  formatId?: string | null;
  zonesPhoto?: ZonesPhoto;
}

/**
 * Les cadres d'un événement, chacun avec ses zones photo calées sur son image. Un cadre sans image, d'une
 * composition qui n'est plus sur la fiche, ou dont l'image ne se lit pas garde les zones calculées depuis son JSON.
 */
export async function calerCadres(reglages: Reglages, cadres: CadreACaler[]): Promise<CadreCale[]> {
  const compositions = compositionsDeLEvenement(reglages);
  return Promise.all(
    cadres.map(async ({ image, ...cadre }) => {
      const composition = compositions.find((c) => c.composition.id === cadre.compositionId);
      if (!image || !composition) return cadre;
      try {
        const zone = zoneDessinee(composition.fichiers, cadre.formatId);
        const zones = zonesDuCadre(cadre.canvas, zone);
        if (!zones.holes.length) return cadre;
        // Le rendu aux dimensions de la zone dessinée, comme il est collé dans le cadre du kit (assemblerCadre)
        const { data, info } = await sharp(depuisDataUrl(image))
          .resize(zone.width, zone.height, { fit: "fill" })
          .ensureAlpha()
          .extractChannel(3)
          .raw()
          .toBuffer({ resolveWithObject: true });
        return { ...cadre, zonesPhoto: calerSurLeRendu(zones, data, info.width, info.height, zone) };
      } catch (err) {
        console.error(`Cadre ${cadre.compositionId} : image illisible, zones photo non calées`, err);
        return cadre;
      }
    })
  );
}
