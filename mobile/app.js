// La Soute sur iPhone : télécommande du Mac.
// Le relais (fonction Supabase « mobile ») ne voit que des blocs chiffrés : la clé de cet iPhone lui est remise
// à l'appairage, chiffrée par un échange ECDH lié au code affiché sur le Mac, et ne quitte jamais l'appareil.
const RELAIS = window.PILOTE_MOBILE;
// Connecteur Claude : la fonction « mcp », voisine de « mobile », lit elle-même les boîtes reliées ici (Mac éteint).
const GESTION = RELAIS ? RELAIS.replace(/\/mobile\/?$/, "/mcp") + "/gestion" : "";
const STOCKAGE = "la-soute";
const STOCKAGE_CLAUDE = "la-soute-claude"; // adresse du connecteur, gardée sur cet iPhone seulement
const HORS_LIGNE_APRES = 4 * 60 * 1000;
const ACTUALISATION = 15 * 1000;

let session = lireSession();
let etat = null;
let majLe = null;
let modifie = false; // mail en cours de correction : on ne le remplace pas à l'actualisation
let dernierRendu = "";
let minuterie = null;
let ordresEnCours = 0;
let claude = null; // { connecteur, mac_en_ligne, boites } lu sur la fonction « mcp »
let erreurClaude = "";

const $ = (id) => document.getElementById(id);
const enc = (texte) => new TextEncoder().encode(texte);
const autonome = () => navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
const ios = () => /iPhone|iPad|iPod/.test(navigator.userAgent);

// ---------- Outils ----------

function lireSession() {
  try {
    return JSON.parse(localStorage.getItem(STOCKAGE) || "null");
  } catch {
    return null;
  }
}

