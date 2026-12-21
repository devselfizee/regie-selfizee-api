import { Prisma, type AssistanceConversation } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { notifierAlertes } from "../alertes/notifications.js";
import { dernieresSeances, ficheSeance, seancesVers, type FicheSeance, type PerimetreSeances } from "./ficheSeance.js";
import { ecrireJeton } from "./jeton.js";
import { rediger, texteLibreActif } from "./modele.js";
import { casPhoto, extraireContact, motifAutomatique, reponse, statutInvite, type Bouton, type StatutInvite } from "./reponses.js";

// Conversations de la page d'assistance (étape 3, 17/12/2026) : l'invité touche un bouton, le serveur relit la fiche
// de sa séance et répond. Une personne est prévenue par une alerte de la Régie quand l'invité le demande, ou toute
// seule quand la fiche le demande (payé et tirage sans doute pas sorti, ou rien de sûr).

/** Messages de l'invité par conversation */
export const MAX_MESSAGES = 40;
/** La recherche par borne et heure ne remonte pas plus loin */
const RECHERCHE_JOURS = 7;
const RECHERCHE_MARGE_MIN = 20;
const RECHERCHE_MAX = 6;
/** « Les dernières séances de la borne » : celles des douze dernières heures (une soirée) */
const DERNIERES_HEURES = 12;
/** Alertes « demande d'un invité » par borne et par heure : au-delà, la conversation est gardée sans nouvelle alerte */
export const MAX_ALERTES_HEURE = 10;
/** Échanges en texte libre repassés au modèle à chaque question */
const HISTORIQUE_LIBRE = 12;
/** Questions en texte libre par jour, toutes bornes confondues : un plafond de dépense (ASSISTANCE_MODELE_MAX_JOUR) */
const maxQuestionsJour = () => {
  const n = Number(process.env.ASSISTANCE_MODELE_MAX_JOUR);
  return Number.isInteger(n) && n >= 0 ? n : 500;
};

export class RefusAssistance extends Error {
  constructor(public code: "LIMITE") {
    super(code);
  }
}

/** D'où vient la conversation : le QR code de la séance (elle est sûre), ou la liste des séances de la borne (l'invité a pu se tromper) */
export type Origine = "qr" | "liste";

export interface VueConversation {
  id: string;
  langue: string;
  /** null : conversation d'avant le 21/12/2026 */
  origine: Origine | null;
  seance: {
    /** Code de la séance, à donner à la personne qui reprend le dossier */
    code: string;
    borne: string;
    lieu: string | null;
    /** Heure du paiement (accepté, à défaut tenté) ; sans paiement, début de la séance */
    le: Date | null;
  };
  statut: StatutInvite;
  humainPrevenu: boolean;
  contactLaisse: boolean;
  /** La page propose à l'invité d'écrire sa question (modèle de langage allumé, src/assistance/modele.ts) */
  texteLibre: boolean;
  messages: { id: number; auteur: string; code: string | null; donnees: unknown; texte: string | null; le: Date }[];
}

/**
 * L'heure qu'on donne à la séance : celle du paiement (22/12/2026). C'est l'heure de la notification de la banque sur le
 * téléphone de l'invité, et celle que l'équipe lit dans la liste des ventes ; le début de la séance tombe quelques
 * minutes plus tôt, et en soirée ces minutes séparent plusieurs séances. Le dernier paiement accepté, à défaut la
 * dernière tentative ; sans aucun passage au terminal, le début de la séance.
 */
function heureSeance(f: FicheSeance): Date | null {
  const passages = f.paiement.paiements.filter((p) => p.statut !== "REMBOURSEE");
  const retenu = passages.filter((p) => p.statut === "ACCEPTEE").at(-1) ?? passages.at(-1);
  return retenu?.le ?? f.seance.debut;
}
const euros = (cents: number) => `${(cents / 100).toFixed(2).replace(".", ",")} €`;

