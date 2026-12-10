// The server picker: checks the address answers, then asks the app to save it and open it.
const $ = (id) => document.getElementById(id);
const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);

const T = {
  en: { title: "Connect to your SampMail", sub: "Enter the address you use to open SampMail in a browser. Your organisation's IT team can tell you if you're not sure.", label: "Server address", go: "Open SampMail", checking: "Checking…", keep: "Keep using", foot: "You can change this later from the Server menu.", unreachable: "SampMail couldn't reach {a}. Check the address and your connection." },
  hi: { title: "अपने SampMail से जुड़ें", sub: "वह पता डालें जिससे आप ब्राउज़र में SampMail खोलते हैं। पक्का न हो तो अपनी IT टीम से पूछें।", label: "सर्वर का पता", go: "SampMail खोलें", checking: "जाँच हो रही है…", keep: "यही इस्तेमाल करते रहें:", foot: "आप इसे बाद में Server मेन्यू से बदल सकते हैं।", unreachable: "SampMail {a} तक नहीं पहुँच सका। पता और अपना कनेक्शन जाँचें।" },
  es: { title: "Conéctate a tu SampMail", sub: "Escribe la dirección con la que abres SampMail en el navegador. Si no la sabes, pregunta a tu equipo de TI.", label: "Dirección del servidor", go: "Abrir SampMail", checking: "Comprobando…", keep: "Seguir usando", foot: "Puedes cambiarla luego desde el menú Server.", unreachable: "SampMail no pudo conectar con {a}. Revisa la dirección y tu conexión." },
  fr: { title: "Connectez-vous à votre SampMail", sub: "Saisissez l’adresse avec laquelle vous ouvrez SampMail dans un navigateur. En cas de doute, demandez à votre équipe informatique.", label: "Adresse du serveur", go: "Ouvrir SampMail", checking: "Vérification…", keep: "Continuer avec", foot: "Vous pourrez la changer plus tard depuis le menu Server.", unreachable: "SampMail n’a pas pu joindre {a}. Vérifiez l’adresse et votre connexion." },
};
const lang = (navigator.languages || [navigator.language]).map((l) => l.slice(0, 2)).find((l) => T[l]) || "en";
const t = T[lang];
document.documentElement.lang = lang;
$("title").textContent = t.title; $("sub").textContent = t.sub; $("address-label").textContent = t.label; $("go").textContent = t.go; $("foot").textContent = t.foot;

const problem = (msg) => { $("problem").textContent = msg; $("problem").hidden = !msg; };

(async () => {
  const info = await invoke("server_info");
  const change = new URLSearchParams(location.search).has("change");
  $("address").value = info.saved || info.builtIn || "";
  if (change && info.saved) {
    $("cancel").hidden = false; $("current").textContent = info.saved;
    $("cancel").firstChild.textContent = t.keep + " ";
    $("cancel").onclick = () => invoke("open_server", { address: info.saved }).catch((e) => problem(String(e)));
  }
  $("address").focus();
})();

$("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  problem("");
  const raw = $("address").value.trim();
  if (!raw) { $("address").focus(); return; }
  const address = raw.includes("://") ? raw : `https://${raw}`;
  $("go").disabled = true; $("go").textContent = t.checking;
  try {
    // Any answer (even one the browser can't read) means the server is there.
    await fetch(address, { mode: "no-cors", cache: "no-store" });
    await invoke("open_server", { address });
  } catch (x) {
    problem(typeof x === "string" ? x : t.unreachable.replace("{a}", address));
    $("go").disabled = false; $("go").textContent = t.go;
  }
});