function h(valeur) {
  return String(valeur ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function depuisB64(b64) {
  const s = atob(b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function versB64(octets) {
  let s = "";
  const tableau = new Uint8Array(octets);
  for (let i = 0; i < tableau.length; i += 0x8000) s += String.fromCharCode(...tableau.subarray(i, i + 0x8000));
  return btoa(s);
}

function euros(v) {
  if (v === null || v === undefined || v === "") return "";
  return new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(v);
}

function dateFr(iso) {
  if (!iso) return "";
  const s = String(iso);
  return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}${s.length > 11 ? " " + s.slice(11, 16) : ""}`;
}

function heure(iso) {
  return new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function pluriel(n, mot, motPluriel) {
  return `${n} ${n > 1 ? motPluriel || mot + "s" : mot}`;
}

let minuterieToast = null;
function toast(texte, type = "") {
  const t = $("toast");
  t.textContent = texte;
  t.className = `toast ${type}`;
  t.hidden = false;
  clearTimeout(minuterieToast);
  if (type) minuterieToast = setTimeout(() => (t.hidden = true), type === "erreur" ? 7000 : 4000);
}

// ---------- Chiffrement ----------

let cleCache = null;
async function cle() {
  if (!cleCache) cleCache = await crypto.subtle.importKey("raw", depuisB64(session.cle), "AES-GCM", false, ["encrypt", "decrypt"]);
  return cleCache;
}

async function chiffrer(donnees, contexte) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bloc = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc(contexte) }, await cle(), enc(JSON.stringify(donnees)));
  return JSON.stringify({ v: 1, iv: versB64(iv), donnees: versB64(bloc) });
}

async function dechiffrer(chiffre, contexte) {
  const { iv, donnees } = JSON.parse(chiffre);
  const clair = await crypto.subtle.decrypt({ name: "AES-GCM", iv: depuisB64(iv), additionalData: enc(contexte) }, await cle(), depuisB64(donnees));
  return JSON.parse(new TextDecoder().decode(clair));
}

// ---------- Relais ----------

async function api(chemin, options = {}) {
  const r = await fetch(RELAIS + chemin, {
    ...options,
    headers: { "content-type": "application/json", "x-pilote-appareil": `${session.appareil}.${session.jeton}` },
  });
  if (r.status === 401) {
    oublier("Cet iPhone n'est plus relié au Mac. Relie-le à nouveau depuis les Réglages de La Soute sur le Mac.");
    throw new Error("délié");
  }
  if (!r.ok) throw new Error(`Relais : erreur ${r.status}`);
  return r.json();
}

async function gestion(chemin = "", options = {}) {
  const r = await fetch(GESTION + chemin, {
    ...options,
    headers: { "content-type": "application/json", "x-pilote-appareil": `${session.appareil}.${session.jeton}` },
  });
  if (r.status === 401) {
    oublier("Cet iPhone n'est plus relié. Relie-le à nouveau depuis les Réglages de La Soute sur le Mac.");
    throw new Error("délié");
  }
  const donnees = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(donnees.erreur || `erreur ${r.status}`);
  return donnees;
}

async function chargerClaude() {
  try {
    claude = await gestion();
    erreurClaude = "";
    if (!claude.connecteur) localStorage.removeItem(STOCKAGE_CLAUDE);
  } catch (e) {
    erreurClaude = e.message;
  }
  if (route().onglet === "claude") afficher(true);
}

function oublier(message) {
  localStorage.removeItem(STOCKAGE);
  localStorage.removeItem(STOCKAGE_CLAUDE);
  claude = null;
  session = null;
  etat = null;
  cleCache = null;
  if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  ecranAppairage(message);
}

function macEnLigne() {
  return majLe && Date.now() - new Date(majLe).getTime() < HORS_LIGNE_APRES;
}

async function actualiser(montrer = false) {
  if (!session) return;
  const bouton = $("actualiser");
  if (montrer) bouton.classList.add("tourne");
  try {
    const r = await api("/etat");
    if (r.chiffre) {
      etat = await dechiffrer(r.chiffre, `${session.appareil}|etat`);
      majLe = r.maj_le;
    }
    afficher();
  } catch (e) {
    if (session && montrer) toast(`Actualisation impossible : ${e.message}`, "erreur");
    // L'onglet Claude ne dépend pas du Mac : on ne le remplace pas.
    if (session && !etat && route().onglet !== "claude") $("vue").innerHTML = `<div class="carte"><p>Le relais ne répond pas.</p><p class="discret">${h(e.message)}</p></div>`;
  } finally {
    bouton.classList.remove("tourne");
  }
}

function programmer() {
  clearInterval(minuterie);
  minuterie = setInterval(() => {
    if (document.visibilityState === "visible" && !ordresEnCours) actualiser();
  }, ACTUALISATION);
}

// Ordre au Mac : chiffré, à usage unique (nonce), valable 12 h. Le Mac le lit dans les 10 s s'il est allumé.
async function ordonner(action, params = {}, enCours = "Transmis au Mac…") {
  ordresEnCours++;
  try {
    const ordre = { action, ...params, nonce: crypto.randomUUID(), cree: Date.now() };
    const { id } = await api("/ordre", { method: "POST", body: JSON.stringify({ chiffre: await chiffrer(ordre, `${session.appareil}|ordre`) }) });
    if (action === "delier") return { ok: true };
    toast(macEnLigne() ? enCours : "Mac hors ligne : l'ordre partira à son réveil (valable 12 h).");
    const debut = Date.now();
    while (Date.now() - debut < 5 * 60 * 1000) {
      await new Promise((ok) => setTimeout(ok, 2000));
      const r = await api(`/ordre?id=${id}`);
      if (r.statut === "nouveau") continue;
      const resultat = r.resultat ? await dechiffrer(r.resultat, `${session.appareil}|resultat|${id}`) : { ok: false, message: "Refusé par le Mac." };
      toast(resultat.message, resultat.ok ? "ok" : "erreur");
      await actualiser();
      return resultat;
    }
    toast("Le Mac n'a pas encore répondu. Le résultat apparaîtra dans le journal des agents.", "erreur");
    return { ok: false };
  } catch (e) {
    if (session) toast(`Ordre non transmis : ${e.message}`, "erreur");
    return { ok: false };
  } finally {
    ordresEnCours--;
  }
}

// ---------- Appairage ----------

function ecranAppairage(message = "") {
  $("onglets").hidden = true;
  $("actualiser").hidden = true;
  $("bandeau").hidden = true;
  if (ios() && !autonome() && !sessionStorage.getItem("dans-safari")) {
    $("vue").innerHTML = `
      <section class="a-la-une">
        <div class="surtitre">Installation</div>
        <div class="titre">Ajoute La Soute à l'écran d'accueil</div>
        <div class="detail">Les notifications n'arrivent que dans l'app posée sur l'écran d'accueil.</div>
      </section>
      <div class="carte"><ol class="etapes">
        <li><span class="num">1</span><div>Touche <svg class="trait"><use href="#i-partager"/></svg> <strong>Partager</strong> en bas de Safari.</div></li>
        <li><span class="num">2</span><div>Choisis <strong>Sur l'écran d'accueil</strong>, puis <strong>Ajouter</strong>.</div></li>
        <li><span class="num">3</span><div>Ouvre l'icône <strong>La Soute</strong> et tape le code affiché sur le Mac.</div></li>
      </ol></div>
      <button class="bouton large" type="button" data-action="dans-safari">Continuer dans Safari (sans notifications)</button>`;
    return;
  }
  $("vue").innerHTML = `
    <section class="a-la-une">
      <div class="surtitre">Relier à ton Mac</div>
      <div class="titre">Tape le code affiché sur le Mac</div>
      <div class="detail">Sur le Mac : La Soute › Réglages › iPhone › « Relier mon iPhone ».</div>
    </section>
    <form class="carte" id="form-appairage" autocomplete="off">
      ${message ? `<p class="discret">${h(message)}</p>` : ""}
      <label for="code">Code (8 caractères)</label>
      <input class="code" id="code" type="text" inputmode="text" autocapitalize="characters" autocorrect="off" spellcheck="false"
             maxlength="9" placeholder="XXXX-XXXX" required>
      <button class="bouton principal large" style="margin-top:16px" type="submit">Relier</button>
      <p class="discret petit" id="etat-appairage" style="margin-top:12px" aria-live="polite"></p>
    </form>
    <p class="note"><svg class="trait"><use href="#i-cadenas"/></svg><span>Le code sert à chiffrer la clé de cet iPhone : le relais ne voit jamais tes dossiers en clair.</span></p>`;
}

async function appairer(code) {
  const etatTexte = $("etat-appairage");
  const bouton = document.querySelector("#form-appairage button");
  bouton.disabled = true;
  try {
    const paire = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const publique = new Uint8Array(await crypto.subtle.exportKey("raw", paire.publicKey));
    const cleHmac = await crypto.subtle.importKey("raw", enc(code), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const preuve = new Uint8Array(await crypto.subtle.sign("HMAC", cleHmac, publique));
    const r = await fetch(`${RELAIS}/appairer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cle_publique: versB64(publique), preuve: versB64(preuve), nom: /iPad/.test(navigator.userAgent) ? "iPad" : "iPhone" }),
    });
    if (r.status === 409) throw new Error("Aucun appairage ouvert sur le Mac (ou code expiré). Clique sur « Relier mon iPhone » dans les Réglages du Mac.");
    if (!r.ok) throw new Error(`Relais : erreur ${r.status}`);
    etatTexte.textContent = "Code envoyé, le Mac vérifie…";
    const debut = Date.now();
    while (Date.now() - debut < 10 * 60 * 1000) {
      await new Promise((ok) => setTimeout(ok, 2000));
      const suivi = await (await fetch(`${RELAIS}/appairage?cle=${encodeURIComponent(versB64(publique))}`)).json();
      if (suivi.statut === "refuse") throw new Error("Code refusé par le Mac. Vérifie-le et recommence.");
      if (suivi.statut !== "accepte") continue;
      const reponse = JSON.parse(suivi.reponse);
      const clePubliqueMac = await crypto.subtle.importKey("raw", depuisB64(reponse.cle_publique), { name: "ECDH", namedCurve: "P-256" }, false, []);
      const partage = await crypto.subtle.deriveBits({ name: "ECDH", public: clePubliqueMac }, paire.privateKey, 256);
      const base = await crypto.subtle.importKey("raw", partage, "HKDF", false, ["deriveKey"]);
      const emballage = await crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: enc(code), info: enc("pilote-compta appairage") },
        base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
      const clair = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: depuisB64(reponse.iv), additionalData: enc("appairage") }, emballage, depuisB64(reponse.donnees));
      session = JSON.parse(new TextDecoder().decode(clair));
      localStorage.setItem(STOCKAGE, JSON.stringify(session));
      cleCache = null;
      demarrer();
      toast("iPhone relié au Mac.", "ok");
      return;
    }
    throw new Error("Le Mac n'a pas répondu. Est-il allumé, avec La Soute ouverte ?");
  } catch (e) {
    etatTexte.textContent = e.message;
    bouton.disabled = false;
  }
}

