// TRAVAUX — POST /api/autorisations
//
// Porte serveur de TRAVAUX, ajoutée le 09/11/2026 pour MARTEAU. Elle rend,
// parcelle par parcelle, ce que la page de TRAVAUX calcule déjà :
//   - les autorisations d'urbanisme de la base Sitadel (depuis 2013),
//     lues par le portail de données ouvertes Koumoul : permis de
//     construire et déclarations (logements, locaux), permis d'aménager,
//     permis de démolir ;
//   - l'emprise bâtie de la parcelle selon le plan cadastral et selon la
//     BD TOPO de l'IGN, et l'écart entre les deux (mêmes seuils que la
//     page : 5 %, rien sous 20 m²).
// La « date d'apparition » de la BD TOPO est rendue telle quelle : c'est
// la date d'entrée du bâtiment dans la base de l'IGN, PAS sa date de
// construction (arbitrage du 09/11/2026 : elle ne fonde jamais un orange).
//
// Entrée  : { parcelles: ["14715000AD0811", …] }   (INSEE 5 + préfixe 3
//           + section 2 + numéro 4)
// Sortie  : { interroge_le, parcelles: { "<code>": { statut, … } } }
//           statut : ok | introuvable | erreur
//
// 21/12/2026 — PARIS (arbitrage JFD, option A) :
//   - CORRECTION : Sitadel range Paris sous 75056 (Lyon 69123, Marseille 13055), pas sous
//     l'arrondissement ; on interroge la ville et on garde l'arrondissement lu dans le numéro
//     de dossier (« 075107… »). Avant ce correctif, aucune autorisation n'était trouvée à Paris.
//   - NOUVEAU : « ville_paris » = dossiers du fichier des autorisations de la Ville de Paris
//     (rattachés par l'adresse BAN de la parcelle). Rendus À PART, sans fusion dans
//     « autorisations » : MARTEAU les intégrera selon ses propres règles (bâti ancien, refus,
//     petites déclarations) — étape suivante du chantier.
//
// Limites voulues : 20 parcelles par appel (chacune coûte 12 requêtes à
// Sitadel), 6 requêtes Sitadel et 2 parcelles en même temps, 8 s par
// requête. Une parcelle en échec n'arrête pas les autres.

import * as turf from '@turf/turf';

const KOUMOUL = 'https://opendata.koumoul.com/data-fair/api/v1/datasets/';
const APICARTO = 'https://apicarto.ign.fr/api/cadastre/parcelle';
const WFS = 'https://data.geopf.fr/wfs/ows';
const MAX_PARCELLES = 20;
const PARCELLES_SIMULTANEES = 2;
const SITADEL_SIMULTANEES = 6;
const DELAI = 8000;
const SEUIL_ECART = 0.05;
const SURFACE_MIN = 20;

const JEUX = [
  { id: 'sitadel-logements', type: null, num: 'NUM_DAU', etat: 'ETAT_DAU', famille: 'logements' },
  { id: 'sitadel-locaux',    type: null, num: 'NUM_DAU', etat: 'ETAT_DAU', famille: 'locaux' },
  { id: 'sitadel-pa',        type: 'PA', num: 'NUM_PA',  etat: 'ETAT_PA',  famille: 'aménagement' },
  { id: 'sitadel-pd',        type: 'PD', num: 'NUM_PD',  etat: 'ETAT_PD',  famille: 'démolition' },
];
const ETATS = { 2: 'autorisé', 4: 'annulé', 5: 'commencé', 6: 'terminé' };
const NATURES = { 1: 'nouvelle construction', 2: 'transformation sans extension', 3: 'transformation avec extension',
  4: 'transformation avec diminution', 5: 'extension sans transformation', 6: 'diminution sans transformation' };

