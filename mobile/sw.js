// La Soute sur iPhone : reçoit les notifications envoyées par le Mac (déjà chiffrées pour cet iPhone par le service push).
// Aucun cache : l'app n'affiche que des données fraîches du relais.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let donnees = {};
  try {
    donnees = e.data ? e.data.json() : {};
  } catch {
    donnees = { texte: e.data ? e.data.text() : "" };
  }
  e.waitUntil((async () => {
    if (typeof donnees.badge === "number" && self.navigator.setAppBadge) {
      try {
        if (donnees.badge > 0) await self.navigator.setAppBadge(donnees.badge);
        else await self.navigator.clearAppBadge();
      } catch {}
    }
    await self.registration.showNotification(donnees.titre || "La Soute", {
      body: donnees.texte || "",
      icon: "icone-192.png",
      data: { vue: donnees.vue || "valider" },
    });
  })());
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const vue = (e.notification.data && e.notification.data.vue) || "valider";
  const adresse = new URL(`./#${vue}`, self.registration.scope).href;
  e.waitUntil((async () => {
    const fenetres = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const fenetre of fenetres) {
      fenetre.postMessage({ vue });
      return fenetre.focus();
    }
    return self.clients.openWindow(adresse);
  })());
});