// ---------- Écrans ----------

function route() {
  const [onglet = "valider", ...reste] = location.hash.slice(1).split("/");
  return { onglet: ["valider", "dossiers", "agents", "claude", "reglages"].includes(onglet) ? onglet : "valider", reste };
}

function afficher(forcer = false) {
  if (!session) return;
  $("onglets").hidden = false;
  $("actualiser").hidden = false;
  const { onglet, reste } = route();
  document.querySelectorAll("[data-onglet]").forEach((a) => a.classList.toggle("actif", a.dataset.onglet === onglet));
  if (onglet === "claude") { // ne dépend pas du Mac
    $("bandeau").hidden = true;
    if (document.getElementById("form-boite") && !forcer) return; // saisie en cours : on ne l'efface pas
    const html = ecranClaude();
    if (html !== dernierRendu || forcer) {
      dernierRendu = html;
      $("vue").innerHTML = html;
    }
    return;
  }
  if (!etat) {
    $("vue").innerHTML = `<div class="carte"><p>En attente du Mac…</p><p class="discret">Il publie son état dans les 10 secondes s'il est allumé avec La Soute ouverte.</p>
      <p class="discret">Tes boîtes mail restent lisibles par Claude sans le Mac : <a href="#claude">onglet Claude</a>.</p></div>`;
    return;
  }
  const nb = etat.validations.length;
  $("nb-valider").textContent = nb;
  $("nb-valider").hidden = !nb;
  if (navigator.setAppBadge) (nb ? navigator.setAppBadge(nb) : navigator.clearAppBadge()).catch(() => {});
  const bandeau = $("bandeau");
  bandeau.hidden = macEnLigne();
  if (!macEnLigne()) bandeau.textContent = `Mac hors ligne depuis ${majLe ? heure(majLe) : "un moment"}. Tes ordres partiront à son réveil (valables 12 h).`;

  if (onglet === "valider" && reste.length === 2 && document.getElementById("form-mail") && modifie && !forcer) return;
  const html = { valider: ecranValider, dossiers: ecranDossiers, agents: ecranAgents, reglages: ecranReglages }[onglet](reste);
  if (html === dernierRendu && !forcer) return;
  dernierRendu = html;
  $("vue").innerHTML = html;
  modifie = false;
}

function nomGenre(v) {
  return v.genre === "demande" ? "Demande de pièces au client" : "Envoi au comptable";
}

function ecranValider([genre, id]) {
  if (genre) return ecranMail(genre, Number(id));
  const v = etat.validations;
  if (!v.length) {
    return `<section class="a-la-une calme">
      <div class="surtitre">Cap tenu</div>
      <div class="titre">Rien à valider</div>
      <div class="detail">Les agents préparent chaque mois la demande de pièces au client, puis l'envoi au comptable. Tu reçois une notification dès que l'un d'eux attend ton accord.</div>
    </section>${resumeDossiers()}`;
  }
  const premier = v[0];
  return `<section class="a-la-une">
      <div class="surtitre">À valider</div>
      <div class="titre">${pluriel(v.length, "envoi")} ${v.length > 1 ? "attendent" : "attend"} ton accord</div>
      <div class="detail">Rien ne part sans ton appui sur « Valider ». Tu peux corriger le mail ou le faire réécrire par l'IA avant.</div>
      <a class="bouton principal" href="#valider/${premier.genre}/${premier.id}">Relire ${v.length > 1 ? "le premier" : "le mail"}</a>
    </section>
    <div class="liste">${v.map((e) => `
      <a class="ligne" href="#valider/${e.genre}/${e.id}">
        <div class="corps"><div class="principal">${h(e.client)}</div>
          <div class="second">${nomGenre(e)} · ${h(e.mois)}</div></div>
        <span class="badge sable">À valider</span><svg class="trait"><use href="#i-suite"/></svg>
      </a>`).join("")}</div>${resumeDossiers()}`;
}

function resumeDossiers() {
  const t = etat.totaux;
  return `<div class="indicateurs">
    <div class="indicateur orange"><div class="valeur">${t.a_chercher + t.a_demander}</div><div class="libelle">pièces manquantes</div></div>
    <div class="indicateur sable"><div class="valeur">${t.trouvee}</div><div class="libelle">trouvées, à envoyer</div></div>
    <div class="indicateur vert"><div class="valeur">${t.envoyee}</div><div class="libelle">envoyées</div></div>
    <div class="indicateur bleu"><div class="valeur">${t.a_verifier}</div><div class="libelle">pièces à vérifier</div></div>
  </div>`;
}

