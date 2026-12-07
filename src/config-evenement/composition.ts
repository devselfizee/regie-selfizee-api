// Composition du config.json d'un gabarit du kit habillé au studio (CDC page souvenir § 13.2, comme le
// studio Kalifun, lib/booth-zip.ts) : les zones du cadre remplacent celles du kit dans la zone dessinée ;
// tout le reste garde la valeur du kit (zones hors du dessin — cartes à QR de la « photo + deux cartes » —,
// 2inchCut, noms des fichiers…).
// Zone dessinée : la zone visible du kit (previewROI), ou toute la page pour les formats du studio qui la
// dessinent entière (bandelette + carte souvenir : la bande, ses miniatures, le QR et le code de séance).
// Zones de la borne posées au studio : QR → `qrHoles`, code de séance → `sessionCode`
// (docs/WEB-NIGHTLIFE.md), date / heure de la prise de vue → `dynamicTexts`, au format que la borne lit
// telle que la décrit le mémo de la borne « Date, heure et QR code sur un gabarit » (03/11) : un texte
// avec `dateFormat` (jetons DD/MM/YYYY, HH:mm…), sans `textKey` ; QR toujours carré, coordonnées entières
// dans la planche (sinon la borne refuse l'événement au chargement).

export interface Roi {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Trou {
  /**
   * Quart de tour appliqué à la photo dans sa zone, en degrés dans le sens horaire (90, 180, 270) : bande
   * couchée (champ demandé à l'équipe borne le 04/11/2026) ; absent = photo droite.
   */
  rotation?: number;
  shootId: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Pose {
  id: number;
  width: number;
  height: number;
}
type Alignement = "AlignLeft" | "AlignHCenter" | "AlignRight";
export interface CodeDeSeance {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  color: string;
  align: Alignement;
  prefix: boolean;
}
/** Date / heure écrite par la borne sur le tirage (`compositions[].dynamicTexts[]`, mémo de la borne). */
export interface TexteDynamique {
  /** Police au format Qt (QFont::toString) : famille, -1, taille en px, 5, graisse, italique… */
  font: string;
  position: { x: number; y: number; width: number; height: number };
  color: string;
  alignment: ["AlignVCenter", Alignement];
  /**
   * Degrés dans le sens horaire, autour du centre de `position` (borne, 05/11/2026) ; absent = 0. 90 se lit
   * de haut en bas, 270 de bas en haut. `position` reste le rectangle visible sur la planche.
   */
  rotation?: number;
  /** Date de la prise de vue : DD/MM/YYYY, HH:mm… (MM = mois, mm = minutes) */
  dateFormat: string;
}
export type CompositionKit = {
  previewROI: Roi;
  holes: Trou[];
  shoots: Pose[];
  qrHoles?: Roi[];
  sessionCode?: CodeDeSeance | boolean;
} & Record<string, unknown>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ObjetFabric = Record<string, any>;

/** Formats du studio dessinés sur toute la page du kit, et non sur sa zone visible (previewROI). */
export const PAGE_ENTIERE: Record<string, { width: number; height: number }> = {
  "bandelette-carte": { width: 1240, height: 1844 },
};

/** La zone du kit que le cadre du studio remplace, selon son format. */
export function zoneDessinee(kit: { previewROI: Roi }, formatId?: string | null): Roi {
  const page = formatId ? PAGE_ENTIERE[formatId] : undefined;
  return page ? { x: 0, y: 0, ...page } : kit.previewROI;
}

const ROTATIONS = [90, 180, 270];
const borne = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const dans = (t: Roi, r: Roi) => t.x >= r.x && t.y >= r.y && t.x + t.width <= r.x + r.width && t.y + t.height <= r.y + r.height;

// `dateFormat` de la borne selon la zone posée au studio (mémo : 03/11/2026, 21:07, 03/11/2026 21:07)
const FORMATS_DATE: Record<string, string> = { date: "DD/MM/YYYY", heure: "HH:mm", "date-heure": "DD/MM/YYYY HH:mm" };

/** Graisse CSS / fabric → graisse Qt (400 normal, 700 gras). */
const graisse = (w: unknown) => (w === "bold" ? 700 : w === "normal" || w === undefined ? 400 : Number(w) || 400);
/** Police au format Qt, sur le modèle de l'exemple de la borne « Arial,-1,80,5,700,0,0,0,0,0,0,0,0,0,0,1 ». */
const policeQt = (famille: string, px: number, poids: number, italique: boolean) =>
  `${famille || "Arial"},-1,${Math.max(1, Math.round(px))},5,${poids},${italique ? 1 : 0},0,0,0,0,0,0,0,0,0,1`;
const ALIGNEMENTS: Record<string, Alignement> = { left: "AlignLeft", center: "AlignHCenter", right: "AlignRight", justify: "AlignLeft" };
const ORIGINES: Record<string, number> = { left: 0, top: 0, center: 0.5, right: 1, bottom: 1 };

/**
 * Le canvas du studio et sa projection vers la zone dessinée du kit. Repère de l'éditeur : les dimensions
 * du canvas enregistré (la page, dans le repère de ses objets) ; à défaut, le fond `_isSolidBg`. Pas le
 * fond d'abord : celui d'un modèle du catalogue posé sur la bande ne couvre que la moitié de la page.
 */
function lireCanvas(canvas: string, zone: Roi) {
  let objets: ObjetFabric[] = [];
  let largeur = 0;
  let hauteur = 0;
  try {
    const c = JSON.parse(canvas);
    objets = Array.isArray(c.objects) ? c.objects : [];
    largeur = Number(c.width) || 0;
    hauteur = Number(c.height) || 0;
  } catch {
    return null;
  }
  const fond = largeur && hauteur ? undefined : objets.find((o) => o._isSolidBg);
  const fondX = fond?.left ?? 0;
  const fondY = fond?.top ?? 0;
  const fondL = fond ? (fond.width ?? 0) * (fond.scaleX ?? 1) : largeur;
  const fondH = fond ? (fond.height ?? 0) * (fond.scaleY ?? 1) : hauteur;
  if (!fondL || !fondH) return null;
  const sx = zone.width / fondL;
  const sy = zone.height / fondH;

  /**
   * Boîte d'un objet dans le kit, avant rotation (la rotation se fait autour de son centre, comme
   * `sessionCode`), quelle que soit l'origine de l'objet. C'est la boîte de son remplissage, là où fabric le
   * dessine (pour un shoot : le trou du cadre).
   *
   * `left` / `top` désignent un point de la boîte de l'objet CONTOUR COMPRIS (fabric compte `strokeWidth` même sans
   * couleur de contour) : le remplissage est centré dedans, donc décalé d'un demi-contour depuis ce point. Avant le
   * 09/12/2026 le contour était ignoré : un shoot à contour de 8 px avait sa photo posée 4 px trop haut et trop à
   * gauche, et le trou du cadre laissait voir le blanc de la page à droite et en bas (tirages QG et Le Klub).
   */
  const boite = (o: ObjetFabric) => {
    const l = (o.width ?? 0) * (o.scaleX ?? 1);
    const h = (o.height ?? 0) * (o.scaleY ?? 1);
    const a = ((o.angle ?? 0) * Math.PI) / 180;
    // Contour : à l'échelle de l'objet, sauf `strokeUniform` (épaisseur constante)
    const contour = Math.max(0, Number(o.strokeWidth) || 0);
    const cx0 = o.strokeUniform ? contour : contour * Math.abs(o.scaleX ?? 1);
    const cy0 = o.strokeUniform ? contour : contour * Math.abs(o.scaleY ?? 1);
    // Du point d'origine au centre, dans le repère de l'objet, puis tourné
    const dx = (Math.abs(l) + cx0) * (0.5 - (ORIGINES[o.originX] ?? 0));
    const dy = (Math.abs(h) + cy0) * (0.5 - (ORIGINES[o.originY] ?? 0));
    const cx = (o.left ?? 0) + dx * Math.cos(a) - dy * Math.sin(a);
    const cy = (o.top ?? 0) + dx * Math.sin(a) + dy * Math.cos(a);
    const w = Math.round(l * sx);
    const hh = Math.round(h * sy);
    return {
      x: zone.x + Math.round((cx - fondX) * sx - (l * sx) / 2),
      y: zone.y + Math.round((cy - fondY) * sy - (h * sy) / 2),
      width: w,
      height: hh,
      rotation: Math.round((o.angle ?? 0) * 100) / 100,
    };
  };
  return { objets, sx, sy, fondX, fondY, boite };
}

/**
 * Zones photo d'un cadre (objets Fabric `_isShootZone`), projetées du repère de l'éditeur vers la zone
 * dessinée du kit. Une zone a la photo de son `_shootIndex` ; les copies (`_shootCopie` : miniatures de
 * la carte souvenir) viennent après les zones principales et reprennent la photo de même numéro.
 */
export function zonesDuCadre(canvas: string, zone: Roi): ZonesPhoto {
  const lu = lireCanvas(canvas, zone);
  if (!lu) return { holes: [], shoots: [] };
  const zones = lu.objets
    .filter((o) => o._isShootZone)
    // Une copie au numéro 0 a perdu sa zone (supprimée au studio) : ignorée plus bas
    .map((o, i) => ({ o, copie: Boolean(o._shootCopie), numero: o._shootCopie ? Number(o._shootIndex) || 0 : Number(o._shootIndex) || i + 1 }))
    .sort((a, b) => Number(a.copie) - Number(b.copie) || a.numero - b.numero);
  // Numéros des photos ramenés à 0…n-1 (un shoot supprimé puis rajouté laisse un trou dans la suite)
  const numeros = [...new Set(zones.filter((z) => !z.copie).map((z) => z.numero))].sort((a, b) => a - b);

  const holes: Trou[] = [];
  const shoots: Pose[] = [];
  for (const { o, numero } of zones) {
    const shootId = numeros.indexOf(numero);
    if (shootId < 0) continue; // copie d'une photo qui n'existe plus
    const b = lu.boite(o);
    // Bornées à la zone dessinée : x + largeur ne la dépasse jamais
    const x = borne(b.x, zone.x, zone.x + zone.width);
    const y = borne(b.y, zone.y, zone.y + zone.height);
    const width = borne(b.width, 0, zone.x + zone.width - x);
    const height = borne(b.height, 0, zone.y + zone.height - y);
    // Photo tournée (studio : `_rotationPhoto`) : la prise de vue a les côtés de la zone inversés
    const rotation = ROTATIONS.includes(Number(o._rotationPhoto)) ? Number(o._rotationPhoto) : 0;
    const couchee = rotation === 90 || rotation === 270;
    holes.push({ shootId, x, y, width, height, ...(rotation ? { rotation } : {}) });
    shoots.push({ id: shootId, width: couchee ? height : width, height: couchee ? width : height });
  }
  return { holes, shoots };
}

/** Zones photo d'un cadre : les trous et la prise de vue de chacun, dans le même ordre. */
export interface ZonesPhoto {
  holes: Trou[];
  shoots: Pose[];
}

/** Écart cherché, en pixels, entre le trou calculé d'un shoot et le trou vraiment percé dans l'image du cadre. */
const MARGE_CALAGE = 12;

/**
 * Cale chaque zone photo sur le trou réellement percé dans l'image du cadre (son canal alpha, aux dimensions de la
 * zone dessinée). La borne pose la photo SOUS le cadre : si elle ne couvre pas tout le trou, le blanc de la page
 * se voit (traits blancs des tirages du 08/12/2026). Le trou calculé depuis le JSON du studio peut s'écarter de
 * celui de l'image de quelques pixels (contour, arrondis, origine de l'objet…) : l'image fait foi, puisque c'est
 * elle que la borne imprime.
 *
 * Pour chaque trou, on part de son milieu et on avance vers chaque bord (jusqu'à MARGE_CALAGE au-delà de sa place
 * calculée) tant que la rangée ou la colonne est transparente sur plus de la moitié de sa largeur ou de sa hauteur :
 * ses quatre bords. Un bord qui s'écarterait d'autant que la marge
 * n'est pas cru (cadre transparent autour du shoot, élément posé par-dessus, shoot penché, trou voisin) : il garde
 * la valeur calculée. La prise de vue suit les dimensions du trou.
 */
export function calerSurLeRendu(zones: ZonesPhoto, alpha: Uint8Array, largeur: number, hauteur: number, zone: Roi): ZonesPhoto {
  if (alpha.length < largeur * hauteur) return zones;
  const M = MARGE_CALAGE;
  // Tout pixel qui n'est pas opaque laisse voir ce qu'il y a dessous : bord adouci du trou, ombre du dessin… La
  // photo doit aller jusque-là, sinon c'est le blanc de la page qui transparaît
  const transparent = (x: number, y: number) => alpha[y * largeur + x] < 250;
  const holes = zones.holes.map((t) => {
    const x0 = t.x - zone.x;
    const y0 = t.y - zone.y;
    // Trou hors de la zone dessinée, ou trop petit pour être mesuré : gardé tel quel
    if (x0 < 0 || y0 < 0 || x0 + t.width > largeur || y0 + t.height > hauteur || t.width <= 4 * M || t.height <= 4 * M) return t;
    const gx = Math.max(0, x0 - M);
    const dx = Math.min(largeur, x0 + t.width + M);
    const gy = Math.max(0, y0 - M);
    const dy = Math.min(hauteur, y0 + t.height + M);
    // Rangées ouvertes : transparentes sur plus de la moitié de la largeur du trou (hors de ses coins)
    const rangeeOuverte = (y: number) => {
      let n = 0;
      for (let x = x0 + M; x < x0 + t.width - M; x++) if (transparent(x, y)) n++;
      return n > (t.width - 2 * M) / 2;
    };
    const colonneOuverte = (x: number) => {
      let n = 0;
      for (let y = y0 + M; y < y0 + t.height - M; y++) if (transparent(x, y)) n++;
      return n > (t.height - 2 * M) / 2;
    };
    // Depuis le milieu du trou vers ses bords, tant que c'est ouvert : le trou d'un shoot voisin, à quelques pixels,
    // n'est pas pris pour le sien
    const milieuY = y0 + (t.height >> 1);
    const milieuX = x0 + (t.width >> 1);
    if (!rangeeOuverte(milieuY) || !colonneOuverte(milieuX)) return t;
    let haut = milieuY;
    while (haut > gy && rangeeOuverte(haut - 1)) haut--;
    let bas = milieuY + 1;
    while (bas < dy && rangeeOuverte(bas)) bas++;
    let gauche = milieuX;
    while (gauche > gx && colonneOuverte(gauche - 1)) gauche--;
    let droite = milieuX + 1;
    while (droite < dx && colonneOuverte(droite)) droite++;
    const bord = (mesure: number, calcule: number) => (Math.abs(mesure - calcule) < M ? mesure : calcule);
    const g = bord(gauche, x0);
    const h = bord(haut, y0);
    const d = bord(droite, x0 + t.width);
    const b = bord(bas, y0 + t.height);
    if (d - g < 1 || b - h < 1) return t;
    return { ...t, x: zone.x + g, y: zone.y + h, width: d - g, height: b - h };
  });
  const shoots = holes.map((t) => {
    const couchee = t.rotation === 90 || t.rotation === 270;
    return { id: t.shootId, width: couchee ? t.height : t.width, height: couchee ? t.width : t.height };
  });
  return { holes, shoots };
}

/** Zones remplies par la borne (`_zoneBorne`), projetées vers la zone dessinée du kit. */
export function zonesBorneDuCadre(canvas: string, zone: Roi) {
  const qrHoles: Roi[] = [];
  let sessionCode: CodeDeSeance | null = null;
  const dynamicTexts: TexteDynamique[] = [];
  const lu = lireCanvas(canvas, zone);
  if (!lu) return { qrHoles, sessionCode, dynamicTexts };
  for (const o of lu.objets) {
    if (!o._zoneBorne) continue;
    const b = lu.boite(o);
    const couleur = typeof o.fill === "string" ? o.fill : "#000000";
    const align = ALIGNEMENTS[o.textAlign] ?? "AlignLeft";
    if (o._zoneBorne === "qr") {
      // Carré du plus petit côté, centré (la borne le ferait), et dans la planche : une zone qui dépasse
      // n'est pas posée, des coordonnées négatives font refuser l'événement
      const cote = Math.min(b.width, b.height);
      const x = b.x + Math.round((b.width - cote) / 2);
      const y = b.y + Math.round((b.height - cote) / 2);
      if (cote >= 1 && dans({ x, y, width: cote, height: cote }, zone)) qrHoles.push({ x, y, width: cote, height: cote });
    } else if (o._zoneBorne === "code-seance") sessionCode ??= { x: b.x, y: b.y, width: b.width, height: b.height, rotation: b.rotation, color: couleur, align, prefix: true };
    else if (FORMATS_DATE[o._zoneBorne]) {
      // Rotation (borne, 05/11/2026) : sens horaire autour du centre. `position` = le rectangle visible sur
      // la planche : à 90° et 270°, largeur et hauteur de la ligne échangées autour du même centre (les
      // angles libres gardent la boîte de la ligne). Rectangle ramené dans la zone dessinée (x, y ≥ 0).
      let rotation = Math.round((((b.rotation % 360) + 360) % 360) * 100) / 100;
      const quart = [0, 90, 180, 270, 360].find((q) => Math.abs(rotation - q) < 0.5);
      if (quart !== undefined) rotation = quart % 360;
      const debout = rotation === 90 || rotation === 270;
      const l = debout ? b.height : b.width;
      const h = debout ? b.width : b.height;
      const x = borne(Math.round(b.x + b.width / 2 - l / 2), zone.x, zone.x + zone.width - 1);
      const y = borne(Math.round(b.y + b.height / 2 - h / 2), zone.y, zone.y + zone.height - 1);
      dynamicTexts.push({
        font: policeQt(String(o.fontFamily ?? ""), (o.fontSize ?? 0) * (o.scaleY ?? 1) * lu.sy, graisse(o.fontWeight), o.fontStyle === "italic"),
        position: { x, y, width: borne(l, 1, zone.x + zone.width - x), height: borne(h, 1, zone.y + zone.height - y) },
        color: couleur,
        alignment: ["AlignVCenter", align],
        ...(rotation ? { rotation } : {}),
        dateFormat: FORMATS_DATE[o._zoneBorne],
      });
    }
  }
  return { qrHoles, sessionCode, dynamicTexts };
}

/**
 * La composition du kit, avec les zones du cadre à la place de celles de la zone dessinée : zones photo,
 * QR, code de séance, textes dynamiques. Ce qui est hors de la zone dessinée garde la valeur du kit ; une
 * zone du kit recouverte par le dessin disparaît si le cadre n'en pose pas (un QR, un code…).
 * `zonesPhoto` : les zones photo déjà calées sur l'image du cadre (calage.ts) ; à défaut, celles du JSON.
 */
export function compositionAvecCadre<T extends CompositionKit>(kit: T, canvas: string, zone: Roi = kit.previewROI, zonesPhoto?: ZonesPhoto): T {
  const cadre = zonesPhoto ?? zonesDuCadre(canvas, zone);
  // Cadre sans zone lisible : on garde le kit plutôt que de livrer une composition sans photo
  if (!cadre.holes.length) return kit;
  const borneCadre = zonesBorneDuCadre(canvas, zone);
  // Zones du kit hors de la zone dessinée (cartes à QR…) : gardées, avec leur pose
  const gardes = kit.holes.map((t, i) => ({ t, p: kit.shoots[i] })).filter(({ t }) => !dans(t, zone));
  const qrKit = (kit.qrHoles ?? []).filter((q) => !dans(q, zone));
  const codeKit = typeof kit.sessionCode === "object" && kit.sessionCode && !dans(kit.sessionCode, zone) ? kit.sessionCode : null;

  const resultat: T = {
    ...kit,
    holes: [...cadre.holes, ...gardes.map(({ t }) => t)],
    shoots: [...cadre.shoots, ...gardes.flatMap(({ t, p }) => (p ? [p] : [{ id: t.shootId, width: t.width, height: t.height }]))],
  };
  if (kit.qrHoles || borneCadre.qrHoles.length) resultat.qrHoles = [...borneCadre.qrHoles, ...qrKit];
  if (kit.sessionCode !== undefined || borneCadre.sessionCode) resultat.sessionCode = borneCadre.sessionCode ?? codeKit ?? false;
  if (borneCadre.dynamicTexts.length) (resultat as Record<string, unknown>).dynamicTexts = borneCadre.dynamicTexts;
  return resultat;
}
