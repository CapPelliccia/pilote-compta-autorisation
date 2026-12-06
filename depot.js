// Page de dépôt : le client scanne les tickets et factures papier qui manquent, et ils partent chiffrés.
// La clé de la liste est après le « # » du lien : le navigateur ne l'envoie jamais au serveur.
const PORTAIL = window.PILOTE_PORTAIL;
const params = new URLSearchParams(location.search);
const jeton = params.get("d") || "";
const cleLien = location.hash.slice(1);
let clePublique = null;
let donnees = null;
const envoyees = new Set();
const perdues = new Set(); // tickets que le client sait ne jamais retrouver

// Raccourci iOS « Joindre une facture » : ouvre le vrai scanner de documents de l'iPhone et envoie le PDF.
// Proposé seulement sur iPhone ou iPad, et seulement si son lien iCloud est renseigné dans config.js.
const RACCOURCI = window.PILOTE_RACCOURCI || "";
const NOM_RACCOURCI = "Joindre une facture";
const CLE_RACCOURCI = "depot-raccourci-installe";
const surIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
function memoire(valeur) {
  try {
    if (valeur === undefined) return localStorage.getItem(CLE_RACCOURCI) === "1";
    if (valeur) localStorage.setItem(CLE_RACCOURCI, "1"); else localStorage.removeItem(CLE_RACCOURCI);
  } catch { return false; }
}
const raccourciPossible = () => !!RACCOURCI && surIos;
const modeRaccourci = () => raccourciPossible() && memoire();

const $ = (id) => document.getElementById(id);

function montrer(id) {
  for (const bloc of ["chargement", "invalide", "page"]) $(bloc).hidden = bloc !== id;
}

function invalide(titre, texte) {
  $("invalide-titre").textContent = titre;
  $("invalide-texte").textContent = texte;
  montrer("invalide");
}

function depuisB64(b64) {
  const s = atob(b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function versB64(octets) {
  return new Promise((ok) => {
    const lecteur = new FileReader();
    lecteur.onload = () => ok(String(lecteur.result).split(",", 2)[1]);
    lecteur.readAsDataURL(new Blob([octets]));
  });
}

function euros(v) {
  return new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(v);
}

function dateFr(iso) {
  return iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "";
}

async function dechiffrerListe(bloc) {
  const { iv, donnees: chiffre } = JSON.parse(bloc);
  const cle = await crypto.subtle.importKey("raw", depuisB64(cleLien), "AES-GCM", false, ["decrypt"]);
  const clair = await crypto.subtle.decrypt({ name: "AES-GCM", iv: depuisB64(iv) }, cle, depuisB64(chiffre));
  return JSON.parse(new TextDecoder().decode(clair));
}

async function chiffrerFichier(octets) {
  const cleAes = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await crypto.subtle.importKey("raw", cleAes, "AES-GCM", false, ["encrypt"]);
  const contenu = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, octets);
  const enveloppe = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, clePublique, cleAes);
  return {
    enveloppe: JSON.stringify({ cle: await versB64(enveloppe), iv: await versB64(iv) }),
    donnees: await versB64(contenu),
  };
}

// Scan : la photo du ticket devient une page de PDF, comme un scanner.
// Niveaux étirés et gris neutre pour un fond blanc et une encre bien noire, 2 000 px au plus.
async function versJpeg(fichier, scanner) {
  const image = await createImageBitmap(fichier);
  const echelle = Math.min(1, 2000 / Math.max(image.width, image.height));
  const toile = document.createElement("canvas");
  toile.width = Math.round(image.width * echelle);
  toile.height = Math.round(image.height * echelle);
  const ctx = toile.getContext("2d", { willReadFrequently: scanner });
  ctx.drawImage(image, 0, 0, toile.width, toile.height);
  if (scanner) {
    const pixels = ctx.getImageData(0, 0, toile.width, toile.height);
    const d = pixels.data;
    const histo = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) histo[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8]++;
    const total = d.length / 4;
    let bas = 0, haut = 255, cumul = 0;
    while (bas < 255 && (cumul += histo[bas]) < total * 0.02) bas++;
    cumul = 0;
    while (haut > 0 && (cumul += histo[haut]) < total * 0.10) haut--;
    if (haut - bas < 40) { bas = 0; haut = 255; }
    const table = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) table[v] = 255 * Math.pow(Math.min(1, Math.max(0, (v - bas) / (haut - bas))), 1.2);
    for (let i = 0; i < d.length; i += 4) {
      const g = table[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8];
      d[i] = d[i + 1] = d[i + 2] = g;
    }
    ctx.putImageData(pixels, 0, 0);
  }
  const blob = await new Promise((ok) => toile.toBlob(ok, "image/jpeg", 0.82));
  return { octets: new Uint8Array(await blob.arrayBuffer()), largeur: toile.width, hauteur: toile.height };
}