// Communes à arrondissements : le cadastre de l'IGN attend le code de la
// ville entière, l'arrondissement à part (même règle qu'URBA).
function codesCadastre(insee) {
  if (/^751(0[1-9]|1\d|20)$/.test(insee)) return { code_insee: '75056', code_arr: insee.slice(2) };
  if (/^6938[1-9]$/.test(insee)) return { code_insee: '69123', code_arr: insee.slice(2) };
  if (/^132(0[1-9]|1[0-6])$/.test(insee)) return { code_insee: '13055', code_arr: insee.slice(2) };
  return { code_insee: insee };
}

async function jget(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), DELAI);
  try {
    const r = await fetch(url, { headers: { Accept: 'application/json' }, signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

// File commune aux requêtes Sitadel : le portail limite les appels.
let actives = 0; const attente = [];
function passer() {
  if (actives >= SITADEL_SIMULTANEES || !attente.length) return;
  actives++; const t = attente.shift();
  t.fn().then(t.res, t.rej).finally(() => { actives--; passer(); });
}
const enFile = (fn) => new Promise((res, rej) => { attente.push({ fn, res, rej }); passer(); });

const d = (x) => (x == null || x === '' ? null : String(x).slice(0, 10));

function communeSitadel(insee) {
  if (/^751(0[1-9]|1\d|20)$/.test(insee)) return { comm: '75056', prefixe: '0' + insee };
  if (/^6938[1-9]$/.test(insee)) return { comm: '69123', prefixe: '0' + insee };
  if (/^132(0[1-9]|1[0-6])$/.test(insee)) return { comm: '13055', prefixe: null }; // pas d'arrondissement dans le numéro
  return { comm: insee, prefixe: null };
}

function normaliser(brut, jeu) {
  return {
    numero: brut[jeu.num] || null,
    source: 'Sitadel',
    type: jeu.type || brut.TYPE_DAU || null,
    famille: jeu.famille,
    etat: ETATS[brut[jeu.etat]] || null,
    depot: d(brut.DR_DEPOT),
    autorise_le: d(brut.DATE_REELLE_AUTORISATION),
    ouverture_chantier: d(brut.DATE_REELLE_DOC),
    achevement_declare: d(brut.DATE_REELLE_DAACT),
    nature: NATURES[brut.NATURE_PROJET_COMPLETEE] || NATURES[brut.NATURE_PROJET_DECLAREE] || null,
    demandeur: brut.DENOM_DEM || null,
  };
}

async function sitadel(insee, section, numero) {
  const sec = section.toUpperCase().replace(/^0+(?=[A-Z])/, '');
  const num = String(parseInt(numero, 10));
  const cs = communeSitadel(insee);
  const taches = [];
  for (const jeu of JEUX) {
    for (const pos of [1, 2, 3]) {
      const p = new URLSearchParams({ size: '100', COMM_eq: cs.comm,
        // 14/12/2026 : Sitadel écrit la même section « C » ou « 0C » selon les années (et parfois « 0658 ») : toutes les écritures
        ['SEC_CADASTRE' + pos + '_in']: [...new Set([sec, sec.padStart(2, '0')])].join(','),
        ['NUM_CADASTRE' + pos + '_in']: [...new Set([num, num.padStart(4, '0')])].join(',') });
      taches.push(enFile(() => jget(KOUMOUL + jeu.id + '/lines?' + p))
        .then((j) => ({ jeu, lignes: (j && j.results) || [] }), () => ({ jeu, erreur: true })));
    }
  }
  const retours = await Promise.all(taches);
  const vues = new Map(); const indisponibles = new Set();
  for (const r of retours) {
    if (r.erreur) { indisponibles.add(r.jeu.famille); continue; }
    for (const brut of r.lignes) {
      if (cs.prefixe && !String(brut[r.jeu.num] || '').startsWith(cs.prefixe)) continue; // autre arrondissement
      const cle = r.jeu.id + '|' + (brut[r.jeu.num] || JSON.stringify(brut).slice(0, 80));
      if (!vues.has(cle)) vues.set(cle, normaliser(brut, r.jeu));
    }
  }
  return {
    autorisations: [...vues.values()].sort((a, b) => (b.autorise_le || '').localeCompare(a.autorise_le || '')),
    indisponibles: [...indisponibles],
  };
}

async function batiments(typename, bb) {
  const url = WFS + '?service=WFS&version=2.0.0&request=GetFeature&typenames=' + typename +
    '&outputFormat=application/json&count=1000&bbox=' + bb[1] + ',' + bb[0] + ',' + bb[3] + ',' + bb[2] +
    ',urn:ogc:def:crs:EPSG::4326';
  return (await jget(url)).features || [];
}

function surParcelle(feats, parcelle) {
  let total = 0; const retenus = [];
  for (const f of feats) {
    let inter = null;
    try { inter = turf.intersect(turf.featureCollection([f, parcelle])); } catch (e) { /* géométrie invalide */ }
    if (inter) { const a = turf.area(inter); if (a > 0.5) { total += a; retenus.push({ f, aire: a }); } }
  }
  return { total, retenus };
}

async function emprises(parcelle) {
  const bb = turf.bbox(parcelle); const m = 0.0005; // ~50 m
  const bbe = [bb[0] - m, bb[1] - m, bb[2] + m, bb[3] + m];
  const [cad, topo] = await Promise.all([
    batiments('CADASTRALPARCELS.PARCELLAIRE_EXPRESS:batiment', bbe),
    batiments('BDTOPO_V3:batiment', bbe),
  ]);
  const A = surParcelle(cad, parcelle), B = surParcelle(topo, parcelle);
  let alerte = false;
  if (A.total < SURFACE_MIN && B.total >= SURFACE_MIN) alerte = true;
  else if (A.total >= SURFACE_MIN && (B.total - A.total) / A.total > SEUIL_ECART) alerte = true;
  return {
    cadastre_m2: Math.round(A.total),
    ign_m2: Math.round(B.total),
    ecart: A.total > 0 ? Math.round(((B.total - A.total) / A.total) * 1000) / 1000 : null,
    ecart_significatif: alerte,
    bati: B.total >= SURFACE_MIN || A.total >= SURFACE_MIN,
    batiments: B.retenus.map(({ f, aire }) => {
      const pr = f.properties || {};
      let app = pr.date_d_apparition ?? null;
      if (app && parseInt(String(app).slice(0, 4), 10) < 1900) app = null; // valeur conventionnelle IGN
      return { aire_m2: Math.round(aire), usage: pr.usage_1 ?? null, apparition_ign: app ? String(app).slice(0, 10) : null };
    }).sort((a, b) => b.aire_m2 - a.aire_m2),
  };
}

/* ---------- VILLE DE PARIS — autorisations d'urbanisme de la Ville (21/12/2026) ----------
   Arbitrage JFD du 21/12/2026 (option A) : pour une parcelle parisienne, les autorisations de la
   Ville de Paris s'ajoutent à Sitadel, sans doublon (numéro de dossier), la source étant dite sur
   chaque ligne. Source : jeu « autorisations-durbanisme-h » d'opendata.paris.fr (licence ODbL,
   mis à jour chaque jour, dossiers depuis le milieu des années 1980 ; PC, PD, PA, déclarations
   préalables, ravalements, refus compris).
   LIMITE DE LA SOURCE : le fichier ne porte NI référence cadastrale NI coordonnées, seulement
   l'arrondissement, le numéro de voirie et le nom de la voie, saisis à la main (« BD », « BLD »,
   « BOULEVARD »…). Le rattachement se fait donc PAR L'ADRESSE :
     1. adresses de la parcelle = points de la Base Adresse Nationale situés DANS la parcelle
        (ou à moins de 2 m de sa limite) ;
     2. dossiers de la Ville à ces adresses, noms de voie et numéros normalisés des deux côtés.
   Un dossier déposé à une autre adresse du même terrain (angle de rue, entrée secondaire non
   numérotée à la BAN) peut donc échapper : la fiche le dit. */
function fabriqueVilleParis(turf, jget) {
  const SOURCE = 'https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/autorisations-durbanisme-h/records';
  const BAN = 'https://api-adresse.data.gouv.fr/reverse/';
  const TOLERANCE_M = 2;
  const PAGES_MAX = 5; // 5 × 100 dossiers par adresse
  const ABREV_TETE = { BD: 'BOULEVARD', BLD: 'BOULEVARD', BOUL: 'BOULEVARD', BVD: 'BOULEVARD', AV: 'AVENUE', AVE: 'AVENUE',
    PL: 'PLACE', R: 'RUE', FG: 'FAUBOURG', FBG: 'FAUBOURG', SQ: 'SQUARE', IMP: 'IMPASSE', PAS: 'PASSAGE', PASS: 'PASSAGE',
    QU: 'QUAI', CHE: 'CHEMIN', CHEM: 'CHEMIN', VLA: 'VILLA', ALL: 'ALLEE', CTE: 'CITE' };
  const GENERIQUES = new Set(['RUE', 'AVENUE', 'BOULEVARD', 'PLACE', 'QUAI', 'IMPASSE', 'PASSAGE', 'VILLA', 'CITE', 'SQUARE',
    'ALLEE', 'CHEMIN', 'FAUBOURG', 'PORT', 'COUR', 'HAMEAU', 'SENTIER', 'VOIE', 'ROUTE', 'RUELLE', 'GALERIE', 'PARVIS',
    'PROMENADE', 'JARDIN', 'DE', 'DU', 'DES', 'LA', 'LE', 'LES', 'L', 'D', 'SAINT', 'SAINTE', 'ET', 'AU', 'AUX', 'EN', 'SUR']);
  const MOIS = { janvier: 1, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, aout: 8, septembre: 9, octobre: 10, novembre: 11, decembre: 12 };

  const estParis = (insee) => /^751(0[1-9]|1\d|20)$/.test(String(insee || ''));
  const sansAccent = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const vide = (x) => x == null || x === '' || x === 'None';
  const deux = (n) => String(n).padStart(2, '0');

  // Nom de voie normalisé : majuscules, sans accents ni ponctuation, abréviations développées
  function voie(s) {
    let t = sansAccent(s).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
    t = t.replace(/^(BIS|TER|QUATER)\s+/, ''); // « BIS  RUE DE GRENELLE » : suffixe égaré dans la voie
    t = t.split(' ').map((w, i) => (i === 0 && ABREV_TETE[w]) ? ABREV_TETE[w] : w === 'ST' ? 'SAINT' : w === 'STE' ? 'SAINTE' : w).join(' ');
    // « RUE DE  RUE DE GRENELLE » : type de voie saisi deux fois
    return t.replace(/^(RUE|AVENUE|BOULEVARD|PLACE|QUAI|IMPASSE|PASSAGE|VILLA|CITE)( (DE|DU|DES|LA|L))? (?=(RUE|AVENUE|BOULEVARD|PLACE|QUAI|IMPASSE|PASSAGE|VILLA|CITE) )/, '');
  }
  const voieCompacte = (s) => voie(s).replace(/ /g, '');
  function motCle(s) {
    const mots = voie(s).split(' ').filter((w) => w.length >= 3 && !GENERIQUES.has(w));
    return (mots.sort((a, b) => b.length - a.length)[0]) || voie(s).split(' ').pop() || '';
  }
  // Suffixe : B/BIS → B, T/TER → T, Q/QUATER → Q
  const suffixe = (s) => { const t = sansAccent(s).toUpperCase(); return !t ? '' : /^B/.test(t) ? 'B' : /^T/.test(t) ? 'T' : /^Q/.test(t) ? 'Q' : t[0]; };
  // Numéro de voirie de la Ville : « 102 », « 102 B », « 1 b - 3 », « 44 A 48 »
  function lireNumero(s) {
    const t = String(s || '').trim();
    const r = t.match(/^(\d+)\s*[A-Za-z]*\s*(?:-|\s[aA]\s)\s*(\d+)/);
    if (r) return { de: +r[1], a: +r[2] };
    const m = t.match(/^(\d+)\s*([A-Za-z]*)/);
    return m ? { n: +m[1], s: suffixe(m[2]) } : null;
  }
  function memeNumero(numVille, adr) {
    const v = lireNumero(numVille); if (!v) return false;
    if (v.de != null) return adr.n >= Math.min(v.de, v.a) && adr.n <= Math.max(v.de, v.a) && (adr.n - v.de) % 2 === 0;
    return v.n === adr.n && v.s === adr.s;
  }
  // Clé de dédoublonnage : « PC 075 107 09 V0268 » (Ville) et « 07510709V0268 » (Sitadel) → 07510709V0268
  const cleDossier = (num) => String(num || '').toUpperCase().replace(/\s+/g, '').replace(/^[A-Z]+(?=\d)/, '');

  function distanceLimite(pt, parcelle) {
    let min = Infinity;
    for (const l of turf.flatten(turf.polygonToLine(parcelle)).features) {
      try { min = Math.min(min, turf.pointToLineDistance(pt, l, { units: 'meters' })); } catch (e) { /* géométrie invalide */ }
    }
    return min;
  }

  // 1. Adresses BAN de la parcelle
  async function adressesParcelle(parcelle) {
    const points = [turf.centroid(parcelle).geometry.coordinates];
    if (turf.area(parcelle) > 4000) { const b = turf.bbox(parcelle); points.push([b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]); }
    const vues = new Map();
    for (const [lon, lat] of points) {
      const j = await jget(BAN + '?lon=' + lon + '&lat=' + lat + '&limit=50&type=housenumber');
      for (const f of (j && j.features) || []) {
        const p = f.properties || {};
        if (!p.id || vues.has(p.id) || !p.housenumber || !p.street) continue;
        const dedans = turf.booleanPointInPolygon(f.geometry, parcelle);
        if (!dedans && distanceLimite(f.geometry, parcelle) > TOLERANCE_M) continue;
        const m = String(p.housenumber).match(/^(\d+)\s*([A-Za-z]*)/);
        if (!m) continue;
        vues.set(p.id, { n: +m[1], s: suffixe(m[2]), voie: p.street, libelle: p.label || (p.housenumber + ' ' + p.street) });
      }
    }
    return [...vues.values()];
  }

  // 2. Dossiers de la Ville à une adresse
  async function dossiersAdresse(insee, adr) {
    const arr = insee.slice(3);
    const cps = arr === '16' ? ['75016', '75116'] : ['750' + arr];
    const cle = motCle(adr.voie).replace(/"/g, '');
    const where = '(' + cps.map((c) => 'arrondissement="' + c + '"').join(' or ') + ')' +
      ' and adresse_du_terrain like "*' + cle + '*"' +
      ' and (numero_voirie_du_terrain like "' + adr.n + '*" or numero_voirie_du_terrain like "*-*" or numero_voirie_du_terrain like "* A *")';
    const cible = voieCompacte(adr.voie);
    const retenus = [];
    for (let page = 0; page < PAGES_MAX; page++) {
      const j = await jget(SOURCE + '?limit=100&offset=' + page * 100 + '&where=' + encodeURIComponent(where));
      const lignes = (j && j.results) || [];
      for (const r of lignes)
        if (voieCompacte(r.adresse_du_terrain) === cible && memeNumero(r.numero_voirie_du_terrain, adr)) retenus.push(r);
      if (lignes.length < 100) break;
    }
    return retenus;
  }

  function etat(dec) {
    if (vide(dec)) return { etat: 'Décision non renseignée', etatCode: 'V0', favorable: false };
    if (/^(Favorable|Accord)/i.test(dec)) return { etat: 'Autorisé', etatCode: '2', favorable: true };
    if (/D[ée]favorable|Rejet/i.test(dec)) return { etat: 'Refusé', etatCode: 'VR', favorable: false };
    if (/Annulation/i.test(dec)) return { etat: 'Annulé', etatCode: '4', favorable: false };
    return { etat: dec, etatCode: 'VX', favorable: false }; // caduc, sans suite, irrecevable, sursis…
  }
  function dateDecision(r) {
    if (vide(r.annee_decision)) return null;
    const m = MOIS[sansAccent(r.mois_decision).toLowerCase()], j = parseInt(r.jour_decision, 10);
    return m && j ? r.annee_decision + '-' + deux(m) + '-' + deux(j) : null;
  }
  function typeDossier(r) {
    const m = String(r.numero_dossier || '').trim().match(/^([A-Z]{2})/i);
    const t = m ? m[1].toUpperCase() : '';
    if (t === 'RV' || /Ravalement/i.test(r.type_dossier)) return 'DP'; // ravalement : déclaration préalable
    return t || '?';
  }

  // Dossier de la Ville → forme commune aux autorisations de TRAVAUX (page et serveur)
  function normaliser(r, adr) {
    const e = etat(r.decision_autorite);
    const decLe = dateDecision(r);
    const desc = vide(r.description_travaux) ? '' : String(r.description_travaux).replace(/\s+/g, ' ').trim(); // 28/12/2026 : « None » écrit par la Ville = pas de description
    return {
      numero: String(r.numero_dossier || '').trim().replace(/^[A-Z]{2}\s+/i, '') || '?', // le type est porté à part
      cle: cleDossier(r.numero_dossier),
      type: typeDossier(r),
      nature_dossier: r.type_dossier || null,
      famille: 'Ville de Paris',
      source: 'Ville de Paris',
      etat: e.etat, etatCode: e.etatCode, favorable: e.favorable,
      decision: { libelle: vide(r.decision_autorite) ? null : r.decision_autorite, date: decLe },
      dates: { depot: vide(r.date_depot) ? null : String(r.date_depot).slice(0, 10), autorisation: e.favorable ? decLe : null, chantier: null, daact: null },
      anneeDepot: vide(r.annee_depot) ? null : String(r.annee_depot).slice(0, 4),
      description: desc.length > 600 ? desc.slice(0, 600) + '…' : desc || null,
      adresse: (vide(r.numero_voirie_du_terrain) ? '' : r.numero_voirie_du_terrain + ' ') + (r.adresse_du_terrain || ''),
      nature: null, surfaces: { habCreee: null, locCreee: null }, terrain: null, indicateurs: [],
      demandeur: { nom: null, siren: null }, parcelles: [], confiance: null, logements: null,
      via: 'adresse ' + adr.libelle, jeu: 'ville-paris'
    };
  }

  /* Point d'entrée : dossiers de la Ville pour une parcelle parisienne (géométrie GeoJSON déjà lue).
     → { adresses: [libellés], dossiers: [...] } ; lève une erreur si la Ville ou la BAN ne répondent pas. */
  async function dossiersParcelle(insee, parcelle) {
    const adresses = await adressesParcelle(parcelle);
    const vus = new Map();
    for (const adr of adresses)
      for (const r of await dossiersAdresse(insee, adr)) {
        const d = normaliser(r, adr);
        if (!vus.has(d.cle)) vus.set(d.cle, d);
      }
    return { adresses: adresses.map((a) => a.libelle), dossiers: [...vus.values()] };
  }

  /* Fusion avec Sitadel (option A) : un dossier présent des deux côtés reste UNE ligne Sitadel,
     enrichie de la décision et de la description de la Ville ; les autres s'ajoutent. */
  function fusionner(sitadel, ville) {
    const parCle = new Map(sitadel.map((a) => [cleDossier(a.numero), a]));
    const ajouts = [];
    for (const v of ville) {
      const s = parCle.get(v.cle);
      if (s) { s.source = 'Sitadel + Ville de Paris'; s.decision = v.decision; s.description = v.description; s.adresse = v.adresse; s.nature_dossier = v.nature_dossier; }
      else ajouts.push(v);
    }
    return sitadel.concat(ajouts);
  }

  return { estParis, dossiersParcelle, fusionner, cleDossier, _test: { voie, voieCompacte, motCle, lireNumero, memeNumero, etat, dateDecision, typeDossier } };
}

const VILLE = fabriqueVilleParis(turf, jget);

async function traiterParcelle(code) {
  const insee = code.slice(0, 5), prefixe = code.slice(5, 8), section = code.slice(8, 10), numero = code.slice(10, 14);
  if (!/^[0-9AB][0-9]{4}$/.test(insee) || !/^\d{4}$/.test(numero)) return { statut: 'erreur', raison: 'identifiant de parcelle illisible' };
  const q = new URLSearchParams({ ...codesCadastre(insee), section, numero });
  if (prefixe && prefixe !== '000') q.set('com_abs', prefixe);

  const [sit, geo] = await Promise.all([
    sitadel(insee, section, numero).catch(() => null),
    jget(APICARTO + '?' + q).then((fc) => (fc.features && fc.features[0]) || null).catch(() => undefined),
  ]);
  let emp = null;
  if (geo) { try { emp = await emprises(geo); } catch (e) { emp = { erreur: 'bâti de l\'IGN injoignable' }; } }
  else if (geo === undefined) emp = { erreur: 'cadastre injoignable' };
  else emp = { erreur: 'parcelle absente du cadastre en ligne' };

  let ville;
  if (VILLE.estParis(insee)) {
    if (geo) ville = await VILLE.dossiersParcelle(insee, geo).catch(() => ({ erreur: 'Ville de Paris ou Base Adresse Nationale injoignable' }));
    else ville = { erreur: 'géométrie de la parcelle indisponible' };
  }

  if (!sit) return { statut: 'erreur', raison: 'base Sitadel injoignable', emprises: emp, ...(ville ? { ville_paris: ville } : {}) };
  return {
    statut: 'ok',
    autorisations: sit.autorisations,
    sitadel_partiel: sit.indisponibles, // familles de la base qui n'ont pas répondu
    emprises: emp,
    ...(ville ? { ville_paris: ville } : {}), // Paris seulement : { adresses, dossiers } ou { erreur }
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ erreur: 'POST attendu' });
  let corps = req.body;
  if (typeof corps === 'string') { try { corps = JSON.parse(corps); } catch { corps = {}; } }
  const demandees = [...new Set((corps?.parcelles ?? []).map((x) => String(x).trim().toUpperCase()).filter(Boolean))];
  if (!demandees.length) return res.status(400).json({ erreur: 'parcelles requises' });

  const lot = demandees.slice(0, MAX_PARCELLES);
  const sortie = {};
  let i = 0;
  const ouvrier = async () => {
    while (i < lot.length) {
      const code = lot[i++];
      try { sortie[code] = await traiterParcelle(code); }
      catch (e) { sortie[code] = { statut: 'erreur', raison: e.message }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARCELLES_SIMULTANEES, lot.length) }, ouvrier));

  return res.status(200).json({
    interroge_le: new Date().toISOString(),
    source: 'base Sitadel (Koumoul) ; plan cadastral et BD TOPO (IGN) ; à Paris, autorisations de la Ville de Paris (licence ODbL) et Base Adresse Nationale',
    non_traitees: demandees.length - lot.length,
    parcelles: sortie,
  });
}