function ecranMail(genre, id) {
  const v = etat.validations.find((e) => e.genre === genre && e.id === id);
  if (!v) {
    return `<a class="retour" href="#valider"><svg class="trait"><use href="#i-retour"/></svg>À valider</a>
      <div class="carte"><p>Cet envoi n'est plus à valider.</p><p class="discret">Il a été envoyé ou annulé, ici ou sur le Mac.</p></div>`;
  }
  let detail;
  if (genre === "demande") {
    const m = v.manquantes;
    detail = `<p class="discret">${pluriel(m.length, "opération")} sans justificatif jusqu'à fin ${h(v.mois)}.
      ${v.lien ? "En validant, la page de dépôt est mise en ligne et son lien est placé dans le mail." : "Le tableau des pièces manquantes sera joint au mail."}</p>
      <div class="liste">${m.slice(0, 12).map((o) => `<div class="ligne"><div class="corps"><div class="principal">${h(o.libelle)}</div>
        <div class="second">${dateFr(o.date)}</div></div><span class="montant">${euros(o.montant)}</span></div>`).join("")}
        ${m.length > 12 ? `<div class="ligne"><div class="corps second">… et ${m.length - 12} autre(s)</div></div>` : ""}</div>`;
  } else {
    const r = v.resume || {};
    detail = `<p class="discret">${pluriel(r.justifiees || 0, "pièce justifiée", "pièces justifiées")}${r.ventes_ttc ? ` · ventes de caisse ${euros(r.ventes_ttc)} TTC` : ""}${r.manquantes ? ` · <span style="color:var(--orange)">${r.manquantes} toujours manquante(s)</span>` : ""}.
      ${v.dossier_comptable ? "En validant, le lot est copié dans le dossier partagé du comptable" + (v.destinataire ? " et le mail lui est envoyé." : ".") : "En validant, le mail part avec le récapitulatif, les écritures et les pièces jointes."}</p>
      <div class="liste">${v.fichiers.map((f) => `<div class="ligne"><div class="corps second">${h(f)}</div></div>`).join("")}
        <div class="ligne"><div class="corps second">Pièces : ${pluriel(v.nb_pieces, "fichier")}</div></div></div>`;
  }
  return `<a class="retour" href="#valider"><svg class="trait"><use href="#i-retour"/></svg>À valider</a>
    <div class="titre-ecran"><div class="surtitre">${nomGenre(v)} · ${h(v.mois)}</div><h1>${h(v.client)}</h1></div>
    ${detail}
    <form class="carte" id="form-mail" data-genre="${genre}" data-id="${id}">
      <label for="destinataire">Destinataire${genre === "transmission" && v.dossier_comptable ? " (facultatif)" : ""}</label>
      <input type="email" id="destinataire" name="destinataire" value="${h(v.destinataire)}" autocapitalize="off" ${genre === "demande" ? "required" : ""}>
      <label for="objet">Objet</label>
      <input type="text" id="objet" name="objet" value="${h(v.objet)}" required>
      <label for="texte">Message</label>
      <textarea id="texte" name="texte" required>${h(v.texte)}</textarea>
      <div class="pile">
        <button class="bouton principal large" type="submit" data-action="valider">Valider et envoyer</button>
        <button class="bouton large" type="button" data-action="enregistrer">Enregistrer sans envoyer</button>
      </div>
      <details>
        <summary>Demander une modification à l'IA</summary>
        <label for="consigne">Ce que tu veux changer</label>
        <textarea class="court" id="consigne" name="consigne" placeholder="Ex. plus court, tutoie Pierrick, ajoute que la TVA de février est à vérifier…"></textarea>
        <button class="bouton large" style="margin-top:10px" type="button" data-action="ia">Réécrire avec l'IA</button>
      </details>
    </form>
    <div class="pile">
      ${genre === "transmission" ? `<button class="bouton large" type="button" data-action="preparer_lot">Préparer à nouveau avec les dernières pièces</button>` : ""}
      <a class="bouton large" href="#dossiers/${v.client_id}">Voir le dossier ${h(v.client)}</a>
      <button class="bouton danger large" type="button" data-action="annuler">Annuler cet envoi</button>
    </div>`;
}

function progression(ok, attente, total) {
  if (!total) return "";
  return `<div class="progression"><span class="p-ok" style="width:${(100 * ok) / total}%"></span><span class="p-attente" style="width:${(100 * attente) / total}%"></span></div>`;
}

function ecranDossiers([id]) {
  if (id) return ecranDossier(Number(id));
  const clients = etat.clients;
  const manquantes = clients.reduce((s, c) => s + c.a_chercher + c.a_demander, 0);
  return `<section class="a-la-une calme">
      <div class="surtitre">Pièces manquantes</div>
      <div class="titre">${manquantes ? `${pluriel(manquantes, "justificatif")} à trouver` : "Tout est justifié"}</div>
      <div class="detail">${pluriel(clients.length, "dossier client", "dossiers clients")} suivis par les agents.</div>
    </section>
    <div class="liste">${clients.length ? clients.map((c) => {
      const manque = c.a_chercher + c.a_demander;
      const justifie = c.trouvee + c.envoyee;
      return `<a class="ligne" href="#dossiers/${c.id}">
        <div class="corps"><div class="principal">${h(c.nom)}</div>
          <div class="second">${manque ? `${manque} manquante(s)` : "Rien ne manque"} · ${justifie} justifiée(s)${c.sources_erreur ? ` · <span style="color:var(--rouge)">${c.sources_erreur} source(s) en erreur</span>` : ""}</div>
          ${progression(justifie, manque, c.demandes)}</div>
        <svg class="trait"><use href="#i-suite"/></svg></a>`;
    }).join("") : `<div class="vide">Aucun dossier client pour l'instant.</div>`}</div>`;
}

