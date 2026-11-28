export default {
  generic: 'Ein Fehler ist aufgetreten. Bitte versuchen Sie es erneut.',
  network: 'Netzwerkfehler. Bitte überprüfen Sie Ihre Verbindung.',
  unauthorized: 'Sie sind nicht berechtigt, diese Aktion auszuführen.',
  notFound: 'Die angeforderte Ressource wurde nicht gefunden.',
  validation: 'Bitte überprüfen Sie das Formular auf Fehler.',
  loginFailed: 'Ungültiger Benutzername, Passwort oder Organisation.',
  ambiguousLogin:
    'Mehrere Konten verwenden diesen Benutzernamen. Geben Sie Ihre Organisation an oder melden Sie sich mit Ihrer E-Mail-Adresse an.',
  accountInactive:
    'Dieses Konto ist nicht aktiv. Wenn Sie sich gerade registriert haben, verwenden Sie den Aktivierungslink in Ihrer E-Mail; andernfalls wenden Sie sich an den Administrator Ihrer Organisation.',
  sessionExpired: 'Ihre Sitzung ist abgelaufen. Bitte melden Sie sich erneut an.',
  rateLimited: 'Zu viele Versuche. Bitte versuchen Sie es in {wait} erneut.',
  oauth: {
    state: 'Diese Anmeldung wurde nicht in diesem Browser gestartet oder hat zu lange gedauert. Bitte versuchen Sie es erneut.',
    no_access:
      'Diese Anmeldung kann hier nicht verwendet werden. Wenn Sie bereits ein Konto haben, melden Sie sich mit Ihrem Passwort oder mit dem bisher verwendeten Anbieter an (geben Sie Ihre Organisation an, wenn Sie sich bisher bei einer angemeldet haben); andernfalls bitten Sie einen Administrator um eine Einladung.',
    invite: 'Diese Einladung kann nicht mehr verwendet werden. Bitten Sie einen Administrator um eine neue.',
    invite_email:
      'Diese Einladung gilt für eine andere E-Mail-Adresse, oder Ihr Anbieter hat Ihre Adresse nicht bestätigt. Melden Sie sich mit der eingeladenen Adresse an oder registrieren Sie sich mit einem Passwort.',
    choose_org:
      'Diese Anmeldung gehört zu Konten in mehreren Organisationen. Geben Sie Ihre Organisation an und melden Sie sich erneut an.',
    own_password:
      'Um einer weiteren Organisation beizutreten, muss Ihr Passwort von Ihnen gewählt sein: Ihres hat ein Administrator gesetzt, oder es wurde aus einem früheren TickyTack-Konto übernommen. Melden Sie sich an, wählen Sie im Kontomenü „Passwort ändern“ und öffnen Sie die Einladung dann erneut.',
    own_credential:
      'Für den Beitritt zu einer weiteren Organisation brauchen Sie ein eigenes Passwort oder eine Anmeldung über Google, GitHub oder LinkedIn.',
    seat_limit:
      'Diese Organisation hat die Benutzergrenze ihres Tarifs erreicht, daher kann die Einladung gerade nicht verwendet werden. Bitten Sie einen Administrator, den Tarif zu erweitern oder einen Platz freizugeben.',
    failed: 'Die Anmeldung ist fehlgeschlagen. Bitte versuchen Sie es erneut.',
  },
}