/** Le lieu de la séance ; tant que la borne n'a rien envoyé, celui de la conversation (où la borne était à l'ouverture). */
async function enseigne(c: AssistanceConversation, f: FicheSeance): Promise<string | null> {
  if (f.seance.lieu) return f.seance.lieu.enseigne;
  if (!c.lieuId) return null;
  return (await prisma.lieu.findUnique({ where: { id: c.lieuId }, select: { enseigne: true } }))?.enseigne ?? null;
}

async function vue(c: AssistanceConversation, f: FicheSeance): Promise<VueConversation> {
  const messages = await prisma.assistanceMessage.findMany({ where: { conversationId: c.id }, orderBy: { id: "asc" } });
  return {
    id: c.id,
    langue: c.langue,
    origine: c.origine === "qr" || c.origine === "liste" ? c.origine : null,
    seance: { code: f.seance.code, borne: f.seance.borne, lieu: await enseigne(c, f), le: heureSeance(f) },
    statut: statutInvite(f),
    humainPrevenu: !!c.humainPrevenuLe,
    contactLaisse: !!c.contact,
    texteLibre: texteLibreActif(),
    messages: messages.map((m) => ({ id: m.id, auteur: m.auteur, code: m.code, donnees: m.donnees, texte: m.texte, le: m.createdAt })),
  };
}

type Motif = "demande" | "geste_a_prevoir" | "a_verifier";

const PHRASES: Record<Motif, (f: FicheSeance) => string> = {
  demande: () => "un invité demande à parler à quelqu'un",
  geste_a_prevoir: (f) => `un invité a payé ${euros(f.paiement.montantDebiteCents)} et son tirage n'est sans doute pas sorti`,
  a_verifier: () => "un invité demande s'il a été débité et la Régie ne peut pas conclure seule",
};

/** L'état du paiement, dit à l'équipe */
const ETATS: Record<FicheSeance["paiement"]["verdict"], (f: FicheSeance) => string> = {
  debite: (f) => `débité de ${euros(f.paiement.montantDebiteCents)}`,
  non_debite: () => "non débité",
  rembourse: () => "remboursé",
  incertain: () => "débit incertain",
  inconnu: () => "rien reçu de la borne pour cette séance",
};

const A_VERIFIER = ". Séance choisie par l'invité dans une liste : vérifier que c'est bien la sienne.";

/**
 * Prévient une personne : une alerte de la Régie par séance et par raison (la demande de l'invité, ou la fiche), envoyée
 * par le circuit des alertes. Une alerte automatique n'est pas levée si la séance en a déjà une. Le contact de l'invité
 * n'est jamais écrit dans l'alerte : il se lit dans la conversation.
 */
async function prevenir(c: AssistanceConversation, f: FicheSeance, motif: Motif, maintenant: Date): Promise<AssistanceConversation> {
  const prefixe = `ASSISTANCE_INVITE:${c.seance}:`;
  const cle = `${prefixe}${motif === "demande" ? "demande" : "fiche"}`;
  let alerte = await prisma.alerte.findFirst({ where: { cleDedup: motif === "demande" ? cle : { startsWith: prefixe } } });
  const recentes = alerte
    ? 0
    : await prisma.alerte.count({ where: { type: "ASSISTANCE_INVITE", borneId: c.borneId, detecteeLe: { gt: new Date(maintenant.getTime() - 3_600_000) } } });
  if (!alerte && recentes < MAX_ALERTES_HEURE) {
    const lieu = await enseigne(c, f);
    const ou = `${f.seance.borne}${lieu ? ` (${lieu})` : ""}`;
    try {
      alerte = await prisma.alerte.create({
        data: {
          type: "ASSISTANCE_INVITE",
          niveau: "WARNING",
          lieuId: c.lieuId,
          borneId: c.borneId,
          detecteeLe: maintenant,
          cleDedup: cle,
          // Séance choisie dans la liste de la borne : plusieurs se ressemblent (même minute, même prix), l'invité a pu
          // ouvrir celle d'un autre. L'équipe doit le savoir avant de faire un geste.
          message: `${ou} : ${PHRASES[motif](f)} (séance ${c.seance}, ${ETATS[f.paiement.verdict](f)})${c.origine === "liste" ? A_VERIFIER : ""}`,
          valeurs: { conversationId: c.id, seance: c.seance, motif, verdict: f.paiement.verdict, suite: f.suite.code, origine: c.origine } as Prisma.InputJsonValue,
        },
      });
      // L'envoi ne doit jamais faire échouer la réponse à l'invité
      await notifierAlertes([alerte]).catch((err) => console.error("Assistance : notification de l'alerte :", err));
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
      alerte = await prisma.alerte.findUnique({ where: { cleDedup: cle } });
    }
  }
  return prisma.assistanceConversation.update({
    where: { id: c.id },
    data: {
      humainPrevenuLe: c.humainPrevenuLe ?? maintenant,
      humainMotif: motif === "demande" ? "demande" : (c.humainMotif ?? motif),
      alerteId: alerte?.id ?? c.alerteId,
    },
  });
}

