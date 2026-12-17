/* 15/12/2026 (JFD « ok » du 14/12, puis « on code tout ») — GARDIEN de TRAVAUX.
   Le serveur vérifie la connexion CARNET AVANT d'envoyer la page (et donc son code) :
   - la connexion arrive dans l'adresse (?acces=<jeton>, posée par le lanceur et FIDAL Test) ou par le témoin « travaux_acces »
     posé à la visite précédente (navigateur ordinaire ; dans le cadre du lanceur, l'iPhone refuse ce témoin : l'adresse suffit) ;
   - CARNET (p_moi) doit la reconnaître, et la personne avoir TRAVAUX, FIDAL Test ou être administrateur général.
   INTERRUPTEUR : la variable GARDIEN du projet Vercel « travaux ».
     absente ou autre valeur → le gardien laisse tout passer et se contente de noter dans les journaux ce qu'il aurait refusé ;
     « actif » → la page est refusée sans connexion valable.
   Seule la page est gardée ; les appels de l'API (/api/…) ne passent pas ici. */
import { next } from "@vercel/functions";

export const config = { matcher: ["/", "/index.html"] };

const CARNET = "https://carnet-ivory.vercel.app/api/carnet";
const LANCEUR = "https://fidal-apps.vercel.app/";

function lireTemoin(req) {
  const m = (req.headers.get("cookie") || "").match(/(?:^|;\s*)travaux_acces=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}
function refus(motif) {
  const page = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TRAVAUX — accès réservé</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0E2A44;color:#E8EFF5;font:16px/1.5 system-ui,sans-serif}
main{max-width:440px;padding:28px;text-align:center}h1{font-size:22px;margin:0 0 10px}a{display:inline-block;margin-top:16px;padding:10px 18px;border-radius:8px;background:#E3CC7A;color:#0E2A44;font-weight:700;text-decoration:none}</style></head>
<body><main><h1>TRAVAUX est réservé à l'étude</h1><p>${motif}</p><p>Ouvrez TRAVAUX depuis FIDAL Apps ou FIDAL Test, après vous être connecté.</p><a href="${LANCEUR}">Ouvrir FIDAL Apps</a></main></body></html>`;
  return new Response(page, { status: 403, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export default async function middleware(req) {
  const actif = (process.env.GARDIEN || "") === "actif";
  const url = new URL(req.url);
  const jeton = url.searchParams.get("acces") || lireTemoin(req);
  let motif = "";
  if (!jeton) motif = "Aucune connexion n'a été transmise.";
  else {
    try {
      const r = await fetch(CARNET, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "p_moi", jeton }) });
      const d = await r.json().catch(() => ({}));
      const a = d.acces || {};
      if (r.status === 423) motif = "L'étude est fermée à cette heure.";
      else if (!r.ok) motif = "Votre connexion n'est plus valable : reconnectez-vous.";
      else if (!(d.admin_general || a.travaux > 0 || a.fidaltest > 0 || a.fidaltestmaitre > 0)) motif = "TRAVAUX ne vous est pas ouvert.";
    } catch (e) {
      // CARNET muet : on laisse passer plutôt que de bloquer tout le monde (noté dans les journaux)
      console.warn("[gardien] CARNET injoignable", String(e && e.message || e));
      return next();
    }
  }
  if (motif) {
    console.warn("[gardien] " + (actif ? "REFUS" : "aurait refusé (veille)") + " : " + motif);
    if (actif) return refus(motif);
    return next();
  }
  // connexion valable : témoin pour les visites suivantes hors cadre (7 jours au plus, comme la connexion du lanceur)
  return next({ headers: { "set-cookie": `travaux_acces=${encodeURIComponent(jeton)}; Path=/; Max-Age=604800; Secure; HttpOnly; SameSite=None; Partitioned`, "cache-control": "no-store" } });
}
