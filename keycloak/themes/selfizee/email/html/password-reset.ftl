<#import "template.ftl" as layout>
<#assign prenom = (user.firstName)!"">
<@layout.carte
  titre="Nouveau mot de passe"
  paragraphes=[
    (prenom?has_content)?then("Bonjour " + prenom + ",", "Bonjour,"),
    "Vous avez demandé à changer le mot de passe de votre espace client Selfizee. Cliquez sur le bouton pour en choisir un nouveau."
  ]
  bouton="Choisir un nouveau mot de passe"
  lien=link
  note="Ce lien est valable " + linkExpirationFormatter(linkExpiration) + ". Vous n'êtes pas à l'origine de cette demande ? Ignorez cet e-mail : votre mot de passe ne change pas." />