const STATUTS_CYCLE = { preparee: ["À valider", "sable"], envoyee: ["Envoyée", "vert"], terminee: ["Complète", "vert"], annulee: ["Annulée", "pale"] };

function badgeCycle(statut) {
  const [texte, couleur] = STATUTS_CYCLE[statut] || ["", ""];
  return texte ? `<span class="badge ${couleur}">${texte}</span>` : "";
}

function ecranDossier(id) {
  const c = etat.clients.find((x) => x.id === id);
  const retour = `<a class="retour" href="#dossiers"><svg class="trait"><use href="#i-retour"/></svg>Dossiers</a>`;
  if (!c) return `${retour}<div class="carte"><p>Dossier introuvable.</p></div>`;
  const periodes = c.periodes.filter((p) => p.total || p.demande || p.transmission);
  return `${retour}
    <div class="titre-ecran"><h1>${h(c.nom)}</h1>
      <div class="discret">${c.derniere_synchro ? `Dernière lecture des boîtes : ${dateFr(c.derniere_synchro)}` : "Boîtes pas encore lues"}${c.mails_restants ? ` · ${c.mails_restants} mail(s) restant(s)` : ""}</div></div>
    <div class="indicateurs">
      <div class="indicateur orange"><div class="valeur">${c.a_chercher}</div><div class="libelle">à chercher</div></div>
      <div class="indicateur bleu"><div class="valeur">${c.a_demander}</div><div class="libelle">demandées au client</div></div>
      <div class="indicateur sable"><div class="valeur">${c.trouvee}</div><div class="libelle">trouvées</div></div>
      <div class="indicateur vert"><div class="valeur">${c.envoyee}</div><div class="libelle">envoyées</div></div>
    </div>
    <button class="bouton large" type="button" data-action="relever" data-client="${c.id}">Relever les boîtes et la banque maintenant</button>
    <div class="titre-liste">Mois par mois</div>
    <div class="liste">${periodes.length ? periodes.map((p) => `
      <div class="ligne"><div class="corps">
        <div class="principal">${h(p.mois)}</div>
        <div class="second">${p.manquantes ? `${p.manquantes} manquante(s) sur ${p.total}` : `${p.total} opération(s), toutes justifiées`}</div>
        ${progression(p.justifiees, p.manquantes, p.total)}
        <div class="second" style="margin-top:8px; display:flex; gap:6px; flex-wrap:wrap">
          ${p.demande ? `<span>Demande ${badgeCycle(p.demande)}</span>` : ""}${p.transmission ? `<span>Envoi ${badgeCycle(p.transmission)}</span>` : ""}</div>
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:10px">
          ${p.manquantes && !p.demande ? `<button class="bouton mini" type="button" data-action="preparer" data-client="${c.id}" data-periode="${p.periode}" data-quoi="demande">Préparer la demande</button>` : ""}
          ${p.total && !["envoyee", "preparee"].includes(p.transmission) ? `<button class="bouton mini" type="button" data-action="preparer" data-client="${c.id}" data-periode="${p.periode}" data-quoi="transmission">Préparer l'envoi</button>` : ""}
        </div></div></div>`).join("") : `<div class="vide">Aucune opération ces six derniers mois.</div>`}</div>
    ${c.sources.length ? `<div class="titre-liste">Sources</div><div class="liste">${c.sources.map((s) => `
      <div class="ligne"><div class="corps"><div class="principal">${h(s.libelle)}</div>
        <div class="second">${s.statut === "erreur" ? `<span style="color:var(--rouge)">${h(s.derniere_erreur || "En erreur")}</span>` : s.derniere_synchro ? `Lue le ${dateFr(s.derniere_synchro)}` : "Pas encore lue"}</div></div>
        <span class="badge ${s.statut === "erreur" ? "rouge" : s.statut === "en_pause" ? "pale" : "vert"}">${s.statut === "erreur" ? "Erreur" : s.statut === "en_pause" ? "En pause" : "Active"}</span></div>`).join("")}</div>` : ""}
    <div class="titre-liste">Pièces manquantes${c.manquantes.length >= 150 ? " (150 plus récentes)" : ""}</div>
    <div class="liste">${c.manquantes.length ? c.manquantes.map((m) => `
      <div class="ligne"><div class="corps"><div class="principal">${h(m.libelle)}</div>
        <div class="second">${dateFr(m.date_operation)} · ${m.statut === "a_demander" ? "demandée au client" : "à chercher"}</div></div>
        <div style="text-align:right"><div class="montant">${euros(m.montant)}</div>
          <button class="bouton mini" style="margin-top:6px" type="button" data-action="abandonner" data-id="${m.id}">Sans justificatif</button></div></div>`).join("")
      : `<div class="vide">Aucune pièce manquante.</div>`}</div>`;
}

