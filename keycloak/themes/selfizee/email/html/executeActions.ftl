<#import "template.ftl" as layout>
<#-- Invitation d'un client (la Régie demande « choisir son mot de passe » et « confirmer son adresse ») -->
<#assign prenom = (user.firstName)!"">
<@layout.carte
  titre="Bienvenue dans votre espace client Selfizee"
  paragraphes=[
    (prenom?has_content)?then("Bonjour " + prenom + ",", "Bonjour,"),
    "Votre espace client Selfizee est prêt. Vous y retrouvez en un coup d'œil ce qui se passe sur les bornes photo de vos établissements : chiffre d'affaires, photos de vos soirées, configuration de vos événements, selon les accès qui vous sont ouverts.",
    "Il ne vous reste qu'à choisir votre mot de passe."
  ]
  bouton="Activer mon espace client"
  lien=link
  note="Ce lien est valable " + linkExpirationFormatter(linkExpiration) + ". Ensuite, vous vous connecterez avec votre adresse e-mail et ce mot de passe." />
