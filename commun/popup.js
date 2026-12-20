/* ============================================================
   Fiche d'espèce en superposition
   ------------------------------------------------------------
   Une seule fiche pour tout le site. Elle s'ouvre depuis :
   - tout élément portant data-fiche="<id du taxon>" ;
   - tout lien vers une page de taxon (…/taxa/<id>), comme la
     photo d'une espèce dans n'importe quel onglet.
   Contenu : quatre photos de même taille, nombre d'observations
   (zone et monde), saisonnalité mensuelle, carte de répartition.
   Ctrl, Maj ou clic molette gardent le lien d'origine.
   ============================================================ */

const FICHE_CACHE = new Map();   // clé → données déjà reçues
const FICHE_NB = 4;
let ficheCourante = 0;
let ficheCarte = null;

function ficheCle(id, quoi) { return `${id}|${quoi}|${etat.qualite}|${etat.zone ? 'z' : ''}${etat.lieux.map(l => l.id).join(',')}`; }

/* Trois chargements indépendants, lancés en parallèle à l'ouverture. Chacun est mis en cache et
   affiche son bloc dès que sa réponse arrive : la fiche n'attend pas la plus lente. */
async function photosFiche(id) {
  const cle = ficheCle(id, 'photos');
  if (FICHE_CACHE.has(cle)) return FICHE_CACHE.get(cle);
  // 30 observations par requête : les photos en prennent quatre, les positions servent à cadrer la carte.
  // Une page tirée au hasard parmi les observations (et non les plus votées, souvent atypiques).
  const p = { taxon_id:id, photos:'true', captive:'false', verifiable:'true',
              per_page:30, order_by:'created_at', locale:langue };
  p.quality_grade = paramQualite(etat.qualite);
  let d = await appel('/observations', { ...p, page:1 }, false, true);
  const pages = Math.min(10, Math.ceil((d.total_results || 0) / 30));
  if (pages > 1) {
    const page = 1 + Math.floor(Math.random() * pages);
    if (page !== 1) d = await appel('/observations', { ...p, page }, false, true);
  }
  const vues = new Set(), liste = [], points = [];
  let nom = '', nomFr = '';
  for (const o of d.results || []) {
    // Les noms ne sont repris que de l'observation de l'espèce elle-même, pas d'un taxon plus fin.
    if (o.taxon && o.taxon.id === id) {
      if (!nom) nom = o.taxon.name || '';
      if (!nomFr) nomFr = o.taxon.preferred_common_name || '';
    }
    const pos = positionObs(o);
    if (pos) points.push(pos);
    const ph = (o.photos || [])[0];
    if (!ph || liste.length >= FICHE_NB) continue;
    const url = ph.medium_url || String(ph.url || '').replace('/square.', '/medium.');
    if (!url || vues.has(url)) continue;
    vues.add(url);
    liste.push({ url, lien: `https://www.inaturalist.org/observations/${o.id}` });
  }
  const r = { photos: liste, nom, nomFr, points };
  FICHE_CACHE.set(cle, r);
  return r;
}

async function compteFiche(id) {
  const cle = ficheCle(id, 'cpt');
  if (FICHE_CACHE.has(cle)) return FICHE_CACHE.get(cle);
  const demandes = [appel('/observations', { taxon_id:id, captive:'false', verifiable:'true', per_page:0 }, false, true)];
  if (etat.zone || etat.lieux.length)
    demandes.push(appel('/observations', { ...filtres(true), taxon_id:id, per_page:0 }, false, true));
  const [monde, zone] = await Promise.all(demandes);
  const r = { monde:monde.total_results, zone: zone ? zone.total_results : null };
  FICHE_CACHE.set(cle, r);
  return r;
}

/* Statut UICN : pris dans l'inventaire quand l'espèce y est, sinon sur sa page (une requête). */
async function uicnFiche(id) {
  const cle = ficheCle(id, 'uicn');
  if (FICHE_CACHE.has(cle)) return FICHE_CACHE.get(cle);
  const local = etat.especes.find(e => e.id === id);
  let code = local ? (local.iucn || null) : undefined;
  if (code === undefined) {
    const d = await appel('/taxa/' + id, { locale:langue }, false, true);
    const cs = d.results && d.results[0] && d.results[0].conservation_status;
    code = (cs && cs.status) || null;
  }
  FICHE_CACHE.set(cle, code);
  return code;
}