/** Ce que la page dit d'une borne (autocollant) : son lieu du moment. null : borne inconnue. */
export async function borneInvite(identifiant: string, maintenant = new Date()) {
  const b = await prisma.borne.findFirst({
    where: { identifiant, supprimeLe: null },
    select: {
      identifiant: true,
      affectations: {
        where: { debut: { lte: maintenant }, OR: [{ fin: null }, { fin: { gt: maintenant } }], lieu: { supprimeLe: null } },
        take: 1,
        select: { lieu: { select: { enseigne: true } } },
      },
    },
  });
  return b && { borne: b.identifiant, lieu: b.affectations[0]?.lieu.enseigne ?? null };
}

/** Ouvre une conversation sur une séance. null : séance d'une borne inconnue. */
export async function ouvrir(seance: string, langue: string, origine: Origine, maintenant = new Date()): Promise<VueConversation | null> {
  const f = await ficheSeance(seance, null, maintenant);
  if (!f) return null;
  const borne = await prisma.borne.findFirst({
    where: { identifiant: f.seance.borne, supprimeLe: null },
    select: {
      id: true,
      affectations: {
        where: { debut: { lte: maintenant }, OR: [{ fin: null }, { fin: { gt: maintenant } }], lieu: { supprimeLe: null } },
        take: 1,
        select: { lieuId: true },
      },
    },
  });
  // Rien reçu de la borne pour cette séance : le lieu est celui où elle est installée en ce moment
  const lieuId = f.seance.lieu?.id ?? borne?.affectations[0]?.lieuId ?? null;
  let c = await prisma.assistanceConversation.create({
    data: { seance: f.seance.identifiant, borneId: borne?.id ?? null, lieuId, langue, origine },
  });
  const auto = motifAutomatique(statutInvite(f));
  if (auto) c = await prevenir(c, f, auto, maintenant);
  return vue(c, f);
}

const lisible = (id: string) => prisma.assistanceConversation.findFirst({ where: { id, purgeeLe: null } });

/** La conversation avec le statut de la séance relu à l'instant. null : inconnue ou purgée. */
export async function lire(id: string, maintenant = new Date()): Promise<VueConversation | null> {
  const c = await lisible(id);
  const f = c && (await ficheSeance(c.seance, null, maintenant));
  return c && f ? vue(c, f) : null;
}

/**
 * L'invité touche un bouton : son message et la réponse sont enregistrés. null : conversation inconnue ou purgée.
 *
 * « Parler à quelqu'un » se fait en deux temps (21/12/2026). Le bouton seul ne prévient personne : la réponse demande à
 * l'invité d'écrire son message. C'est ce message (bouton humain avec un texte ou un contact, enregistré sous le code
 * « equipe ») qui lève l'alerte : une alerte sans message ni contact ne donnait rien à faire à l'équipe, et l'invité
 * lisait « une personne est prévenue » avant d'avoir rien envoyé.
 */
