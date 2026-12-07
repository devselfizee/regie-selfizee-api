<#-- Mise en page des e-mails Selfizee : bandeau sombre avec le logo, carte blanche, bouton rose, pied de page.
     emailLayout : pour les e-mails de Keycloak qu'on ne réécrit pas (texte déjà mis en forme par Keycloak).
     carte : pour les nôtres (invitation, mot de passe oublié, vérification d'adresse). -->

<#macro cadre>
<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>Selfizee</title>
</head>
<body style="margin:0;padding:0;background:#f4f2f8;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f2f8;">
<tr><td align="center" style="padding:32px 12px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;font-family:Arial,Helvetica,sans-serif;">
    <tr><td align="center" bgcolor="#0f0918" style="background:#0f0918;border-radius:16px 16px 0 0;padding:28px 24px;">
      <img src="${properties.logoUrl}" width="170" height="32" alt="Selfizee" style="display:block;border:0;">
    </td></tr>
    <tr><td bgcolor="#ffffff" style="background:#ffffff;border-radius:0 0 16px 16px;padding:36px 36px 32px;color:#1e1b2e;font-size:15px;line-height:1.6;">
      <#nested>
    </td></tr>
    <tr><td align="center" style="padding:20px 24px 0;color:#8a86a0;font-size:12px;line-height:1.5;">
      Selfizee · les bornes photo de vos soirées<br>
      Cet e-mail vous est envoyé automatiquement, merci de ne pas y répondre.
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>
</#macro>

<#macro emailLayout>
<@cadre>
<#nested>
</@cadre>
</#macro>

<#-- titre, paragraphes (liste de textes), bouton (libellé), lien, note (petit texte sous le bouton) -->
<#macro carte titre paragraphes bouton lien note="">
<@cadre>
  <h1 style="margin:0 0 18px;font-size:22px;line-height:1.3;color:#1e1b2e;font-weight:bold;">${titre}</h1>
  <#list paragraphes as p>
  <p style="margin:0 0 14px;">${p}</p>
  </#list>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 22px;">
    <tr><td align="center" bgcolor="#fe0154" style="border-radius:999px;">
      <a href="${lien}" style="display:inline-block;padding:14px 30px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:999px;">${bouton}</a>
    </td></tr>
  </table>
  <#if note?has_content>
  <p style="margin:0 0 14px;color:#6b6880;font-size:13px;">${note}</p>
  </#if>
  <p style="margin:18px 0 0;color:#8a86a0;font-size:12px;line-height:1.5;">Le bouton ne fonctionne pas ? Copiez ce lien dans votre navigateur :<br><a href="${lien}" style="color:#fe0154;word-break:break-all;">${lien}</a></p>
</@cadre>
</#macro>