async function moisFiche(id) {
  const cle = ficheCle(id, 'mois');
  if (FICHE_CACHE.has(cle)) return FICHE_CACHE.get(cle);
  const d = await appel('/observations/histogram', { taxon_id:id, interval:'month_of_year',
    captive:'false', verifiable:'true' }, false, true);
  const src = (d.results && d.results.month_of_year) || d.results || {};
  const r = Array.from({ length:12 }, (_, i) => +(src[i + 1] ?? src[String(i + 1)] ?? 0));
  FICHE_CACHE.set(cle, r);
  return r;
}

/* Sous-espèces : on demande d'abord la liste des sous-espèces de l'espèce (taxa enfants de rang
   sous-espèce), puis leurs comptes d'observations dans le monde et dans la zone, en une requête
   chacun grâce à la liste d'identifiants. Trois requêtes au plus. */
async function ssFiche(id) {
  const cle = ficheCle(id, 'ss');
  if (FICHE_CACHE.has(cle)) return FICHE_CACHE.get(cle);
  const liste = await appel('/taxa', { parent_id:id, rank:'subspecies', per_page:100, locale:langue }, false, true);
  // species_counts regroupe au niveau de l'espèce : il ne compte pas les sous-espèces. On compte donc
  // chaque sous-espèce à part (total_results d'une requête sans résultat), dans la limite de 25.
  const taxons = (liste.results || []).filter(tx => tx.id).slice(0, 25);
  if (!taxons.length) { FICHE_CACHE.set(cle, []); return []; }
  // Un comptage en échec donne null (affiché « — »), jamais un zéro trompeur. Un seul nouvel essai.
  const compterUn = async (base, id) => {
    for (let essai = 0; essai < 2; essai++) {
      try {
        const d = await appel('/observations', { ...base, taxon_id:id, per_page:0 }, false, true);
        return d.total_results ?? 0;
      } catch (e) {
        console.warn('Sous-espèce ' + id + ' : comptage échoué (essai ' + (essai + 1) + ')', e);
        await new Promise(res => setTimeout(res, 800));
      }
    }
    return null;
  };
  // Par lots de quatre : assez rapide, sans rafale qui dépasserait la limite de débit de l'API.
  const compter = async (base) => {
    const out = [];
    for (let i = 0; i < taxons.length; i += 4) {
      const lot = await Promise.all(taxons.slice(i, i + 4).map(tx => compterUn(base, tx.id)));
      out.push(...lot);
    }
    return out;
  };
  const zoneActive = !!(etat.zone || etat.lieux.length);
  const monde = await compter({ captive:'false', verifiable:'true' });
  const zone = zoneActive ? await compter(filtres(true)) : null;
  const r = taxons.map((tx, n) => ({
    id: tx.id,
    epithete: (tx.name || '').split(' ').pop(),
    latin: tx.name || '',
    monde: monde[n],
    zone: zone ? zone[n] : null,
  })).sort((a, b) => (b.monde ?? -1) - (a.monde ?? -1));
  FICHE_CACHE.set(cle, r);
  return r;
}

function dessinerSousEspeces(liste) {
  if (!liste.length) return `<p>${echap(t('ficheSsAucune'))}</p>`;
  const zone = liste.some(s => s.zone !== null);
  return `<ul class="fiche-ss">${liste.map(s => `<li>
      <a href="https://www.inaturalist.org/taxa/${s.id}" target="_blank" rel="noopener">${echap(t('ficheSsp'))} ${echap(s.epithete)}</a>
      <span class="fiche-ss-n">${s.monde === null ? '—' : nb(s.monde)} ${echap(t('ficheSsMonde'))}${zone && s.zone !== null ? ` · ${s.zone === null ? '—' : nb(s.zone)} ${echap(t('ficheSsZone'))}` : ''}</span>
    </li>`).join('')}</ul>`;
}

/* Titre de la fiche : nom scientifique, nom vernaculaire à côté. */
function setTitre(sci, vern) {
  $('#fiche-titre').innerHTML = `<em>${echap(sci)}</em>` +
    (vern ? ` <span class="fiche-vern">${echap(capitaliser(vern))}</span>` : '');
}