export async function repondre(
  id: string,
  m: { bouton: Bouton; contact?: string; texte?: string },
  maintenant = new Date()
): Promise<VueConversation | null> {
  let c = await lisible(id);
  const f = c && (await ficheSeance(c.seance, null, maintenant));
  if (!c || !f) return null;
  if ((await prisma.assistanceMessage.count({ where: { conversationId: id, auteur: "invite" } })) >= MAX_MESSAGES) throw new RefusAssistance("LIMITE");

  const pourEquipe = m.bouton === "humain" && !!(m.contact || m.texte);
  await prisma.assistanceMessage.create({ data: { conversationId: id, auteur: "invite", code: pourEquipe ? "equipe" : m.bouton, texte: pourEquipe ? (m.texte ?? null) : null } });
  const statut = statutInvite(f);
  if (pourEquipe) {
    // Dans le chat, l'invité écrit son contact au fil de son message : on le range à part, comme celui du formulaire
    const contact = m.contact ?? (m.texte ? extraireContact(m.texte) : null);
    if (contact) c = await prisma.assistanceConversation.update({ where: { id }, data: { contact } });
    c = await prevenir(c, f, "demande", maintenant);
  } else {
    // La fiche a pu changer depuis l'ouverture (vente arrivée entre-temps)
    const auto = motifAutomatique(statut);
    if (auto && !c.humainPrevenuLe) c = await prevenir(c, f, auto, maintenant);
  }
  const r = reponse(m.bouton, statut, !!c.contact, pourEquipe, !!c.humainPrevenuLe);
  await prisma.assistanceMessage.create({ data: { conversationId: id, auteur: "assistant", code: r.code, donnees: r.donnees as unknown as Prisma.InputJsonValue } });
  return vue(c, f);
}

/**
 * L'invité écrit sa question : un modèle la lit avec le constat de la fiche et rédige la réponse (src/assistance/modele.ts).
 * Le modèle ne décide ni du débit ni d'un geste ; il peut seulement demander qu'une personne soit prévenue, comme le
 * bouton « Parler à quelqu'un ». Sans réponse du modèle (panne, plafond du jour), la page renvoie aux boutons.
 * null : conversation inconnue ou purgée.
 */
export async function demander(id: string, question: string, maintenant = new Date()): Promise<VueConversation | null> {
  let c = await lisible(id);
  const f = c && (await ficheSeance(c.seance, null, maintenant));
  if (!c || !f) return null;
  if ((await prisma.assistanceMessage.count({ where: { conversationId: id, auteur: "invite" } })) >= MAX_MESSAGES) throw new RefusAssistance("LIMITE");

  const avant = await prisma.assistanceMessage.findMany({
    where: { conversationId: id, code: "libre", texte: { not: null } },
    orderBy: { id: "desc" },
    take: HISTORIQUE_LIBRE,
    select: { auteur: true, texte: true },
  });
  await prisma.assistanceMessage.create({ data: { conversationId: id, auteur: "invite", code: "libre", texte: question } });

  // La fiche a pu changer depuis l'ouverture (vente arrivée entre-temps)
  const statut = statutInvite(f);
  const auto = motifAutomatique(statut);
  if (auto && !c.humainPrevenuLe) c = await prevenir(c, f, auto, maintenant);

  const duJour = await prisma.assistanceMessage.count({ where: { auteur: "assistant", code: "libre", createdAt: { gt: new Date(maintenant.getTime() - 86_400_000) } } });
  const r =
    duJour >= maxQuestionsJour()
      ? null
      : await rediger({
          langue: c.langue,
          lieu: await enseigne(c, f),
          seanceLe: heureSeance(f),
          maintenant,
          constat: f.resume,
          photo: casPhoto(statut),
          suite: statut.suite,
          equipePrevenue: !!c.humainPrevenuLe,
          contactLaisse: !!c.contact,
          borneMaintenant: { enLigne: f.borne.maintenant.enLigne, imprimanteOk: f.borne.maintenant.imprimanteOk },
          historique: avant.reverse().map((m) => ({ auteur: m.auteur === "invite" ? ("invite" as const) : ("assistant" as const), texte: m.texte! })),
          question,
        });
  if (!r) {
    await prisma.assistanceMessage.create({ data: { conversationId: id, auteur: "assistant", code: "libre_indisponible" } });
    return vue(c, f);
  }
  if (r.prevenirEquipe) c = await prevenir(c, f, "demande", maintenant);
  await prisma.assistanceMessage.create({
    data: { conversationId: id, auteur: "assistant", code: "libre", texte: r.texte, donnees: { equipePrevenue: r.prevenirEquipe } },
  });
  return vue(c, f);
}