// PDF minimal : une page par image JPEG, à la largeur d'une feuille A4.
function pdfDepuisJpeg(pages) {
  const morceaux = [];
  const decalages = [];
  let taille = 0;
  const ecrire = (x) => {
    const octets = typeof x === "string" ? new TextEncoder().encode(x) : x;
    morceaux.push(octets);
    taille += octets.length;
  };
  const objet = (n, ...corps) => { decalages[n] = taille; ecrire(`${n} 0 obj\n`); corps.forEach(ecrire); ecrire("\nendobj\n"); };
  ecrire("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  const enfants = pages.map((_, i) => `${3 + i * 3} 0 R`).join(" ");
  objet(1, "<< /Type /Catalog /Pages 2 0 R >>");
  objet(2, `<< /Type /Pages /Kids [${enfants}] /Count ${pages.length} >>`);
  pages.forEach((page, i) => {
    const n = 3 + i * 3;
    const l = 595.28;
    const h = Math.round((l * page.hauteur / page.largeur) * 100) / 100;
    const dessin = `q ${l} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    objet(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${l} ${h}] /Resources << /XObject << /Im0 ${n + 2} 0 R >> >> /Contents ${n + 1} 0 R >>`);
    objet(n + 1, `<< /Length ${dessin.length} >>\nstream\n${dessin}\nendstream`);
    objet(n + 2, `<< /Type /XObject /Subtype /Image /Width ${page.largeur} /Height ${page.hauteur} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.octets.length} >>\nstream\n`, page.octets, "\nendstream");
  });
  const nb = 3 + pages.length * 3;
  const xref = taille;
  ecrire(`xref\n0 ${nb}\n0000000000 65535 f \n`);
  for (let n = 1; n < nb; n++) ecrire(`${String(decalages[n]).padStart(10, "0")} 00000 n \n`);
  ecrire(`trailer\n<< /Size ${nb} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(morceaux, { type: "application/pdf" });
}

// Toute image part en PDF ; un PDF déjà prêt part tel quel.
async function preparer(fichier, scanner) {
  if (!/^image\//.test(fichier.type)) return { octets: await fichier.arrayBuffer(), type: fichier.type, nom: fichier.name };
  try {
    const page = await versJpeg(fichier, scanner);
    const pdf = pdfDepuisJpeg([page]);
    return { octets: await pdf.arrayBuffer(), type: "application/pdf", nom: "scan.pdf" };
  } catch {
    return { octets: await fichier.arrayBuffer(), type: fichier.type, nom: fichier.name };
  }
}

let tu = false;
const t = (vous, toi) => (tu ? toi : vous);

function icone(nom) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "trait");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${nom}`);
  svg.append(use);
  return svg;
}

function element(balise, classe, texte) {
  const e = document.createElement(balise);
  if (classe) e.className = classe;
  if (texte) e.textContent = texte;
  return e;
}

// Une seule action sable à l'écran : « Scanner la facture » sur la prochaine dépense sans ticket.
function majProgression() {
  const total = donnees.operations.length;
  const nbEnvoyes = donnees.operations.filter((o) => envoyees.has(o.ref)).length;
  const nbPerdus = donnees.operations.filter((o) => !envoyees.has(o.ref) && perdues.has(o.ref)).length;
  const faites = nbEnvoyes + nbPerdus;
  $("barre").style.width = `${total ? (100 * faites) / total : 100}%`;
  $("compteur").textContent = `${nbEnvoyes} sur ${total} envoyé${nbEnvoyes > 1 ? "s" : ""}` +
    (nbPerdus ? ` · ${nbPerdus} perdu${nbPerdus > 1 ? "s" : ""}` : "");
  $("fini").hidden = faites < total;
  $("aide").hidden = faites === total;
  $("fini-texte").textContent = nbPerdus
    ? t("Les tickets perdus sont notés : ces dépenses passeront sans justificatif. Vous pouvez fermer cette page.",
        "Les tickets perdus sont notés : ces dépenses passeront sans justificatif. Tu peux fermer cette page.")
    : t("Vos justificatifs sont bien arrivés. Vous pouvez fermer cette page.",
        "Tes justificatifs sont bien arrivés. Tu peux fermer cette page.");
  let suivante = null;
  document.querySelectorAll(".operation").forEach((carte) => {
    const envoyee = envoyees.has(carte.dataset.ref);
    const perdue = !envoyee && perdues.has(carte.dataset.ref);
    const faite = envoyee || perdue;
    carte.classList.toggle("envoyee", envoyee);
    carte.classList.toggle("perdue", perdue);
    const estSuivante = !faite && !suivante;
    if (estSuivante) suivante = carte;
    carte.classList.toggle("suivante", estSuivante);
    carte.querySelector(".scan").classList.toggle("principal", estSuivante);
    carte.querySelector(".scan span").textContent = envoyee ? "Scanner une autre page" : perdue ? "Retrouvé ? Le scanner" : "Scanner la facture";
    const badge = carte.querySelector(".badge");
    badge.hidden = !faite;
    badge.className = `badge ${envoyee ? "vert" : "orange"}`;
    badge.querySelector("span").textContent = envoyee ? "Facture jointe" : "Signalé perdu";
    const boutonPerdu = carte.querySelector(".perdu");
    boutonPerdu.hidden = envoyee;
    boutonPerdu.textContent = perdue ? "Annuler : je l'ai retrouvé" : "Ticket perdu ?";
  });
}

