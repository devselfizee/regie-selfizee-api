<#import "template.ftl" as layout>
<#assign prenom = (user.firstName)!"">
<@layout.carte
  titre="Confirmez votre adresse e-mail"
  paragraphes=[
    (prenom?has_content)?then("Bonjour " + prenom + ",", "Bonjour,"),
    "Un dernier clic pour confirmer que cette adresse est bien la vôtre, et votre espace client Selfizee est prêt."
  ]
  bouton="Confirmer mon adresse"
  lien=link
  note="Ce lien est valable " + linkExpirationFormatter(linkExpiration) + "." />