/**
 * Sans QR code de séance (autocollant de la borne) : les séances de la borne autour d'une heure, la plus proche
 * d'abord, chacune avec son jeton. `carte` : 4 derniers chiffres, pour ne garder que la sienne. null : borne inconnue.
 */
export async function rechercher(borne: string, vers: Date, carte: string | undefined, maintenant = new Date()) {
  const ecart = maintenant.getTime() - vers.getTime();
  if (ecart > RECHERCHE_JOURS * 86_400_000 || ecart < -RECHERCHE_MARGE_MIN * 60_000) return { seances: [] };
  const r = await seancesVers(borne, vers, { margeMin: RECHERCHE_MARGE_MIN, carte }, null, maintenant);
  if (!r) return null;
  return { seances: r.seances.slice(0, RECHERCHE_MAX).map((f) => trouvee(f, maintenant)) };
}

/**
 * Une séance de la liste : de quoi la reconnaître et le jeton qui ouvre sa conversation. En soirée plusieurs séances se
 * suivent à la minute et au même prix : l'heure et le montant ne suffisent pas, on dit aussi ce qu'elle est devenue
 * (non débitée, impression lancée, tirage sans doute pas sorti…) et le nombre de tirages demandés.
 */
const trouvee = (f: FicheSeance, maintenant: Date) => {
  const statut = statutInvite(f);
  return {
    jeton: ecrireJeton(f.seance.identifiant, undefined, maintenant.getTime()),
    le: heureSeance(f),
    // Ce que l'invité a vu sur le terminal : le montant demandé, payé ou non
    montantCents: f.paiement.paiements.find((p) => p.statut !== "REMBOURSEE")?.montantCents ?? null,
    etat: casPhoto(statut),
    tirages: statut.tirages,
  };
};

/**
 * Les dernières séances de la borne, la plus récente d'abord, chacune avec son jeton : ce que l'écran de l'autocollant
 * montre en arrivant, pour que l'invité n'ait rien à saisir. null : borne inconnue.
 */
export async function dernieres(borne: string, maintenant = new Date()) {
  const fiches = await dernieresSeances(borne, { heures: DERNIERES_HEURES, max: RECHERCHE_MAX }, null, maintenant);
  return fiches && { seances: fiches.map((f) => trouvee(f, maintenant)) };
}

const retentionJours = () => {
  const n = Number(process.env.ASSISTANCE_RETENTION_JOURS);
  return Number.isInteger(n) && n > 0 ? n : 30;
};

/** Après la rétention : messages et contact effacés, la conversation reste comme compteur (séance, lieu, dates). */
export async function purgerAssistance(maintenant = new Date()): Promise<number> {
  const avant = new Date(maintenant.getTime() - retentionJours() * 86_400_000);
  const where = { purgeeLe: null, createdAt: { lt: avant } };
  await prisma.assistanceMessage.deleteMany({ where: { conversation: where } });
  const { count } = await prisma.assistanceConversation.updateMany({ where, data: { contact: null, purgeeLe: maintenant } });
  return count;
}

/** Régie : les conversations récentes des lieux de l'utilisateur, avec leurs messages. */
export async function conversationsRecentes(perimetre: PerimetreSeances, filtres: { lieuId?: number; humain?: boolean; seance?: string }) {
  let lieux: number[] | null = null;
  if (perimetre?.lieuIds) lieux = perimetre.lieuIds;
  else if (perimetre?.commercialId)
    lieux = (await prisma.lieu.findMany({ where: { commercialId: perimetre.commercialId }, select: { id: true } })).map((l) => l.id);
  return prisma.assistanceConversation.findMany({
    where: {
      AND: [
        lieux ? { lieuId: { in: lieux } } : {},
        filtres.lieuId ? { lieuId: filtres.lieuId } : {},
        filtres.humain ? { humainPrevenuLe: { not: null } } : {},
        filtres.seance ? { seance: filtres.seance } : {},
      ],
    },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: { messages: { orderBy: { id: "asc" } } },
  });
}
