// Les mails de la page souvenir (CDC page souvenir § 6, maquette docs/maquettes/mail-photos-v1.html) :
// 1. livraison des photos, 2. code gagné à la carte à gratter, 3. lien « Toutes tes photos », plus le mail
// « on n'a pas retrouvé ta photo » (§ 4.1, photo toujours absente 24 h après l'inscription).
// HTML « mail » : tables, styles en ligne, Arial, pas de script, images hébergées. Les ombres et dégradés de la
// maquette sont ignorés par Outlook, qui garde une mise en page lisible.
// Ici, seulement la mise en forme : les données sont préparées par envois.ts.

import { nettoyerTexteRiche, versTexte } from "../lib/texteRiche.js";

export type LotGagne = "free" | "pct50" | "pct30";

export interface Pied {
  /** Logo hébergé (PNG, 200 × 38) */
  logo: string;
  viePrivee: string;
  /** Lien « Supprimer mes photos » (§ 9.3) ; absent du mail 3, qui couvre plusieurs séances */
  oubli?: string;
  /** « Tu reçois ce mail parce que… » */
  raison: string;
  /** Ligne sur la conservation ; absente : « Photos et e-mail conservés 90 jours, puis effacés. », vide : aucune */
  conservation?: string;
}

const CONSERVATION = "Photos et e-mail conservés 90 jours, puis effacés.";

export interface MailPret {
  sujet: string;
  html: string;
  texte: string;
}