async function envoyer(op, fichiers, carte, scanner) {
  const etat = carte.querySelector(".etat");
  const boutons = carte.querySelectorAll(".bouton");
  boutons.forEach((b) => b.setAttribute("aria-disabled", "true"));
  try {
    for (const [i, fichier] of [...fichiers].entries()) {
      etat.className = "etat";
      etat.textContent = fichiers.length > 1 ? `Envoi ${i + 1} sur ${fichiers.length}…` : "Mise en PDF et envoi…";
      const pret = await preparer(fichier, scanner);
      const chiffre = await chiffrerFichier(pret.octets);
      const r = await fetch(`${PORTAIL}/deposer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ d: jeton, ref: op.ref, nom: pret.nom || "ticket", type: pret.type, ...chiffre }),
      });
      if (!r.ok) {
        const { erreur } = await r.json().catch(() => ({}));
        throw new Error(erreur === "trop_lourd" ? "Fichier trop lourd (12 Mo au plus)." :
          erreur === "close" ? t("Cette page est fermée : votre comptable a reçu tout ce qu'il fallait.", "Cette page est fermée : ton comptable a reçu tout ce qu'il fallait.") :
          t("L'envoi n'a pas abouti. Réessayez dans un instant.", "L'envoi n'a pas abouti. Réessaie dans un instant."));
      }
    }
    envoyees.add(op.ref);
    perdues.delete(op.ref);
    etat.textContent = "";
    majProgression();
    const suivante = document.querySelector(".operation.suivante");
    if (suivante) suivante.scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (e) {
    etat.className = "etat erreur";
    etat.textContent = e.message;
  } finally {
    boutons.forEach((b) => b.removeAttribute("aria-disabled"));
    carte.querySelectorAll("input").forEach((i) => (i.value = ""));
  }
}

function boutonFichier(classe, nomIcone, texte, accept, capture, op, carte) {
  const label = element("label", `bouton ${classe}`);
  label.append(icone(nomIcone));
  if (texte) label.append(element("span", "", texte));
  else label.setAttribute("aria-label", "Envoyer un PDF déjà prêt ou utiliser le scanner de documents de l'iPhone");
  const champ = document.createElement("input");
  champ.type = "file";
  champ.accept = accept;
  if (capture) champ.setAttribute("capture", capture);
  else champ.multiple = true;
  champ.addEventListener("change", () => champ.files.length && envoyer(op, champ.files, carte, classe === "scan"));
  if (classe === "scan") {
    label.addEventListener("click", (e) => {
      if (!modeRaccourci() || label.getAttribute("aria-disabled") === "true") return;
      e.preventDefault();
      lancerRaccourci(op, carte);
    });
  }
  label.append(champ);
  return label;
}

// Le raccourci reçoit l'adresse de dépôt, le jeton et la dépense ; il revient ici une fois le scan envoyé.
function lancerRaccourci(op, carte) {
  const entree = JSON.stringify({ adresse: `${PORTAIL}/deposer-scan`, d: jeton, ref: op.ref });
  const retour = encodeURIComponent(location.href);
  carte.querySelector(".etat").className = "etat";
  carte.querySelector(".etat").textContent = t("Le scanner s'ouvre… Revenez ici une fois le document enregistré.",
    "Le scanner s'ouvre… Reviens ici une fois le document enregistré.");
  location.href = `shortcuts://x-callback-url/run-shortcut?name=${encodeURIComponent(NOM_RACCOURCI)}` +
    `&input=text&text=${encodeURIComponent(entree)}&x-success=${retour}&x-cancel=${retour}&x-error=${retour}`;
}

// Au retour du raccourci (ou de toute autre app), on relit ce qui est arrivé.
async function rafraichir() {
  if (!donnees) return;
  try {
    const r = await fetch(`${PORTAIL}/info?d=${encodeURIComponent(jeton)}`);
    if (!r.ok) return;
    const info = await r.json();
    info.deposes.forEach((ref) => envoyees.add(ref));
    perdues.clear();
    (info.perdus || []).forEach((ref) => perdues.add(ref));
    document.querySelectorAll(".operation .etat").forEach((e) => { if (!e.classList.contains("erreur")) e.textContent = ""; });
    majProgression();
  } catch { /* hors ligne : on réessaiera au prochain retour */ }
}

function majRaccourci() {
  $("raccourci").hidden = !raccourciPossible() || memoire();
  $("raccourci-installer").href = RACCOURCI || "#";
  $("raccourci-texte").textContent = t(
    `Installez une fois le raccourci « ${NOM_RACCOURCI} » : « Scanner la facture » ouvrira directement le scanner de l'iPhone.`,
    `Installe une fois le raccourci « ${NOM_RACCOURCI} » : « Scanner la facture » ouvrira directement le scanner de l'iPhone.`);
  $("aide-photo").textContent = modeRaccourci()
    ? t("Touchez « Scanner la facture » : le scanner de l'iPhone s'ouvre. Cadrez le ticket, enregistrez : le PDF est joint à la bonne dépense.",
        "Touche « Scanner la facture » : le scanner de l'iPhone s'ouvre. Cadre le ticket, enregistre : le PDF est joint à la bonne dépense.")
    : t("Touchez « Scanner la facture », photographiez le ticket à plat et validez : il devient un PDF joint à la bonne dépense.",
        "Touche « Scanner la facture », photographie le ticket à plat et valide : il devient un PDF joint à la bonne dépense.");
  $("sans-raccourci").hidden = !modeRaccourci();
}

// « Ticket perdu » : le client sait qu'il ne l'aura jamais ; la dépense passera sans justificatif.
async function signalerPerdu(op, carte) {
  const perdre = !perdues.has(op.ref);
  if (perdre && !confirm(t(
    `Vous ne retrouverez pas le ticket « ${op.libelle} » ? Votre comptable sera prévenu et la dépense passera sans justificatif.`,
    `Tu ne retrouveras pas le ticket « ${op.libelle} » ? Je serai prévenu et la dépense passera sans justificatif.`))) return;
  const etat = carte.querySelector(".etat");
  const bouton = carte.querySelector(".perdu");
  bouton.disabled = true;
  try {
    const r = await fetch(`${PORTAIL}/perdu`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ d: jeton, ref: op.ref, perdu: perdre }),
    });
    if (!r.ok) throw new Error();
    if (perdre) perdues.add(op.ref); else perdues.delete(op.ref);
    etat.className = "etat";
    etat.textContent = "";
    majProgression();
    const suivante = document.querySelector(".operation.suivante");
    if (perdre && suivante) suivante.scrollIntoView({ behavior: "smooth", block: "center" });
  } catch {
    etat.className = "etat erreur";
    etat.textContent = t("Pas pu l'enregistrer. Réessayez dans un instant.", "Pas pu l'enregistrer. Réessaie dans un instant.");
  } finally {
    bouton.disabled = false;
  }
}