function creerFiche() {
  if ($('#fiche')) return;
  const f = document.createElement('div');
  f.id = 'fiche';
  f.className = 'fiche-fond';
  f.hidden = true;
  f.innerHTML = `<div class="fiche-boite" role="dialog" aria-modal="true" aria-labelledby="fiche-titre">
    <button class="fiche-fermer" id="fiche-fermer" aria-label="${echap(t('ficheFermer'))}">×</button>
    <a class="fiche-lien" id="fiche-lien" target="_blank" rel="noopener"></a>
    <h2 id="fiche-titre" class="fiche-titre"></h2>
    <div class="fiche-compte" id="fiche-compte"></div>
    <div class="fiche-uicn" id="fiche-uicn"></div>
    <div class="fiche-photos" id="fiche-photos"></div>
    <h3 class="fiche-sous">${echap(t('ficheMois'))}</h3>
    <div class="fiche-mois" id="fiche-mois"></div>
    <h3 class="fiche-sous">${echap(t('ficheCarte'))}</h3>
    <div class="fiche-carte" id="fiche-carte"></div>
    <h3 class="fiche-sous">${echap(t('ficheSsTitre'))}</h3>
    <div id="fiche-ss"></div>
  </div>`;
  document.body.appendChild(f);
  f.addEventListener('click', ev => { if (ev.target === f) fermerFiche(); });
  $('#fiche-fermer').addEventListener('click', fermerFiche);
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !f.hidden) fermerFiche(); });
}

function fermerFiche() {
  const f = $('#fiche');
  if (f) f.hidden = true;
  if (ficheCarte) { ficheCarte.remove(); ficheCarte = null; }
  ficheCourante = 0;
}

/* Position d'une observation [lat, lng], floutée ou non selon ce que l'API renvoie. */
function positionObs(o) {
  if (o.geojson && Array.isArray(o.geojson.coordinates)) {
    const [lng, lat] = o.geojson.coordinates;
    if (isFinite(lat) && isFinite(lng)) return [lat, lng];
  }
  if (typeof o.location === 'string') {
    const [lat, lng] = o.location.split(',').map(Number);
    if (isFinite(lat) && isFinite(lng)) return [lat, lng];
  }
  return null;
}

/* Cadre la carte sur les observations de l'espèce ; sans observation localisée, on reste sur la vue
   par défaut (la zone, ou le monde). */
function recadrerFiche(points) {
  if (!ficheCarte || !points || !points.length) return;
  ficheCarte.fitBounds(L.latLngBounds(points), { padding:[24, 24], maxZoom:7 });
}

function dessinerMois(mois) {
  const max = Math.max(1, ...mois);
  const noms = (typeof MOIS !== 'undefined' && MOIS) ? MOIS : [];
  return `<div class="fiche-barres">${mois.map((n, i) => `
    <div class="fiche-barre" title="${n}">
      <i style="height:${Math.round(n / max * 100)}%"></i>
      <span>${echap(String(noms[i] || i + 1).slice(0, 1).toUpperCase())}</span>
    </div>`).join('')}</div>`;
}

function dessinerCarteFiche(id) {
  const div = $('#fiche-carte');
  if (!div || typeof L === 'undefined') { if (div) div.textContent = ''; return; }
  if (ficheCarte) { ficheCarte.remove(); ficheCarte = null; }
  const m = L.map(div, { worldCopyJump:true, scrollWheelZoom:true });
  ficheCarte = m;
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom:18, attribution:'© OpenStreetMap' }).addTo(m);
  // Aire de répartition publiée sur iNaturalist, quand elle existe (sinon la tuile reste vide).
  L.tileLayer(`https://api.inaturalist.org/v1/taxon_ranges/${id}/{z}/{x}/{y}.png`, {
    opacity:0.45, maxZoom:18 }).addTo(m);
  const p = new URLSearchParams({ taxon_id:id, verifiable:'true', captive:'false' });
  p.set('quality_grade', paramQualite(etat.qualite));
  L.tileLayer(`https://api.inaturalist.org/v1/grid/{z}/{x}/{y}.png?${p}`, {
    opacity:0.85, maxZoom:18 }).addTo(m);
  if (etat.zone) {
    m.setView([etat.zone.lat, etat.zone.lng], 7);
    L.circle([etat.zone.lat, etat.zone.lng], { radius:etat.zone.radius * 1000,
      color:'#B4553A', weight:2, fill:false, dashArray:'5 4' }).addTo(m);
  } else {
    m.setView([20, 0], 2);
  }
  setTimeout(() => m.invalidateSize(), 0);
}