const FUSEAU = "Europe/Paris";
const jourMois = (d: Date) => new Intl.DateTimeFormat("fr-FR", { timeZone: FUSEAU, day: "numeric", month: "long" }).format(d);
const jourMoisAn = (d: Date) => new Intl.DateTimeFormat("fr-FR", { timeZone: FUSEAU, day: "numeric", month: "long", year: "numeric" }).format(d);
const heure = (d: Date) => new Intl.DateTimeFormat("fr-FR", { timeZone: FUSEAU, hour: "2-digit", minute: "2-digit" }).format(d).replace(/\s?h\s?/, ":");
const court = (d: Date) => new Intl.DateTimeFormat("fr-FR", { timeZone: FUSEAU, day: "2-digit", month: "2-digit", year: "2-digit" }).format(d).replace(/\//g, ".");
export const euros = (v: number) => new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(v).replace(/ /g, " ");

/** Échappement HTML de tout ce qui vient de la base (nom du lieu, prénom…). */
export const h = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** « La Ruche, Trégueux » */
export const lieuEtVille = (lieu: string, ville: string) => (ville ? `${lieu}, ${ville}` : lieu);

/** Raison du pied des mails liés à une séance. */
export const raisonSeance = (lieu: string, ville: string, date: Date) =>
  `Tu reçois ce mail parce que tu as demandé ta photo sur une borne Selfizee à ${lieuEtVille(lieu, ville)}, le ${jourMoisAn(date)}.`;

const ARIAL = "font-family:Arial,Helvetica,sans-serif;";
const NOIR = "font-family:'Arial Black',Arial,Helvetica,sans-serif;font-weight:900;";

function gabarit(preEntete: string, lignes: string, pied: Pied): string {
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Selfizee</title></head>
<body style="margin:0;padding:0;background:#0f0918;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#0f0918;">${h(preEntete)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#0f0918;">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background:#0f0918;color:#f7f1ff;${ARIAL}">
  <tr><td align="center" style="padding:0 0 26px;"><img src="${h(pied.logo)}" width="200" height="38" alt="Selfizee" style="display:block;border:0;"></td></tr>
${lignes}
  <tr><td align="center" style="padding:26px 0 0;border-top:1px solid #2a1f3d;${ARIAL}font-size:12px;line-height:1.6;color:#9d8fb8;">
    <img src="${h(pied.logo)}" width="90" height="17" alt="Selfizee" style="display:inline-block;border:0;opacity:.7;"><br>
    Selfizee SAS · photobooth · contact@selfizee.fr<br>
    ${h(pied.raison)}<br>
    ${pied.conservation === "" ? "" : `${h(pied.conservation ?? CONSERVATION)} `}<a href="${h(pied.viePrivee)}" style="color:#9d8fb8;">Vie privée</a>${pied.oubli ? ` · <a href="${h(pied.oubli)}" style="color:#9d8fb8;">Supprimer mes photos</a>` : ""}
  </td></tr>
</table>
</td></tr>
</table>
</body></html>`;
}

const titre = (html: string, bas = 8) =>
  `  <tr><td align="center" style="padding:0 0 ${bas}px;${NOIR}font-size:36px;line-height:1.08;text-transform:uppercase;color:#ffe14d;text-shadow:4px 4px 0 #ff3da8;">${html}</td></tr>`;
const ligne = (html: string, style: string) => `  <tr><td align="center" style="${style}">${html}</td></tr>`;

function bouton(lien: string, libelle: string, jaune = false): string {
  const fond = jaune ? "#ffe14d" : "#1b1300";
  const bord = jaune ? "#b89a00" : "#000";
  const couleur = jaune ? "#1b1300" : "#ffe14d";
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td align="center" bgcolor="${fond}" style="border-radius:999px;border-bottom:4px solid ${bord};"><a href="${h(lien)}" style="display:block;padding:14px 28px;${ARIAL}font-weight:bold;font-size:14px;color:${couleur};text-decoration:none;text-transform:uppercase;letter-spacing:.3px;">${h(libelle)}</a></td></tr></table>`;
}

function bloc(contenu: string, fond: string): string {
  return `  <tr><td style="padding:0 0 18px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="${fond}" style="padding:26px 22px;border-radius:14px;">
${contenu}
    </td></tr></table>
  </td></tr>`;
}

/** Trois petits tirages côte à côte (la maquette les fait pivoter en CSS, ignoré par les clients mail). */
function eventail(images: string[], largeur: number): string {
  const cases = images
    .slice(0, 3)
    .map(
      (src) =>
        `<td style="padding:0 4px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#ffffff" style="padding:4px 4px 12px;"><img src="${h(src)}" width="${largeur}" alt="" style="display:block;border:0;width:${largeur}px;height:auto;"></td></tr></table></td>`
    )
    .join("");
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr>${cases}</tr></table>`;
}

// ─── Mail 1 : livraison (§ 6.1) ───

export interface DonneesLivraison {
  lieu: string;
  ville: string;
  date: Date;
  /** Page souvenir de la séance */
  page: string;
  /** Code de séance imprimé ; absent : ni bloc de réimpression ni rappel du code (§ 11) */
  codeSeance?: string;
  /** Aperçu hébergé de la photo (500 px), distinct de la pièce jointe */
  apercu?: string;
  /** Lien (suivi) vers l'avis Google ; absent : pas de bloc avis */
  avis?: string;
  instagram: string;
  /** Page Facebook (celle de Selfizee pour l'instant : retour du 04/12, TikTok retiré du mail) */
  facebook: string;
  /** Texte du bloc partage (@selfizee par défaut) */
  hashtag: string;
  avecGif: boolean;
  /** Sujet et message (texte riche) propres à l'événement (fiche événement › À la borne) ; absents : le texte habituel. `{{lieu}}` = nom du lieu */
  sujet?: string | null;
  message?: string | null;
  pied: Pied;
}

/** `{{lieu}}` d'un texte saisi sur la fiche événement → le nom du lieu. */
const avecLieu = (texte: string, lieu: string) => texte.replace(/\{\{\s*lieu\s*\}\}/gi, () => lieu);

/**
 * Message saisi sur la fiche événement (texte riche : gras, italique, souligné, listes) → HTML du mail : balises
 * nettoyées, `{{lieu}}` remplacé, marges en ligne pour les clients mail. Null s'il est vide.
 */
function messageEnHtml(message: string, lieu: string): string | null {
  const propre = nettoyerTexteRiche(message);
  if (!propre) return null;
  return avecLieu(propre, h(lieu))
    .replace(/<(p|div)>/g, '<$1 style="margin:0 0 10px;">')
    .replace(/<(ul|ol)>/g, '<$1 style="margin:0 0 10px;padding:0 0 0 22px;text-align:left;">');
}

export function mailLivraison(d: DonneesLivraison): MailPret {
  const lieu = h(d.lieu);
  const code = d.codeSeance ? h(d.codeSeance) : null;
  const pj = d.avecGif ? "Ta photo et ton GIF sont en pièces jointes. Mets-les partout." : "Ta photo est en pièce jointe. Mets-la partout.";
  // Une séance, une photo : tout au singulier (retour du 04/12 : « Tes photos… » ne collait pas)
  const reste = d.avecGif ? "Ta photo et ton GIF restent" : "Ta photo reste";
  const message = d.message ? messageEnHtml(d.message, d.lieu) : null;
  const sujet = d.sujet?.trim() ? avecLieu(d.sujet.trim(), d.lieu).replace(/[\r\n]+/g, " ") : null;
  const lignes = [
    titre("Ta photo<br>est là."),
    ligne(`${h(lieuEtVille(d.lieu, d.ville))} · ${jourMois(d.date)} · ${heure(d.date)}`, `padding:0 0 24px;${ARIAL}font-size:16px;line-height:1.4;color:#f7f1ff;`),
    d.apercu
      ? `  <tr><td align="center" style="padding:16px 0 26px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="270" style="box-shadow:10px 10px 0 #ff3da8;"><tr><td bgcolor="#ffffff" style="padding:10px 10px 12px;">
      <a href="${h(d.page)}" style="display:block;text-decoration:none;"><img src="${h(d.apercu)}" width="250" alt="Ta photo" style="display:block;border:0;width:250px;height:auto;"></a>
      <div style="padding-top:10px;${ARIAL}font-size:10px;letter-spacing:1px;color:#1b1300;text-transform:uppercase;text-align:center;">Selfizee × ${lieu} · ${court(d.date)}</div>
    </td></tr></table>
  </td></tr>`
      : "",
    message ? ligne(message, `padding:0 0 12px;${ARIAL}font-size:15px;line-height:1.55;color:#f7f1ff;`) : "",
    ligne(pj, `padding:0 0 6px;${ARIAL}font-size:15px;font-weight:bold;color:#f7f1ff;`),
    ligne(
      `${reste} 90 jours sur <a href="${h(d.page)}" style="color:#ffe14d;font-weight:bold;">ta page</a>.` +
        (code ? `<br>Ton code, si tu n'as plus le lien : <b style="color:#f7f1ff;font-family:'Courier New',monospace;letter-spacing:3px;font-size:16px;">${code}</b>` : ""),
      `padding:0 0 34px;${ARIAL}font-size:13px;line-height:1.6;color:#cbbfe0;`
    ),
    code
      ? bloc(
          `${d.apercu ? `      <div style="padding:0 0 14px;">${eventail([d.apercu, d.apercu, d.apercu], 72)}</div>\n` : ""}      <div style="${NOIR}font-size:17px;line-height:1.2;text-transform:uppercase;color:#f7f1ff;">Réimprime ta photo<br>pour un pote</div>
      <div style="padding:10px 0 4px;${ARIAL}font-size:14px;line-height:1.55;color:#cbbfe0;">Elle est trop bien pour rester seule : un tirage de plus pour chacun. Sur l'écran d'accueil de la borne, appuie sur <b style="color:#f7f1ff;">Réimprimer</b> et tape ton code <b style="color:#f7f1ff;font-family:'Courier New',monospace;letter-spacing:2px;">${code}</b>.</div>`,
          "#2b1d44"
        )
      : "",
    d.avis
      ? bloc(
          `      <div style="${NOIR}font-size:17px;line-height:1.2;text-transform:uppercase;color:#1b1300;">Tu as aimé ta soirée<br>à ${lieu} ?</div>
      <div style="padding:10px 0 2px;font-size:26px;letter-spacing:4px;color:#e0a800;line-height:1;">★★★★★</div>
      <div style="padding:10px 0 18px;${ARIAL}font-size:14px;line-height:1.55;color:#4a3f1a;">Dis-le avec un avis Google : ça fait du bien au lieu, et c'est grâce à lui que la borne est là.</div>
      ${bouton(d.avis, "Je laisse mon avis")}`,
          "#fdf4cf"
        )
      : "",
    bloc(
      `      <div style="${NOIR}font-size:17px;line-height:1.2;text-transform:uppercase;color:#1b1300;">Partage ta photo</div>
      <div style="padding:10px 0 18px;${ARIAL}font-size:14px;line-height:1.55;color:#4a3f1a;">En story ou en post, taggue <b>${h(d.hashtag)}</b> et le lieu : on repartage les plus belles.</div>
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td bgcolor="#1b1300" style="border-radius:999px;"><a href="${h(d.instagram)}" style="display:block;padding:10px 20px;${ARIAL}font-weight:bold;font-size:13px;color:#ffe14d;text-decoration:none;">Instagram</a></td><td width="10"></td><td bgcolor="#1b1300" style="border-radius:999px;"><a href="${h(d.facebook)}" style="display:block;padding:10px 20px;${ARIAL}font-weight:bold;font-size:13px;color:#ffe14d;text-decoration:none;">Facebook</a></td></tr></table>`,
      "#fdf4cf"
    ),
    ligne(
      `Un mot sur la borne, un souci avec ta photo ? <a href="mailto:contact@selfizee.fr?subject=${encodeURIComponent(`Ma photo à ${d.lieu}`)}" style="color:#ffe14d;font-weight:bold;">Dis-nous tout</a>, ça prend une minute.`,
      `padding:10px 0 30px;${ARIAL}font-size:13px;line-height:1.5;color:#cbbfe0;`
    ),
  ];
  const texte = [
    "TES PHOTOS SONT LÀ.",
    `${lieuEtVille(d.lieu, d.ville)} · ${jourMois(d.date)} · ${heure(d.date)}`,
    "",
    ...(message ? [versTexte(message), ""] : []),
    d.avecGif ? "Ta photo et ton GIF sont en pièces jointes." : "Ta photo est en pièce jointe.",
    `${reste} 90 jours sur ta page : ${d.page}`,
    ...(d.codeSeance ? [`Ton code, si tu n'as plus le lien : ${d.codeSeance}`, "", `Réimprime ta photo pour un pote : sur l'écran d'accueil de la borne, appuie sur Réimprimer et tape ton code ${d.codeSeance}.`] : []),
    ...(d.avis ? ["", `Tu as aimé ta soirée à ${d.lieu} ? Laisse un avis Google : ${d.avis}`] : []),
    "",
    `Partage ta photo : taggue ${d.hashtag} et le lieu. Instagram : ${d.instagram} · Facebook : ${d.facebook}`,
    "",
    ...piedTexte(d.pied),
  ].join("\n");
  return {
    sujet: sujet ?? `Ta photo de ${d.lieu} est là`,
    html: gabarit(
      d.avecGif ? "Ta photo et ton GIF en pièces jointes, et sur ta page pendant 90 jours." : "Ta photo en pièce jointe, et sur ta page pendant 90 jours.",
      lignes.filter(Boolean).join("\n"),
      d.pied
    ),
    texte,
  };
}

// ─── Mail 2 : code gagné (§ 6.2) ───

export interface DonneesCode {
  lot: LotGagne;
  code: string;
  /** Trois photos d'exemple hébergées (éventail) */
  illustrations: string[];
  pied: Pied;
}

const GAINS: Record<LotGagne, { sujet: string; ticket: string; fin: string }> = {
  free: { sujet: "Gagné : ta prochaine photo est offerte", ticket: "Ta prochaine photo<br>est offerte", fin: "zéro euro, grand sourire" },
  pct50: { sujet: "Gagné : -50 % sur ta prochaine photo", ticket: "-50 % sur ta<br>prochaine photo", fin: "moitié prix, double sourire" },
  pct30: { sujet: "Gagné : -30 % sur ta prochaine photo", ticket: "-30 % sur ta<br>prochaine photo", fin: "-30 % sur ton tirage" },
};

export function mailCode(d: DonneesCode): MailPret {
  const g = GAINS[d.lot];
  const lignes = [
    titre("Gagné."),
    ligne("Ta carte à gratter a parlé : la prochaine, c'est pour nous.", `padding:0 0 18px;${ARIAL}font-size:16px;line-height:1.4;color:#f7f1ff;`),
    d.illustrations.length ? `  <tr><td align="center" style="padding:0 0 22px;">${eventail(d.illustrations, 84)}</td></tr>` : "",
    `  <tr><td style="padding:28px 20px 26px;background:#fdf4cf;border-radius:14px;" bgcolor="#fdf4cf" align="center">
    <div style="${NOIR}font-size:22px;line-height:1.15;text-transform:uppercase;color:#1b1300;">${g.ticket}</div>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin-top:16px;"><tr><td bgcolor="#1b1300" style="border-radius:12px;padding:12px 22px;font-family:'Courier New',monospace;font-weight:bold;font-size:28px;letter-spacing:5px;color:#ffe14d;">${h(d.code)}</td></tr></table>
    <div style="padding:14px 0 0;${ARIAL}font-size:12px;line-height:1.5;color:#4a3f1a;">Code unique · 1 photo · valable 30 jours<br>sur toutes les bornes Selfizee des lieux partenaires</div>
  </td></tr>`,
    ligne(`À la borne, fais ta photo et tape ce code au moment de payer : <b>${g.fin}</b>.`, `padding:26px 0 30px;${ARIAL}font-size:15px;line-height:1.5;color:#f7f1ff;`),
  ];
  const texte = [
    "GAGNÉ.",
    "Ta carte à gratter a parlé : la prochaine, c'est pour nous.",
    "",
    `${g.ticket.replace("<br>", " ").toUpperCase()} : ${d.code}`,
    "Code unique · 1 photo · valable 30 jours sur toutes les bornes Selfizee des lieux partenaires.",
    `À la borne, fais ta photo et tape ce code au moment de payer : ${g.fin}.`,
    "",
    ...piedTexte(d.pied),
  ].join("\n");
  return { sujet: g.sujet, html: gabarit(`Ton code : ${d.code}`, lignes.filter(Boolean).join("\n"), d.pied), texte };
}

// ─── Mail 3 : lien « Toutes tes photos » (§ 6.3) ───

export interface DonneesToutes {
  nombre: number;
  lieux: string[];
  lien: string;
  pied: Pied;
}

/** « La Ruche », « La Ruche et Le QG », « A, B et C » */
const enumerer = (l: string[]) => (l.length <= 1 ? (l[0] ?? "") : `${l.slice(0, -1).join(", ")} et ${l.at(-1)}`);

export function mailToutes(d: DonneesToutes): MailPret {
  const photos = `${d.nombre} photo${d.nombre > 1 ? "s" : ""} sur 90 jours${d.lieux.length ? `, à ${enumerer(d.lieux)}` : ""}.`;
  const lignes = [
    titre("Toutes<br>tes photos."),
    ligne(`${h(photos)}<br>Le lien est valable 24 h.`, `padding:0 0 24px;${ARIAL}font-size:16px;line-height:1.5;color:#f7f1ff;`),
    `  <tr><td align="center" style="padding:0 0 30px;">${bouton(d.lien, "Voir toutes mes photos", true)}</td></tr>`,
  ];
  const texte = ["TOUTES TES PHOTOS.", photos, "Le lien est valable 24 h :", d.lien, "", ...piedTexte(d.pied)].join("\n");
  return { sujet: "Toutes tes photos Selfizee", html: gabarit("Le lien est valable 24 h.", lignes.join("\n"), d.pied), texte };
}

// ─── Photo introuvable (§ 4.1) ───

export interface DonneesIntrouvable {
  lieu: string;
  ville: string;
  date: Date;
  page: string;
  pied: Pied;
}

export function mailIntrouvable(d: DonneesIntrouvable): MailPret {
  const ou = lieuEtVille(d.lieu, d.ville);
  const corps = `Tu as demandé ta photo à ${ou}, le ${jourMoisAn(d.date)}, mais la borne ne nous l'a pas encore envoyée.`;
  const lignes = [
    titre("On cherche<br>ta photo.", 16),
    ligne(h(corps), `padding:0 0 14px;${ARIAL}font-size:16px;line-height:1.5;color:#f7f1ff;`),
    ligne(
      `Écris-nous à <a href="mailto:contact@selfizee.fr" style="color:#ffe14d;font-weight:bold;">contact@selfizee.fr</a> avec le code imprimé sur ton tirage : on la retrouve. Si elle arrive entre-temps, elle part toute seule vers cette adresse.`,
      `padding:0 0 30px;${ARIAL}font-size:14px;line-height:1.55;color:#cbbfe0;`
    ),
  ];
  const texte = [
    "ON CHERCHE TA PHOTO.",
    corps,
    "Écris-nous à contact@selfizee.fr avec le code imprimé sur ton tirage : on la retrouve. Si elle arrive entre-temps, elle part toute seule vers cette adresse.",
    "",
    ...piedTexte(d.pied),
  ].join("\n");
  return { sujet: "On n'a pas retrouvé ta photo", html: gabarit("La borne ne nous l'a pas encore envoyée.", lignes.join("\n"), d.pied), texte };
}

// ─── Galerie client (galerie.selfizee.fr) : envoyée depuis la Régie à l'organisateur de l'événement ───

export interface DonneesGalerie {
  /** Nom de l'événement */
  titre: string;
  /** Message saisi dans la Régie, en texte (les retours à la ligne sont gardés) */
  message: string;
  lien: string;
  /** Code d'accès affiché (K7PX-2M9Q) */
  code: string;
  /** Dernier jour de disponibilité (AAAA-MM-JJ) ; absent : pas de date annoncée */
  finLe?: string;
  pied: Pied;
}

/** Objet du mail de la galerie (repris par l'aperçu de la Régie). */
export const sujetGalerie = (titre: string) => `Vos photos : ${titre}`;

/** Message proposé dans la Régie, modifiable avant l'envoi. */
export const messageGalerie = (titre: string) =>
  `Bonjour,\n\nLes photos et vidéos de « ${titre} » sont en ligne. Vous pouvez les regarder, les télécharger et les partager avec vos invités.\n\nBonne découverte !`;

export function mailGalerie(d: DonneesGalerie): MailPret {
  const fin = d.finLe ? `Disponible jusqu'au ${jourMoisAn(new Date(`${d.finLe}T12:00:00Z`))}.` : null;
  const paragraphes = d.message.trim().split(/\n{2,}/).map((p) => h(p.trim()).replace(/\n/g, "<br>"));
  const lignes = [
    titre("Vos photos<br>sont en ligne.", 22),
    ...paragraphes.map((p) => ligne(p, `padding:0 0 14px;${ARIAL}font-size:16px;line-height:1.55;color:#f7f1ff;text-align:left;`)),
    `  <tr><td align="center" style="padding:12px 0 22px;">${bouton(d.lien, "Voir la galerie", true)}</td></tr>`,
    bloc(
      `      <div style="${ARIAL}font-size:13px;line-height:1.5;color:#cbbfe0;">Code d'accès, si on vous le demande</div>
      <div style="${NOIR}font-size:26px;letter-spacing:3px;color:#ffe14d;padding-top:6px;">${h(d.code)}</div>${fin ? `
      <div style="${ARIAL}font-size:13px;line-height:1.5;color:#cbbfe0;padding-top:10px;">${h(fin)}</div>` : ""}`,
      "#2b1d44"
    ),
  ];
  const texte = [
    "VOS PHOTOS SONT EN LIGNE.",
    d.message.trim(),
    "",
    `Voir la galerie : ${d.lien}`,
    `Code d'accès, si on vous le demande : ${d.code}`,
    ...(fin ? [fin] : []),
    "",
    ...piedTexte(d.pied),
  ].join("\n");
  return { sujet: sujetGalerie(d.titre), html: gabarit(`Toutes les photos de « ${d.titre} » sont en ligne.`, lignes.join("\n"), d.pied), texte };
}

function piedTexte(p: Pied): string[] {
  return [
    "—",
    "Selfizee SAS · photobooth · contact@selfizee.fr",
    p.raison,
    ...(p.conservation === "" ? [] : [p.conservation ?? CONSERVATION]),
    `Vie privée : ${p.viePrivee}`,
    ...(p.oubli ? [`Supprimer mes photos : ${p.oubli}`] : []),
  ];
}