function ecranAgents() {
  const a = etat.agents;
  let voyant = "", titre, detail, bouton;
  if (a.en_pause) {
    voyant = "pause";
    titre = "Agents en pause";
    detail = "Plus aucun passage ni appel à l'IA jusqu'à ce que tu les réactives.";
    bouton = `<button class="bouton principal" type="button" data-action="reprendre">Réactiver les agents</button>`;
  } else if (a.en_cours) {
    voyant = "actif";
    titre = "Les agents travaillent";
    detail = h(a.tache);
    bouton = "";
  } else {
    voyant = a.alerte_ia ? "alerte" : "";
    titre = "Agents au repos";
    detail = a.prochain_passage ? `Prochain passage automatique le ${h(a.prochain_passage)}.` : "";
    bouton = `<button class="bouton principal" type="button" data-action="lancer">Lancer un passage</button>`;
  }
  return `<section class="a-la-une">
      <div class="surtitre"><span class="voyant ${voyant}"></span>${a.dernier_passage ? `Dernier passage : ${h(a.dernier_passage)}` : "Aucun passage depuis l'ouverture"}</div>
      <div class="titre">${titre}</div>
      <div class="detail">${detail}</div>
      ${bouton}
    </section>
    ${a.alerte_ia ? `<div class="bandeau" style="margin:0 0 14px">L'IA ne répond plus : ${h(a.alerte_ia)}</div>` : ""}
    ${a.en_pause ? "" : `<button class="bouton large" type="button" data-action="pause">Mettre les agents en pause</button>`}
    <div class="titre-liste">Ce qu'ils ont fait</div>
    <ul class="journal">${etat.journal.map((j) => `
      <li class="${h(j.niveau)}"><span class="point"></span><div>${j.client ? `<strong>${h(j.client)}</strong> · ` : ""}${h(j.message)}
        <div class="quand">${dateFr(j.quand)}</div></div></li>`).join("") || `<li><span></span><div class="discret">Rien pour l'instant.</div></li>`}</ul>`;
}

function ecranClaude() {
  if (!claude) {
    if (!erreurClaude) chargerClaude();
    return `<div class="titre-ecran"><h1>Claude</h1></div>
      <div class="carte">${erreurClaude ? `<p>Le connecteur ne répond pas.</p><p class="discret">${h(erreurClaude)}</p>
        <button class="bouton large" type="button" data-action="recharger-claude">Réessayer</button>` : `<p class="discret">Chargement…</p>`}</div>`;
  }
  const url = localStorage.getItem(STOCKAGE_CLAUDE);
  let connecteur;
  if (claude.connecteur && url && !url.includes(".functions.supabase.co/")) {
    // Adresse d'avant (domaine principal) : claude.ai la croit protégée et ne la branche jamais.
    connecteur = `<p class="discret">Cette adresse ne marche pas avec l'app Claude. Touche « Nouvelle adresse », puis remplace-la dans Claude.</p>`;
  } else if (claude.connecteur && url) {
    connecteur = `<label for="url-claude">Adresse du connecteur</label>
      <div class="copie"><input type="text" id="url-claude" value="${h(url)}" readonly spellcheck="false">
        <button class="bouton" type="button" data-action="copier-claude">Copier</button></div>
      <p class="discret petit">Secrète : quiconque la connaît peut lire tes mails. Ne la colle que dans Claude.</p>
      <ol class="consignes petit">
        <li>Copie l'adresse.</li>
        <li>Dans Safari, ouvre <strong>claude.ai</strong> › Paramètres › Connecteurs › <strong>Ajouter un connecteur personnalisé</strong>. Nom : « Dossiers et mails », URL : l'adresse copiée, réglages OAuth vides.</li>
        <li>Dans l'app Claude, active « Dossiers et mails » dans le menu des outils d'une conversation, puis demande par exemple « Trouve le dernier mail de ma banque dans ma boîte perso ».</li>
      </ol>`;
  } else if (claude.connecteur) {
    connecteur = `<p><span class="badge vert">Actif</span></p>
      <p class="discret">L'adresse a été créée sur le Mac. Pour l'afficher ici, crée-en une nouvelle : l'ancienne cessera de marcher et il faudra la remplacer dans Claude.</p>`;
  } else {
    connecteur = `<p class="discret">Crée l'adresse secrète à donner à l'app Claude : elle lui permet de lire les boîtes reliées ci-dessous.</p>
      <button class="bouton principal large" type="button" data-action="creer-claude">Créer l'adresse du connecteur</button>`;
  }
  const actionsConnecteur = claude.connecteur ? `<div class="pile">
      <button class="bouton large" type="button" data-action="creer-claude">Nouvelle adresse</button>
      <button class="bouton danger large" type="button" data-action="couper-claude">Couper l'accès de Claude</button></div>` : "";
  const boites = claude.boites.map((b) => `<div class="ligne"><div class="corps"><div class="principal">${h(b.adresse)}</div>
      <div class="second">${b.erreur ? `<span style="color:var(--rouge)">${h(b.erreur)}</span>` : b.derniere_lecture ? `Lue le ${dateFr(b.derniere_lecture.slice(0, 10))} à ${heure(b.derniere_lecture)}` : "Jamais lue"}</div></div>
      <div class="actions"><button class="bouton mini danger" type="button" data-action="retirer-boite" data-id="${b.id}" data-adresse="${h(b.adresse)}">Retirer</button></div></div>`).join("");
  return `<div class="titre-ecran"><h1>Claude</h1>
      <p class="discret">L'app Claude lit tes boîtes mail, en lecture seule, même quand le Mac est éteint.</p></div>
    <div class="carte"><h2>Connecteur</h2>${connecteur}${actionsConnecteur}</div>
    <h2 class="section">Boîtes reliées</h2>
    ${boites ? `<div class="liste">${boites}</div>` : `<p class="discret">Aucune boîte reliée pour l'instant.</p>`}
    <form class="carte" id="form-boite" autocomplete="off">
      <h2>Relier une boîte</h2>
      <label for="adresse-boite">Adresse mail</label>
      <input type="email" id="adresse-boite" name="adresse" required autocapitalize="off" autocorrect="off" placeholder="prenom.nom@gmail.com">
      <label for="mdp-boite">Mot de passe d'application</label>
      <input type="text" id="mdp-boite" name="code_application" class="cle-application" required autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-1p-ignore data-lpignore="true" placeholder="abcd efgh ijkl mnop">
      <p class="discret petit">Pas ton mot de passe habituel : crée-en un sur <strong>myaccount.google.com/apppasswords</strong>, connecté au compte de cette boîte (la validation en deux étapes doit être active).</p>
      <label for="serveur-boite">Serveur IMAP</label>
      <input type="text" id="serveur-boite" name="serveur" value="imap.gmail.com" required autocapitalize="off" autocorrect="off">
      <p class="discret petit">imap.gmail.com pour Gmail et Google Workspace.</p>
      <div class="pile"><button class="bouton ${claude.connecteur ? "principal " : ""}large" type="submit" data-action="relier-boite">Relier la boîte</button></div>
    </form>
    <p class="discret petit">Le mot de passe est vérifié auprès du serveur, puis chiffré dans ton Supabase ; il n'est plus jamais affiché.
      ${claude.mac_en_ligne ? "Le Mac est allumé : Claude a aussi accès aux dossiers comptables." : "Mac éteint : Claude n'a que les boîtes mail (les dossiers comptables reviennent quand le Mac est allumé)."}</p>`;
}

async function relierBoite(bouton) {
  const f = $("form-boite");
  if (!f.reportValidity()) return;
  const cle = f.code_application.value.replace(/\s+/g, "");
  if (/gmail|googlemail/.test(f.serveur.value) && !/^[a-zA-Z]{16}$/.test(cle)) {
    toast(`Un mot de passe d'application Gmail compte 16 lettres ; celui saisi fait ${cle.length} caractères. Colle celui créé sur myaccount.google.com/apppasswords.`, "erreur");
    return;
  }
  bouton.disabled = true;
  toast("Vérification de la boîte…");
  try {
    claude = await gestion("/boites", {
      method: "POST",
      body: JSON.stringify({ adresse: f.adresse.value.trim(), mot_de_passe: cle, serveur: f.serveur.value.trim() }),
    });
    toast("Boîte reliée : Claude peut la lire.", "ok");
    afficher(true);
  } catch (e) {
    toast(`Boîte non reliée : ${e.message}`, "erreur");
  } finally {
    bouton.disabled = false;
  }
}