async function ouvrirFiche(id, nom) {
  creerFiche();
  ficheCourante = id;
  const f = $('#fiche');
  if (ficheCarte) { ficheCarte.remove(); ficheCarte = null; }
  // Même nom que dans l'inventaire (selon vos réglages d'affichage), sinon celui transmis par le lien.
  const local = etat.especes.find(e => e.id === id);
  setTitre((local ? local.nom : '') || nom || '', local ? local.nomFr : '');
  $('#fiche-lien').href = `https://www.inaturalist.org/taxa/${id}`;
  $('#fiche-lien').textContent = t('ficheVoirINat');
  $('#fiche-compte').textContent = '';
  $('#fiche-uicn').innerHTML = '';
  $('#fiche-ss').innerHTML = `<p>${echap(t('ficheChargement'))}</p>`;
  $('#fiche-photos').innerHTML = `<p>${echap(t('ficheChargement'))}</p>`;
  $('#fiche-mois').innerHTML = `<p>${echap(t('ficheChargement'))}</p>`;
  $('#fiche-carte').innerHTML = '';
  f.hidden = false;
  $('#fiche-fermer').focus();

  // Chaque bloc se remplit dès que sa réponse arrive, si la fiche est toujours celle-ci.
  const pret = (fn) => (cas) => { if (ficheCourante === id) fn(cas); };

  // Les photos d'abord : leur seconde page passe avant le reste de la file.
  const pPhotos = photosFiche(id).then(pret(d => {
    if (!local) setTitre(nom || d.nom || '', d.nomFr || '');
    recadrerFiche(d.points);
    $('#fiche-photos').innerHTML = d.photos.length
      ? d.photos.map(p => `<a class="fiche-photo" href="${echap(p.lien)}" target="_blank" rel="noopener" title="Voir l'observation sur iNaturalist"><img src="${echap(p.url)}" loading="lazy" decoding="async" alt=""></a>`).join('')
      : `<p>${echap(t('ficheAucune'))}</p>`;
  })).catch(() => { if (ficheCourante === id) $('#fiche-photos').innerHTML = `<p>${echap(t('ficheAucune'))}</p>`; });

  const suite = () => {
  uicnFiche(id).then(pret(code => {
    $('#fiche-uicn').innerHTML = code ? pastilleIUCN(code) : '';
  })).catch(() => {});

  // Espèce de l'inventaire : ses comptages sont déjà connus, aucune requête n'est nécessaire.
  const localCompte = etat.especes.find(e => e.id === id);
  const compteP = localCompte && localCompte.nMonde != null
    ? Promise.resolve({ monde: localCompte.nMonde,
                        zone: (etat.zone || etat.lieux.length) ? (localCompte.nZone ?? 0) : null })
    : compteFiche(id);
  compteP.then(pret(c => {
    const txt = [`${nb(c.monde || 0)} ${t('ficheMonde')}`];
    if (c.zone !== null && c.zone !== undefined) txt.push(`${nb(c.zone)} ${t('ficheZone')}`);
    // Responsabilité : même calcul que l'onglet Responsabilité quand l'espèce est dans l'inventaire,
    // sinon à partir des comptages de la fiche (zone / monde).
    const local = etat.especes.find(e => e.id === id);
    let resp = null;
    if (local && local.nMonde > 0 && local.nZone !== undefined) resp = local.nZone / local.nMonde;
    else if (c.zone !== null && c.monde > 0) resp = c.zone / c.monde;
    if (resp !== null) {
      const pct = resp > 0 && resp < 0.01 ? '< 1 %' : Math.round(resp * 100) + ' %';
      txt.push(`${t('ficheResp')} ${pct}`);
    }
    $('#fiche-compte').textContent = txt.join(' · ');
  })).catch(() => {});

  moisFiche(id).then(pret(mois => {
    $('#fiche-mois').innerHTML = mois.some(n => n > 0) ? dessinerMois(mois) : `<p>${echap(t('ficheAucune'))}</p>`;
  })).catch(() => { if (ficheCourante === id) $('#fiche-mois').innerHTML = `<p>${echap(t('ficheAucune'))}</p>`; });  // La carte part après la saisonnalité, puis les sous-espèces.
  dessinerCarteFiche(id);

  ssFiche(id).then(pret(liste => {
    $('#fiche-ss').innerHTML = dessinerSousEspeces(liste);
  })).catch(err => {
    console.warn('Fiche — sous-espèces : échec de la requête', err);
    if (ficheCourante === id) $('#fiche-ss').innerHTML = `<p>${echap(t('ficheSsAucune'))}</p>`;
  });
  };
  pPhotos.finally(() => { if (ficheCourante === id) suite(); });

}

/* Clic : un élément data-fiche, ou un lien vers une page de taxon, ouvre la fiche. */
document.addEventListener('click', ev => {
  if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button) return;
  // Les liens à l'intérieur de la fiche suivent leur adresse : la fiche ne se rouvre pas sur elle-même.
  if (ev.target.closest('#fiche')) return;
  const el = ev.target.closest('[data-fiche], a[href*="inaturalist.org/taxa/"]');
  if (!el) return;
  const id = el.dataset.fiche || ((el.getAttribute('href').match(/\/taxa\/(\d+)/) || [])[1]);
  if (!id) return;
  ev.preventDefault();
  ouvrirFiche(+id, el.dataset.nom || '');
});