function carteOperation(op) {
  const carte = element("article", "operation");
  carte.dataset.ref = op.ref;
  const ligne = element("div", "ligne");
  const gauche = element("div");
  gauche.append(element("div", "libelle", op.libelle), element("div", "date", `${dateFr(op.date)} · ticket ou facture papier`));
  ligne.append(gauche, element("div", "montant", euros(Math.abs(op.montant))));
  const badge = element("span", "badge vert");
  badge.append(icone("ok"), element("span", "", "Facture jointe"));
  badge.querySelector("svg").style.cssText = "width:14px;height:14px";
  badge.hidden = true;
  const actions = element("div", "actions");
  actions.append(
    boutonFichier("scan", "scan", "Scanner la facture", "image/*", "environment", op, carte),
    boutonFichier("fichier", "fichier", "", "application/pdf,image/*", null, op, carte),
  );
  const pied = element("div", "pied");
  const perdu = element("button", "lien-discret perdu", "Ticket perdu ?");
  perdu.type = "button";
  perdu.addEventListener("click", () => signalerPerdu(op, carte));
  pied.append(perdu);
  carte.append(ligne, badge, actions, element("div", "etat"), pied);
  return carte;
}

async function demarrer() {
  if (!jeton || !cleLien) return invalide("Lien incomplet", "Ouvrez le lien directement depuis le mail de votre comptable.");
  let info;
  try {
    const r = await fetch(`${PORTAIL}/info?d=${encodeURIComponent(jeton)}`);
    if (!r.ok) return invalide("Lien introuvable", "Ce lien n'est pas valide. Demandez à votre comptable de vous en renvoyer un.");
    info = await r.json();
  } catch {
    return invalide("Connexion impossible", "Vérifiez votre connexion internet puis rechargez la page.");
  }
  try {
    donnees = await dechiffrerListe(info.chiffre);
  } catch {
    return invalide("Lien incomplet", "Le lien a été coupé. Ouvrez-le directement depuis le mail de votre comptable.");
  }
  tu = !!donnees.tutoiement;
  if (info.statut !== "ouverte") {
    return invalide("Page fermée", t("Tous les justificatifs sont arrivés, ou ce lien a expiré.",
      "Tous les justificatifs sont arrivés, ou ce lien a expiré."));
  }
  const der = depuisB64(info.cle_publique.replace(/-----[^-]+-----|\s/g, ""));
  clePublique = await crypto.subtle.importKey("spki", der, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  info.deposes.forEach((ref) => envoyees.add(ref));
  (info.perdus || []).forEach((ref) => perdues.add(ref));

  const n = donnees.operations.length;
  const [annee, mois] = (donnees.periode || "").split("-");
  const nomMois = mois ? new Date(+annee, +mois - 1, 1).toLocaleDateString("fr-FR", { month: "long", year: "numeric" }) : "";
  document.title = `${donnees.client} · tickets et factures papier`;
  $("surtitre").textContent = `${donnees.client}${nomMois ? ` · jusqu'à fin ${nomMois}` : ""}`;
  $("titre").textContent = `${n} ticket${n > 1 ? "s" : ""} ou facture${n > 1 ? "s" : ""} papier à scanner`;
  $("explication").textContent = t(
    "Ces dépenses figurent sur votre relevé bancaire mais ne sont pas encore dans votre comptabilité : leur facture n'a été trouvée ni dans vos e-mails ni en PDF. Ce sont sûrement des tickets ou des factures papier remis en caisse.",
    "Ces dépenses figurent sur ton relevé bancaire mais ne sont pas encore dans ta comptabilité : leur facture n'a été trouvée ni dans tes e-mails ni en PDF. Ce sont sûrement des tickets ou des factures papier remis en caisse.");
  $("aide-mail").textContent = t(
    "Les factures reçues par e-mail sont déjà récupérées automatiquement. Celles-ci n'existent qu'en papier.",
    "Les factures reçues par e-mail sont déjà récupérées automatiquement. Celles-ci n'existent qu'en papier.");
  $("introuvable").textContent = t(
    "Un ticket introuvable pour de bon ? Touchez « Ticket perdu ? » sous la dépense. Le petit bouton à droite sert pour une facture déjà en PDF, ou pour le scanner de documents de l'iPhone : Choisir le fichier › ⋯ › Scanner des documents.",
    "Un ticket introuvable pour de bon ? Touche « Ticket perdu ? » sous la dépense. Le petit bouton à droite sert pour une facture déjà en PDF, ou pour le scanner de documents de l'iPhone : Choisir le fichier › ⋯ › Scanner des documents.");
  $("confidentialite").textContent = t(
    "Vos scans sont chiffrés sur ce téléphone avant l'envoi : seul votre comptable peut les lire.",
    "Tes scans sont chiffrés sur ce téléphone avant l'envoi : seul ton comptable peut les lire.");
  const liste = $("operations");
  donnees.operations.forEach((op) => liste.append(carteOperation(op)));
  $("sans-raccourci").textContent = t("Le raccourci ne fonctionne pas ? Utiliser l'appareil photo à la place.",
    "Le raccourci ne fonctionne pas ? Utiliser l'appareil photo à la place.");
  $("sans-raccourci").addEventListener("click", () => { memoire(false); majRaccourci(); });
  $("raccourci-fait").addEventListener("click", () => { memoire(true); majRaccourci(); });
  majRaccourci();
  majProgression();
  montrer("page");
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && rafraichir());
}

demarrer();