function ecranReglages() {
  const notifications = etat.notifications;
  const pushPossible = "PushManager" in window && "serviceWorker" in navigator;
  let blocNotifs;
  if (!pushPossible) {
    blocNotifs = `<p class="discret">${ios() && !autonome() ? "Ouvre La Soute depuis son icône sur l'écran d'accueil pour recevoir les notifications." : "Ce navigateur ne reçoit pas les notifications."}</p>`;
  } else if (notifications) {
    blocNotifs = `<p><span class="badge vert">Activées</span></p>
      <p class="discret">Tu es prévenu quand un envoi attend ta validation, quand un client dépose ses pièces et à la fin de chaque passage des agents.</p>
      <div class="pile"><button class="bouton large" type="button" data-action="tester">M'envoyer une notification de test</button>
      <button class="bouton large" type="button" data-action="couper">Couper les notifications</button></div>`;
  } else {
    blocNotifs = `<p class="discret">Sois prévenu dès qu'un envoi attend ta validation, qu'un client dépose ses pièces ou qu'un passage se termine.</p>
      <button class="bouton principal large" type="button" data-action="notifications">Activer les notifications</button>`;
  }
  return `<div class="titre-ecran"><h1>Réglages</h1></div>
    <div class="carte"><h2>Notifications</h2>${blocNotifs}</div>
    <div class="carte"><h2>Mac</h2>
      <p>${macEnLigne() ? `<span class="badge vert">En ligne</span>` : `<span class="badge orange">Hors ligne</span>`}</p>
      <p class="discret">Dernier état reçu : ${majLe ? dateFr(new Date(majLe).toISOString().slice(0, 10)) + " à " + heure(majLe) : "—"}. ${h(etat.cabinet || "")}</p>
      <p class="discret petit">Tes ordres sont chiffrés, exécutés une seule fois et refusés au-delà de 12 h. Le Mac doit être allumé, La Soute ouverte.</p></div>
    <div class="carte"><h2>Cet iPhone</h2>
      <p class="discret">Délier efface la clé de cet iPhone : il n'aura plus accès à rien tant que tu ne le relies pas à nouveau.</p>
      <button class="bouton danger large" type="button" data-action="delier">Délier cet iPhone</button></div>`;
}

// ---------- Actions ----------

function champsMail() {
  const f = $("form-mail");
  return { genre: f.dataset.genre, id: Number(f.dataset.id), destinataire: f.destinataire.value, objet: f.objet.value, texte: f.texte.value };
}

async function activerNotifications() {
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      toast("Notifications refusées : autorise-les dans Réglages › Notifications › La Soute.", "erreur");
      return;
    }
    const enregistrement = await navigator.serviceWorker.ready;
    let abonnement = await enregistrement.pushManager.getSubscription();
    if (!abonnement) {
      abonnement = await enregistrement.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: depuisB64(etat.vapid || session.vapid) });
    }
    await ordonner("abonner", { abonnement: abonnement.toJSON() }, "Activation des notifications…");
  } catch (e) {
    toast(`Notifications impossibles : ${e.message}`, "erreur");
  }
}

async function couperNotifications() {
  try {
    const enregistrement = await navigator.serviceWorker.ready;
    const abonnement = await enregistrement.pushManager.getSubscription();
    if (abonnement) await abonnement.unsubscribe();
  } catch {}
  await ordonner("desabonner");
}

