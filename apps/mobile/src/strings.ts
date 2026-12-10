/** The app's own few screens, in the same languages as the web app. */
const S = {
  en: {
    connectTitle: "Connect to your SampMail", connectSub: "Enter the address you use to open SampMail in a browser. Your organisation's IT team can tell you if you're not sure.",
    address: "Server address", open: "Open SampMail", checking: "Checking…", keep: "Keep using {a}",
    empty: "Enter your SampMail address.", not_url: "That isn't a web address. It looks like https://mail.example.com", http: "Use the https:// address. SampMail doesn't open servers over plain http.", scheme: "Use the https:// address of your SampMail server.",
    unreachable: "SampMail couldn't reach {a}. Check the address and your connection.",
    offline: "Can't reach SampMail", offlineSub: "Check your connection. Mail kept on this phone shows again once SampMail loads.", retry: "Try again", change: "Change server",
    settings: "App settings", server: "Server", lock: "Lock with Face ID, fingerprint or passcode", lockHint: "Asks when you open SampMail after a minute away.", lockUnavailable: "Set up a screen lock on this phone to use this.", done: "Done", version: "Version {v}",
    locked: "SampMail is locked", unlock: "Unlock", unlockReason: "Unlock SampMail",
    saveFailed: "Couldn't save that file.",
  },
  hi: {
    connectTitle: "अपने SampMail से जुड़ें", connectSub: "वह पता डालें जिससे आप ब्राउज़र में SampMail खोलते हैं। पक्का न हो तो अपनी IT टीम से पूछें।",
    address: "सर्वर का पता", open: "SampMail खोलें", checking: "जाँच हो रही है…", keep: "{a} ही इस्तेमाल करें",
    empty: "अपना SampMail पता डालें।", not_url: "यह वेब पता नहीं है। ऐसा दिखता है: https://mail.example.com", http: "https:// वाला पता डालें। SampMail सादे http पर सर्वर नहीं खोलता।", scheme: "अपने SampMail सर्वर का https:// पता डालें।",
    unreachable: "SampMail {a} तक नहीं पहुँच सका। पता और अपना कनेक्शन जाँचें।",
    offline: "SampMail तक नहीं पहुँच पा रहे", offlineSub: "अपना कनेक्शन जाँचें। SampMail लोड होते ही फ़ोन पर रखी मेल फिर दिखेगी।", retry: "फिर कोशिश करें", change: "सर्वर बदलें",
    settings: "ऐप सेटिंग्स", server: "सर्वर", lock: "Face ID, फ़िंगरप्रिंट या पासकोड से लॉक करें", lockHint: "एक मिनट बाद SampMail खोलने पर पूछेगा।", lockUnavailable: "इसके लिए फ़ोन पर स्क्रीन लॉक सेट करें।", done: "हो गया", version: "वर्ज़न {v}",
    locked: "SampMail लॉक है", unlock: "अनलॉक करें", unlockReason: "SampMail अनलॉक करें",
    saveFailed: "वह फ़ाइल सहेजी नहीं जा सकी।",
  },
  es: {
    connectTitle: "Conéctate a tu SampMail", connectSub: "Escribe la dirección con la que abres SampMail en el navegador. Si no la sabes, pregunta a tu equipo de TI.",
    address: "Dirección del servidor", open: "Abrir SampMail", checking: "Comprobando…", keep: "Seguir usando {a}",
    empty: "Escribe tu dirección de SampMail.", not_url: "No es una dirección web. Debe ser como https://mail.example.com", http: "Usa la dirección https://. SampMail no abre servidores por http sin cifrar.", scheme: "Usa la dirección https:// de tu servidor SampMail.",
    unreachable: "SampMail no pudo conectar con {a}. Revisa la dirección y tu conexión.",
    offline: "No se puede conectar con SampMail", offlineSub: "Revisa tu conexión. El correo guardado en el móvil volverá a verse cuando cargue SampMail.", retry: "Reintentar", change: "Cambiar servidor",
    settings: "Ajustes de la app", server: "Servidor", lock: "Bloquear con Face ID, huella o código", lockHint: "Lo pide al abrir SampMail tras un minuto fuera.", lockUnavailable: "Configura un bloqueo de pantalla en el móvil para usarlo.", done: "Listo", version: "Versión {v}",
    locked: "SampMail está bloqueado", unlock: "Desbloquear", unlockReason: "Desbloquear SampMail",
    saveFailed: "No se pudo guardar el archivo.",
  },
  fr: {
    connectTitle: "Connectez-vous à votre SampMail", connectSub: "Saisissez l’adresse avec laquelle vous ouvrez SampMail dans un navigateur. En cas de doute, demandez à votre équipe informatique.",
    address: "Adresse du serveur", open: "Ouvrir SampMail", checking: "Vérification…", keep: "Continuer avec {a}",
    empty: "Saisissez votre adresse SampMail.", not_url: "Ce n’est pas une adresse web. Elle ressemble à https://mail.example.com", http: "Utilisez l’adresse https://. SampMail n’ouvre pas de serveur en http non chiffré.", scheme: "Utilisez l’adresse https:// de votre serveur SampMail.",
    unreachable: "SampMail n’a pas pu joindre {a}. Vérifiez l’adresse et votre connexion.",
    offline: "SampMail est injoignable", offlineSub: "Vérifiez votre connexion. Le courrier gardé sur le téléphone réapparaîtra une fois SampMail chargé.", retry: "Réessayer", change: "Changer de serveur",
    settings: "Réglages de l’app", server: "Serveur", lock: "Verrouiller avec Face ID, empreinte ou code", lockHint: "Demandé à l’ouverture de SampMail après une minute d’absence.", lockUnavailable: "Configurez un verrouillage d’écran sur le téléphone pour l’utiliser.", done: "Terminé", version: "Version {v}",
    locked: "SampMail est verrouillé", unlock: "Déverrouiller", unlockReason: "Déverrouiller SampMail",
    saveFailed: "Impossible d’enregistrer ce fichier.",
  },
} as const;

export type Key = keyof (typeof S)["en"];
const lang = (() => {
  try { const l = Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2); return (l in S ? l : "en") as keyof typeof S; } catch { return "en" as const; }
})();
export const t = (k: Key, vars: Record<string, string> = {}) => (S[lang][k] as string).replace(/\{(\w+)\}/g, (m, v) => vars[v] ?? m);
export const appLanguage = lang;
