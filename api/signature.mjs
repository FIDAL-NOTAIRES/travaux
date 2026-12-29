// TRAVAUX — POST /api/signature (29/12/2026, demande de JFD : « je préfère que tu fasses le brouillon avec la bonne mise en
// forme et la création de signature de mail comme on le fait pour les autres applis »).
//
// Rend la SIGNATURE COMMUNE de la personne connectée, lue dans l'annuaire CARNET de serveur à serveur, pour les brouillons
// de courriel de TRAVAUX (demandes à la mairie et au client). Même procédé que MARTEAU, FUSION et ARGOSAdmin : la clé de
// lecture donnée par CARNET à TRAVAUX ne quitte jamais le serveur.
//
// Qui demande : la connexion CARNET de la personne, celle qui ouvre la page (en-tête X-Carnet-Jeton, lu par la page dans
// son adresse « ?acces= », ou à défaut le témoin « travaux_acces » posé par le gardien). CARNET (p_moi) doit la reconnaître ;
// seule la fiche de CETTE personne est rendue, jamais l'annuaire.
//
// Variables d'environnement du projet Vercel « travaux » :
//   CARNET_CLE   obligatoire — clé de lecture créée dans CARNET (onglet « Clés ») pour l'outil TRAVAUX
//   CARNET_URL   facultatif  — adresse de CARNET (défaut : https://carnet-ivory.vercel.app)
//
// Sortie : { personne: { prenom, nom, categorie, courriel, site, sig: { … } } }
//   401 connexion absente ou expirée · 404 personne introuvable ou homonymes · 503 clé absente · 502 CARNET a refusé

const CARNET_DEFAUT = 'https://carnet-ivory.vercel.app';
const plat = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function jetonDe(req) {
  const tete = String(req.headers['x-carnet-jeton'] || '').trim();
  if (tete) return tete;
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)travaux_acces=([^;]+)/);
  try { return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method !== 'POST') return res.status(405).json({ erreur: 'POST attendu' });
    const url = String(process.env.CARNET_URL || CARNET_DEFAUT).replace(/\/+$/, '');
    const cle = process.env.CARNET_CLE || '';
    const jeton = jetonDe(req);
    if (!jeton) return res.status(401).json({ erreur: 'Connexion absente : ouvrez TRAVAUX depuis PLATEFORME ou FIDAL Apps.' });

    // 1) qui est connecté : CARNET reconnaît la connexion
    const rm = await fetch(url + '/api/carnet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'p_moi', jeton }) });
    const dm = await rm.json().catch(() => ({}));
    if (rm.status === 423) return res.status(423).json({ erreur: 'L\'étude est fermée à cette heure.' });
    if (!rm.ok || !dm.personne) return res.status(401).json({ erreur: 'Connexion expirée : rouvrez TRAVAUX depuis PLATEFORME ou FIDAL Apps.' });
    const prenom = dm.personne.prenom || '', nom = dm.personne.nom || '';

    // 2) sa fiche dans l'annuaire, par la clé de lecture de TRAVAUX
    if (!cle) return res.status(503).json({ erreur: 'CARNET n\'est pas branché : variable CARNET_CLE absente sur le projet Vercel « travaux ».' });
    const rl = await fetch(url + '/api/carnet?action=lecture', { headers: { 'X-Carnet-Cle': cle } });
    const dl = await rl.json().catch(() => ({}));
    if (!rl.ok) return res.status(502).json({ erreur: 'CARNET a refusé la lecture — ' + (dl.erreur || 'HTTP ' + rl.status) });
    const memes = (dl.personnes || []).filter((p) => p && p.actif !== false && plat(p.nom) === plat(nom) && plat(p.prenom) === plat(prenom));
    if (!memes.length) return res.status(404).json({ erreur: prenom + ' ' + nom + ' n\'est pas dans l\'annuaire CARNET.' });
    if (memes.length > 1) return res.status(404).json({ erreur: 'Plusieurs fiches CARNET au nom de ' + prenom + ' ' + nom + ' : signature non attribuable.' });
    const p = memes[0];
    return res.status(200).json({ personne: {
      prenom: p.prenom || '', nom: p.nom || '', categorie: p.categorie === 'associe' ? 'associe' : 'collaborateur',
      courriel: p.courriel || '', site: p.site && p.site.nom ? p.site.nom : '',
      // champs de la signature commune des courriels (même rendu que CARNET, MARTEAU et ARGOSAdmin)
      sig: {
        sans_signature: !!p.sans_signature, fonction: p.fonction || '', ligne2: p.ligne2 || '', couleur: p.couleur || '',
        telephone: p.telephone || '', site_tel: p.site && p.site.telephone ? p.site.telephone : '',
        site_adresse: p.site && p.site.adresse ? p.site.adresse : '', site_cp: p.site && p.site.code_postal ? p.site.code_postal : ''
      }
    } });
  } catch (e) {
    console.error('[TRAVAUX] signature', e);
    return res.status(500).json({ erreur: 'Erreur serveur' });
  }
}