async function agir(bouton) {
  const action = bouton.dataset.action;
  if (action === "dans-safari") {
    sessionStorage.setItem("dans-safari", "1");
    ecranAppairage();
    return;
  }
  if (action === "relier-boite") return relierBoite(bouton);
  if (action === "copier-claude") {
    const champ = $("url-claude");
    champ.select();
    try {
      await navigator.clipboard.writeText(champ.value);
    } catch {
      document.execCommand("copy");
    }
    toast("Adresse copiée.", "ok");
    return;
  }
  bouton.disabled = true;
  try {
    if (action === "recharger-claude") {
      erreurClaude = "";
      claude = null;
      afficher(true);
    } else if (action === "creer-claude") {
      if (claude.connecteur && !confirm("Créer une nouvelle adresse ? L'actuelle cessera aussitôt de fonctionner : il faudra la remplacer dans Claude.")) return;
      const { url } = await gestion("/connecteur", { method: "POST" });
      localStorage.setItem(STOCKAGE_CLAUDE, url);
      claude.connecteur = true;
      toast("Adresse créée : copie-la dans Claude.", "ok");
      afficher(true);
    } else if (action === "couper-claude") {
      if (!confirm("Couper l'accès de Claude ? Le connecteur ne pourra plus rien lire.")) return;
      await gestion("/connecteur", { method: "DELETE" });
      localStorage.removeItem(STOCKAGE_CLAUDE);
      claude.connecteur = false;
      toast("Accès de Claude coupé.", "ok");
      afficher(true);
    } else if (action === "retirer-boite") {
      if (!confirm(`Retirer ${bouton.dataset.adresse} ? Claude ne pourra plus la lire, et son mot de passe est effacé.`)) return;
      claude = await gestion(`/boites?id=${bouton.dataset.id}`, { method: "DELETE" });
      toast("Boîte retirée.", "ok");
      afficher(true);
    } else if (["valider", "enregistrer", "ia", "annuler", "preparer_lot"].includes(action)) {
      const mail = champsMail();
      if (action === "valider") {
        const f = $("form-mail");
        if (!f.reportValidity()) return;
        const qui = mail.destinataire.trim() || "le dossier partagé du comptable";
        if (!confirm(`Envoyer maintenant à ${qui} ?`)) return;
        const r = await ordonner("valider", mail, "Envoi demandé au Mac…");
        if (r.ok) location.hash = "#valider";
      } else if (action === "enregistrer") {
        if ((await ordonner("enregistrer", mail)).ok) modifie = false;
      } else if (action === "ia") {
        const consigne = $("consigne").value.trim();
        if (!consigne) return toast("Écris ce que tu veux changer dans le mail.", "erreur");
        if ((await ordonner("ia", { ...mail, consigne }, "L'IA réécrit le mail sur le Mac (jusqu'à une minute)…")).ok) {
          modifie = false;
          afficher(true);
        }
      } else if (action === "annuler") {
        if (!confirm("Annuler cet envoi ? Il ne sera pas préparé de nouveau automatiquement.")) return;
        if ((await ordonner("annuler", { genre: mail.genre, id: mail.id })).ok) location.hash = "#valider";
      } else {
        await ordonner("preparer_lot", { genre: mail.genre, id: mail.id }, "Le Mac prépare le lot…");
        afficher(true);
      }
    } else if (action === "preparer") {
      const r = await ordonner("preparer", { client_id: Number(bouton.dataset.client), periode: bouton.dataset.periode, quoi: bouton.dataset.quoi }, "Le Mac prépare…");
      if (r.ok) location.hash = "#valider";
    } else if (action === "relever") {
      await ordonner("relever", { client_id: Number(bouton.dataset.client) }, "Le Mac relève les boîtes et la banque…");
    } else if (action === "abandonner") {
      if (!confirm("Marquer cette opération « sans justificatif » ? Elle ne sera plus réclamée.")) return;
      await ordonner("demande", { id: Number(bouton.dataset.id), statut: "abandonnee" });
    } else if (action === "lancer") {
      await ordonner("lancer_agents");
    } else if (action === "pause") {
      if (!confirm("Mettre les agents en pause ? Le passage en cours s'arrête.")) return;
      await ordonner("pause_agents", { pause: true });
    } else if (action === "reprendre") {
      await ordonner("pause_agents", { pause: false });
    } else if (action === "notifications") {
      await activerNotifications();
    } else if (action === "couper") {
      await couperNotifications();
    } else if (action === "tester") {
      await ordonner("tester", {}, "Le Mac envoie la notification…");
    } else if (action === "delier") {
      if (!confirm("Délier cet iPhone ? Il faudra le relier à nouveau depuis le Mac.")) return;
      await ordonner("delier");
      oublier("iPhone délié.");
    }
  } catch (e) {
    if (session) toast(e.message, "erreur");
  } finally {
    bouton.disabled = false;
  }
}

document.addEventListener("click", (e) => {
  const bouton = e.target.closest("button[data-action]");
  if (!bouton) return;
  e.preventDefault();
  agir(bouton);
});

document.addEventListener("submit", (e) => {
  e.preventDefault();
  if (e.target.id === "form-appairage") {
    const code = $("code").value.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length !== 8) {
      $("etat-appairage").textContent = "Le code fait 8 caractères.";
      return;
    }
    appairer(code);
  } else if (e.target.id === "form-boite") {
    agir(e.target.querySelector('[data-action="relier-boite"]'));
  } else if (e.target.id === "form-mail") {
    agir(e.target.querySelector('[data-action="valider"]'));
  }
});

document.addEventListener("input", (e) => {
  if (e.target.closest("#form-mail")) modifie = true;
  if (e.target.id === "code") {
    const brut = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
    e.target.value = brut.length > 4 ? `${brut.slice(0, 4)}-${brut.slice(4)}` : brut;
  }
});

window.addEventListener("hashchange", () => {
  dernierRendu = "";
  modifie = false;
  afficher(true);
  window.scrollTo(0, 0);
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && session) actualiser();
});

$("actualiser").addEventListener("click", () => actualiser(true));

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data && e.data.vue) location.hash = `#${e.data.vue}`;
  });
}

function demarrer() {
  afficher();
  actualiser();
  programmer();
}

if (!RELAIS) {
  $("vue").innerHTML = `<div class="carte"><p>Adresse du relais manquante (config.js).</p></div>`;
} else if (session) {
  demarrer();
} else {
  ecranAppairage();
}
