/* ============================================================
   Quiz
   ------------------------------------------------------------
   Difficulté : Facile (25 % des espèces les plus observées), Moyen (50 %),
   Difficile (75 %), Expert (100 %). Photos : 8 par question. Animal : 2 mâles, 2 femelles
   quand annotés, sinon photos quelconques. Plante : 2 fleurs, 2 fruits,
   2 sans fleur ni fruit, 2 au hasard. Les photos viennent d'une page prise
   au hasard parmi les observations, et non des plus votées.
   Réponse : saisie libre, 4 propositions ou 8 propositions. Score : espèce
   4 points, genre 2, famille 1, sinon 0.
   ============================================================ */

const quizReglages = { difficulte: 50, favoriser: true, nombre: 10, mode: 'saisie', vernaculaire: true };   // noms vernaculaires toujours inclus
let quizTirage = null;     // { especes, poolTaille }
let quizQuestions = [];
let quizIndex = 0;
let quizResultats = [];    // index → { points, niveau, reponse }
let quizScore = 0;
const quizCache = new Map();   // index → promesse de { photos, propositions }

const QUIZ_REGNE_PLANTES = 47126;
const QUIZ_ANNOT_SEXE = 9, QUIZ_SEXE_MALE = 10, QUIZ_SEXE_FEMELLE = 11;
const QUIZ_ANNOT_PHENO = 12, QUIZ_FLEUR = 14, QUIZ_FRUIT = 15;
const QUIZ_ANNOT_STADE = 1;   // « Life Stage » : identifiant retrouvé dans la liste des termes d'iNaturalist
let quizStadeLarve = undefined;   // undefined = pas encore demandé ; null = introuvable

/* Identifiant de l'annotation « larve » (stade de vie), lu une seule fois dans les termes contrôlés. */
async function quizLarveId() {
  if (quizStadeLarve !== undefined) return quizStadeLarve;
  try {
    const d = await appel('/controlled_terms', { locale:'en' }, false, false);
    const terme = (d.results || []).find(t => t.label === 'Life Stage');
    const val = terme && (terme.values || []).find(v => v.label === 'Larva');
    quizStadeLarve = val ? val.id : null;
  } catch (e) {
    quizStadeLarve = null;
  }
  return quizStadeLarve;
}

/* ---------- Utilitaires ---------- */

const quizNorm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

function quizMelanger(liste) {
  const a = liste.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/* ---------- Tirage ---------- */

function quizCandidates() {
  return sansAbsorbes(etat.especes.filter(e => e.nZone > 0 && RANGS_ESPECE.has(e.rang)))
    .sort((a, b) => b.nZone - a.nZone);
}

function quizPopulation(liste, pourcent) {
  if (pourcent >= 100) return liste;
  return liste.slice(0, Math.max(1, Math.ceil(liste.length * pourcent / 100)));
}

/* Tirage sans remise. Avec favoriser, chaque espèce est tirée proportionnellement à son nombre d'observations. */
function quizTirer(liste, n, favoriser) {
  const reste = liste.slice();
  const choisies = [];
  while (choisies.length < n && reste.length) {
    let i;
    if (favoriser) {
      const total = reste.reduce((a, e) => a + e.nZone, 0);
      let r = Math.random() * total;
      i = 0;
      while (i < reste.length - 1 && (r -= reste[i].nZone) >= 0) i++;
    } else {
      i = Math.floor(Math.random() * reste.length);
    }
    choisies.push(reste.splice(i, 1)[0]);
  }
  return choisies;
}

function quizPreparer() {
  const population = quizPopulation(quizCandidates(), quizReglages.difficulte);
  const especes = quizTirer(population, quizReglages.nombre, quizReglages.favoriser);
  quizTirage = { especes, poolTaille: population.length };
  quizQuestions = especes;
  quizIndex = 0;
  quizResultats = [];
  quizScore = 0;
  quizCache.clear();
  dessinerQuiz();
}

/* ---------- Photos d'une question ---------- */

const quizEstPlante = e => (e.anc || []).includes(QUIZ_REGNE_PLANTES);

function quizAnnot(o, attribut) {
  const a = (o.annotations || []).find(x => x.controlled_attribute_id === attribut);
  return a ? a.controlled_value_id : null;
}

/* Une page d'observations prise au hasard (et non les plus votées). prio : demande de l'utilisateur. */
async function quizCandidatesPhotos(e, prio) {
  const base = { taxon_id:e.id, photos:'true', captive:'false', verifiable:'true',
                 per_page:50, order_by:'created_at', locale:langue,
                 quality_grade: etat.qualite === 'toutes' ? 'research,needs_id' : 'research' };
  let d = await appel('/observations', { ...base, page:1 }, false, prio);
  const pages = Math.min(10, Math.ceil((d.total_results || 0) / 50));
  if (pages > 1) {
    const page = 1 + Math.floor(Math.random() * pages);
    if (page !== 1) d = await appel('/observations', { ...base, page }, false, prio);
  }
  const vues = new Set(), liste = [];
  for (const o of d.results || []) {
    const ph = (o.photos || [])[0];
    if (!ph) continue;
    const url = ph.medium_url || String(ph.url || '').replace('/square.', '/medium.');
    if (!url || vues.has(url)) continue;
    vues.add(url);
    liste.push({ url,
                 large: ph.large_url || url.replace('/medium.', '/large.'),
                 credit: ph.attribution || '',
                 sexe: quizAnnot(o, QUIZ_ANNOT_SEXE), pheno: quizAnnot(o, QUIZ_ANNOT_PHENO),
                 stade: quizAnnot(o, QUIZ_ANNOT_STADE) });
  }
  return liste;
}

function quizChoisirPhotos(e, photos) {
  const deja = new Set();
  const prendre = (liste, n) => {
    const out = [];
    for (const x of liste) {
      if (out.length >= n) break;
      if (!deja.has(x.url)) { out.push(x); deja.add(x.url); }
    }
    return out;
  };
  let choisies;
  if (quizEstPlante(e)) {
    const fleurs = photos.filter(x => x.pheno === QUIZ_FLEUR);
    const fruits = photos.filter(x => x.pheno === QUIZ_FRUIT);
    const sans = photos.filter(x => x.pheno !== null && x.pheno !== QUIZ_FLEUR && x.pheno !== QUIZ_FRUIT);
    choisies = [...prendre(fleurs, 2), ...prendre(fruits, 2), ...prendre(sans, 2)];
    choisies = [...choisies, ...prendre(quizMelanger(photos), 8 - choisies.length)];
    return choisies.slice(0, 8);
  }
  const males = photos.filter(x => x.sexe === QUIZ_SEXE_MALE);
  const femelles = photos.filter(x => x.sexe === QUIZ_SEXE_FEMELLE);
  // Une larve, quand iNaturalist en a une pour cette espèce, prend une place de l'animal.
  const larves = photos.filter(x => quizStadeLarve && x.stade === quizStadeLarve);
  choisies = [...prendre(males, 2), ...prendre(femelles, 2), ...prendre(larves, 1)];
  choisies = [...choisies, ...prendre(quizMelanger(photos), 8 - choisies.length)];
  return choisies.slice(0, 8);
}

/* ---------- Noms ---------- */

function quizAncetre(e, rang) {
  for (const id of (e.anc || [])) {
    const a = etat.ancetres.get(id);
    if (a && a.rang === rang) return { id, nom: a.nom };
  }
  return null;
}

const quizGenre = e => quizAncetre(e, 'genus');
const quizFamille = e => quizAncetre(e, 'family');
const quizVern = e => e.nomFr ? capitaliser(e.nomFr) : '';

/* Nom en bloc (propositions) : scientifique, puis vernaculaire dessous si l'option est active. */
function quizLibelle(e) {
  const vern = quizReglages.vernaculaire && e.nomFr ? `<span class="quiz-vern">${echap(quizVern(e))}</span>` : '';
  return `<span class="quiz-sci"><em>${echap(e.nom)}</em></span>${vern}`;
}

/* Nom sur une ligne : « Egretta garzetta (Aigrette garzette) ». */
function quizLigne(e) {
  const vern = quizReglages.vernaculaire && e.nomFr ? ` (${echap(quizVern(e))})` : '';
  return `<em>${echap(e.nom)}</em>${vern}`;
}

function quizAccepte(e, n) {
  if (n === quizNorm(e.nom)) return true;
  return quizReglages.vernaculaire && !!e.nomFr && n === quizNorm(e.nomFr);
}

/* ---------- Propositions ----------
   Pour chaque question, la composition des leurres est tirée au hasard : un nombre d'espèces du
   même genre, un nombre d'un autre genre de la même famille, et le reste pris au hasard parmi
   les autres espèces. Les bornes : 4 propositions (3 leurres) ou 8 (7 leurres). Quand un groupe
   ne compte pas assez d'espèces, le reste est complété au hasard. */
const quizEntier = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

/* Tirage pondéré : renvoie k avec la probabilité weights[k] (les poids n'ont pas à faire 1). */
function quizTiragePondere(poids) {
  const total = poids.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let k = 0; k < poids.length; k++) { r -= poids[k]; if (r < 0) return k; }
  return poids.length - 1;
}

/* Composition des leurres. Les valeurs proches de vos règles sont les plus probables, mais aucune
   n'est fixe : sinon le motif finit par être repéré.
   4 propositions (3 leurres) : même genre, même famille (autre genre), autre famille.
   8 propositions (7 leurres) : 2, 2, 2, puis 1 au hasard — chaque nombre varie autour de sa cible. */
const QUIZ_POIDS = {
  4: { genre: [1, 5, 2], famille: [1, 5, 2] },
  8: { genre: [1, 3, 4, 2], famille: [1, 3, 4, 2], autre: [1, 2, 4, 2] },
};

function quizPropositions(e, n) {
  const g = quizGenre(e), f = quizFamille(e);
  // Leurres : toutes les espèces de l'inventaire, même non vues dans la zone.
  const base = etat.especes.filter(x => x.id !== e.id && RANGS_ESPECE.has(x.rang) && x.nom !== e.nom);
  const dansGenre = x => !!g && (x.anc || []).includes(g.id);
  const dansFam = x => !!f && (x.anc || []).includes(f.id);
  const leurresN = n - 1;
  const poids = QUIZ_POIDS[n >= 8 ? 8 : 4];

  const memeGenre = quizMelanger(base.filter(dansGenre));
  const memeFam = quizMelanger(base.filter(x => dansFam(x) && !dansGenre(x)));
  const autreFam = quizMelanger(base.filter(x => !dansFam(x)));

  const prises = new Set(), leurres = [];
  const prendre = (liste, k) => {
    for (const x of liste) {
      if (k <= 0 || leurres.length >= leurresN) break;
      if (!prises.has(x.id)) { prises.add(x.id); leurres.push(x); k--; }
    }
  };

  // Piège : deux ou trois leurres d'un même genre qui n'est PAS celui de la réponse. Tiré d'abord,
  // pour que la place soit réservée même quand les autres catégories sont nombreuses.
  const parGenre = new Map();
  for (const x of base) {
    if (dansGenre(x)) continue;
    const gId = (x.anc || []).find(id => { const a = etat.ancetres.get(id); return a && a.rang === 'genus'; });
    if (gId == null) continue;
    if (!parGenre.has(gId)) parGenre.set(gId, []);
    parGenre.get(gId).push(x);
  }
  const groupes = [...parGenre.values()].filter(l => l.length >= 2);
  if (groupes.length && leurresN >= 3 && Math.random() < 0.35) {
    const groupe = quizMelanger(groupes[Math.floor(Math.random() * groupes.length)]);
    prendre(groupe, Math.min(leurresN - 1, 2 + quizTiragePondere([2, 1])));   // 2 ou 3
  }

  // Le reste : même genre, même famille (autre genre), autre famille, selon les poids.
  const restant = leurresN - leurres.length;
  let kg = Math.min(quizTiragePondere(poids.genre), memeGenre.length, restant);
  let kf = Math.min(quizTiragePondere(poids.famille), memeFam.length, restant - kg);
  let ka = poids.autre ? Math.min(quizTiragePondere(poids.autre), autreFam.length, restant - kg - kf) : 0;
  prendre(memeGenre, kg);
  prendre(memeFam, kf);
  prendre(autreFam, ka);
  prendre(quizMelanger(base), leurresN - leurres.length);   // le reste, au hasard
  return quizMelanger([e, ...leurres]);
}

function quizEvaluerSaisie(e, texte) {
  const n = quizNorm(texte);
  // Sans réponse, la question compte comme fausse (0 point).
  if (!n) return { points: 0, niveau: 'faux' };
  if (quizAccepte(e, n)) return { points: 4, niveau: 'espece' };
  const g = quizGenre(e);
  // Genre juste : le premier mot est le genre, même si l'épithète qui suit est fausse.
  if (g && (n === quizNorm(g.nom) || n.split(' ')[0] === quizNorm(g.nom))) return { points: 2, niveau: 'genre' };
  const f = quizFamille(e);
  if (f && n === quizNorm(f.nom)) return { points: 1, niveau: 'famille' };
  return { points: 0, niveau: 'faux' };
}

function quizEvaluerChoix(e, choisi) {
  if (choisi.id === e.id) return { points: 4, niveau: 'espece' };
  const g = quizGenre(e), f = quizFamille(e);
  if (g && (choisi.anc || []).includes(g.id)) return { points: 2, niveau: 'genre' };
  if (f && (choisi.anc || []).includes(f.id)) return { points: 1, niveau: 'famille' };
  return { points: 0, niveau: 'faux' };
}

/* ---------- Préchargement ---------- */

function quizNbPropositions() { return quizReglages.mode === 'qcm8' ? 8 : 4; }

/* Une question (photos et propositions), chargée une seule fois. prio : demande de l'utilisateur. */
function quizCharger(i, prio) {
  if (i < 0 || i >= quizQuestions.length) return null;
  if (!quizCache.has(i)) {
    const e = quizQuestions[i];
    const p = (async () => {
      if (!quizEstPlante(e)) await quizLarveId();   // pour les animaux : la larve, si elle existe
      const brutes = await quizCandidatesPhotos(e, prio);
      return { photos: quizChoisirPhotos(e, brutes), propositions: quizPropositions(e, quizNbPropositions()) };
    })();
    p.catch(() => {});
    quizCache.set(i, p);
  }
  return quizCache.get(i);
}

/* ---------- Zoom ---------- */

let quizZ = { s: 1, x: 0, y: 0, glisse: null };

function quizZoomReset() { quizZ = { s: 1, x: 0, y: 0, glisse: null }; appliquerZoom(); }

function appliquerZoom() {
  const img = $('#quiz-zoom img');
  if (img) img.style.transform = `translate(${quizZ.x}px, ${quizZ.y}px) scale(${quizZ.s})`;
  const z = $('#quiz-zoom');
  if (z) z.classList.toggle('zoome', quizZ.s > 1);
}

function quizZoom(url, credit) {
  let z = $('#quiz-zoom');
  if (!z) {
    z = document.createElement('div');
    z.id = 'quiz-zoom';
    z.className = 'quiz-zoom';
    z.innerHTML = `<div class="quiz-cadre"><img alt="" draggable="false"></div><p class="quiz-credit"></p>`;
    document.body.appendChild(z);
    const cadre = z.querySelector('.quiz-cadre');
    const img = z.querySelector('img');

    z.addEventListener('click', ev => { if (ev.target === z) z.hidden = true; });
    document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !z.hidden) z.hidden = true; });

    cadre.addEventListener('wheel', ev => {
      if (z.hidden) return;
      ev.preventDefault();
      const r = cadre.getBoundingClientRect();
      const px = ev.clientX - r.left, py = ev.clientY - r.top;
      const ancien = quizZ.s;
      const nouveau = Math.min(6, Math.max(1, ancien * (ev.deltaY < 0 ? 1.25 : 1 / 1.25)));
      quizZ.x = px - (px - quizZ.x) * (nouveau / ancien);
      quizZ.y = py - (py - quizZ.y) * (nouveau / ancien);
      quizZ.s = nouveau;
      if (quizZ.s === 1) { quizZ.x = 0; quizZ.y = 0; }
      appliquerZoom();
    }, { passive:false });

    cadre.addEventListener('pointerdown', ev => {
      if (quizZ.s <= 1) return;
      quizZ.glisse = { x: ev.clientX - quizZ.x, y: ev.clientY - quizZ.y };
      cadre.setPointerCapture(ev.pointerId);
    });
    cadre.addEventListener('pointermove', ev => {
      if (!quizZ.glisse) return;
      quizZ.x = ev.clientX - quizZ.glisse.x;
      quizZ.y = ev.clientY - quizZ.glisse.y;
      appliquerZoom();
    });
    const fin = () => { quizZ.glisse = null; };
    cadre.addEventListener('pointerup', fin);
    cadre.addEventListener('pointercancel', fin);
    cadre.addEventListener('dblclick', quizZoomReset);
    img.addEventListener('dragstart', ev => ev.preventDefault());
  }
  quizZoomReset();
  z.querySelector('img').src = url;
  z.querySelector('.quiz-credit').textContent = credit || '';
  z.hidden = false;
}

/* ---------- Paramétrage ---------- */

function dessinerQuiz() {
  const v = $('#v-quiz');
  if (!v) return;
  const vc = $('#volet-chargement');
  if (quizTirage && quizQuestions.length) { if (vc) vc.hidden = true; dessinerQuestion(); return; }
  if (vc) vc.hidden = false;
  const r = quizReglages;
  const charge = etat.especes.length > 0;
  const radios = (nom, valeurs, courante) => valeurs.map(([val, lib]) =>
    `<label class="pastille"><input type="radio" name="${nom}" value="${val}"${courante === val ? ' checked' : ''}><span>${lib}</span></label>`).join('');
  v.innerHTML = `
    <div class="panneau">
      <div class="champs">
        <div>
          <span class="tit">Difficulté</span>
          <div class="quiz-choix">${radios('q-difficulte', [[25, 'Facile'], [50, 'Moyen'], [75, 'Difficile'], [100, 'Expert']], r.difficulte)}</div>
          <p class="note">Part des espèces les plus observées : Facile 25 % · Moyen 50 % · Difficile 75 % · Expert 100 %.</p>
        </div>
        <div>
          <span class="tit">Nombre de questions</span>
          <div class="quiz-choix">${radios('q-nombre', [[10, '10'], [20, '20'], [50, '50']], r.nombre)}</div>
          <label class="quiz-interrupteur"><input type="checkbox" id="q-favoriser"${r.favoriser ? ' checked' : ''}>
            <span>Favoriser les espèces les plus communes</span></label>
        </div>
        <div>
          <span class="tit">Réponse</span>
          <div class="quiz-choix">${radios('q-mode', [['saisie', 'Saisie libre'], ['qcm4', '4 propositions'], ['qcm8', '8 propositions']], r.mode)}</div>
        </div>
      </div>
      <div class="barre-actions">
        <button class="primaire" id="q-preparer"${charge ? '' : ' disabled'}>Préparer le quiz</button>
        <span class="etat">${charge
          ? `${etat.especes.length} espèces dans l'inventaire chargé`
          : 'Charge un inventaire pour préparer le quiz'}</span>
      </div>
    </div>`;

  v.querySelectorAll('input[name="q-difficulte"]').forEach(b =>
    b.addEventListener('change', e => { if (e.target.checked) r.difficulte = +e.target.value; }));
  v.querySelectorAll('input[name="q-nombre"]').forEach(b =>
    b.addEventListener('change', e => { if (e.target.checked) r.nombre = +e.target.value; }));
  v.querySelectorAll('input[name="q-mode"]').forEach(b =>
    b.addEventListener('change', e => { if (e.target.checked) r.mode = e.target.value; }));
  $('#q-favoriser').addEventListener('change', e => { r.favoriser = e.target.checked; });
  $('#q-preparer').addEventListener('click', quizPreparer);
}

/* ---------- Question ---------- */

/* Une question passée sans réponse vaut 0 point. On ne revient jamais sur une question passée. */
function quizCloturer(i) {
  if (!quizResultats[i]) quizResultats[i] = { points: 0, niveau: 'faux', reponse: '' };
}
function quizCloturerTout() {
  quizQuestions.forEach((_, k) => quizCloturer(k));
}

async function dessinerQuestion() {
  const v = $('#v-quiz');
  if (quizTirage && quizIndex >= quizQuestions.length) { dessinerBilanFinal(); return; }
  const i = quizIndex, e = quizQuestions[i], n = quizQuestions.length;
  v.innerHTML = `
    <div class="quiz-question">
      <div class="quiz-entete">
        <button class="discret" id="q-retour">← Paramètres</button>
        <span class="quiz-compteur">Question ${i + 1} / ${n}</span>
        <span class="quiz-score">Score : ${quizScore}</span>
        <button class="primaire" id="q-bilan-direct">Bilan ›</button>
      </div>
      <div class="quiz-photos" id="q-photos"><p class="quiz-chargement">Chargement des photos…</p></div>
      <section class="quiz-reponse-cadre" aria-label="Réponse">
        <h3 class="quiz-reponse-titre">Ta réponse</h3>
        <div id="q-reponse"></div>
      </section>
      <div class="quiz-nav">
        <button class="primaire" id="q-suiv">${i >= n - 1 ? 'Bilan final ›' : 'Suivante ›'}</button>
      </div>
    </div>`;
  $('#q-retour').addEventListener('click', () => { quizTirage = null; quizQuestions = []; dessinerQuiz(); });
  $('#q-bilan-direct').addEventListener('click', () => { quizCloturerTout(); quizIndex = n; dessinerQuestion(); });
  $('#q-suiv').addEventListener('click', () => {
    quizCloturer(i);   // question passée sans réponse : 0 point
    if (quizIndex >= n - 1) { quizIndex = n; dessinerQuestion(); return; }
    quizIndex++; dessinerQuestion();
  });

  let donnees;
  try { donnees = await quizCharger(i, true); }
  catch (err) {
    if (quizIndex === i) $('#q-photos').innerHTML = '<p class="quiz-chargement">Photos indisponibles pour cette question.</p>';
    return;
  }
  if (quizIndex !== i || quizQuestions[i] !== e) return;

  $('#q-photos').innerHTML = donnees.photos.length
    ? donnees.photos.map(p => `<button type="button" class="quiz-vignette" data-zoom="${echap(p.large)}" data-credit="${echap(p.credit)}" aria-label="Agrandir">
        <img src="${echap(p.url)}" loading="lazy" decoding="async" alt=""></button>`).join('')
    : '<p class="quiz-chargement">Aucune photo disponible.</p>';
  $('#q-photos').querySelectorAll('[data-zoom]').forEach(b =>
    b.addEventListener('click', () => quizZoom(b.dataset.zoom, b.dataset.credit)));

  dessinerReponse(i, e, donnees.propositions, quizResultats[i]);
  quizCharger(i + 1, false);   // la question suivante se charge pendant qu'on répond
}

/* Suggestions de la saisie, à partir de toutes les espèces de l'inventaire :
   - tant qu'aucun espace n'est tapé : seulement les genres qui commencent par le texte ;
   - après l'espace (le genre est entré) et dès la première lettre de l'espèce : les espèces de
     ce genre, en nom scientifique entier et en nom vernaculaire, qui commencent par le texte. */
function quizSuggestionsSaisie(brut) {
  const n = quizNorm(brut);
  if (!n) return [];
  const texte = brut.replace(/^\s+/, '');
  if (!/\s/.test(texte)) {
    const genres = new Map();
    for (const e of etat.especes) {
      const g = (e.nom || '').split(' ')[0];
      if (g && !genres.has(quizNorm(g))) genres.set(quizNorm(g), g);
    }
    return [...genres.entries()].filter(([k]) => k.startsWith(n)).slice(0, 8)
      .map(([, g]) => ({ valeur: g + ' ', affiche: g, sous: 'genre' }));
  }
  // Genre entré et espace tapé, mais pas encore de lettre de l'espèce : aucune suggestion.
  if (!texte.slice(texte.indexOf(' ') + 1).trim()) return [];
  const genre = quizNorm(texte.split(/\s+/)[0]);
  const liste = [];
  for (const e of etat.especes) {
    if (quizNorm((e.nom || '').split(' ')[0]) !== genre) continue;
    if (quizNorm(e.nom).startsWith(n)) liste.push({ valeur: e.nom, affiche: e.nom, sous: e.nomFr ? capitaliser(e.nomFr) : '' });
    if (e.nomFr && quizNorm(e.nomFr).startsWith(n)) liste.push({ valeur: capitaliser(e.nomFr), affiche: capitaliser(e.nomFr), sous: e.nom });
  }
  return liste.slice(0, 8);
}

function dessinerReponse(i, e, propositions, deja) {
  const zone = $('#q-reponse');
  if (deja) { zone.innerHTML = quizBilanQuestion(e, deja); return; }

  if (quizReglages.mode.startsWith('qcm')) {
    zone.innerHTML = `<div class="quiz-options quiz-options-${propositions.length}">${propositions.map((x, k) =>
      `<button class="quiz-option" data-k="${k}">${quizLibelle(x)}</button>`).join('')}</div>`;
    zone.querySelectorAll('[data-k]').forEach(b => b.addEventListener('click', () => {
      const choisi = propositions[+b.dataset.k];
      valider(i, e, quizEvaluerChoix(e, choisi), choisi.nom + (choisi.nomFr && quizReglages.vernaculaire ? ' (' + quizVern(choisi) + ')' : ''));
    }));
    return;
  }
  zone.innerHTML = `<div class="quiz-saisie">
      <div class="quiz-champ">
        <input type="text" id="q-saisie" placeholder="Genre, puis espèce (nom scientifique ou vernaculaire)" autocomplete="off">
        <div class="quiz-suggest" id="q-suggest" hidden></div>
      </div>
      <button class="primaire" id="q-valider">Valider</button>
    </div>`;
  const champ = $('#q-saisie'), liste = $('#q-suggest');
  const afficher = () => {
    const sug = quizSuggestionsSaisie(champ.value);
    liste.innerHTML = sug.map((x, k) => `<button type="button" class="quiz-sug" data-k="${k}"><span>${echap(x.affiche)}</span>${x.sous ? `<span class="quiz-sug-sous">${echap(x.sous)}</span>` : ''}</button>`).join('');
    liste.hidden = !sug.length;
    liste.querySelectorAll('[data-k]').forEach(b => b.addEventListener('mousedown', ev => {
      ev.preventDefault();   // garde le focus dans le champ
      champ.value = sug[+b.dataset.k].valeur;
      afficher();
      champ.focus();
    }));
  };
  champ.addEventListener('input', afficher);
  champ.addEventListener('blur', () => { setTimeout(() => { liste.hidden = true; }, 150); });
  champ.addEventListener('focus', afficher);
  const saisir = () => {
    const txt = $('#q-saisie').value;
    valider(i, e, quizEvaluerSaisie(e, txt), txt.trim());
  };
  $('#q-valider').addEventListener('click', saisir);
  // Entrée valide toujours le texte tapé, même quand la liste de suggestions est ouverte.
  champ.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' && ev.keyCode !== 13) return;
    if (ev.isComposing) return;   // saisie d'un caractère composé : on attend la fin
    ev.preventDefault();
    liste.hidden = true;
    saisir();
  });
  $('#q-saisie').focus();
}

function valider(i, e, resultat, reponse) {
  quizResultats[i] = { points: resultat.points, niveau: resultat.niveau, reponse };
  quizScore += resultat.points;
  const s = $('.quiz-score'); if (s) s.textContent = 'Score : ' + quizScore;
  $('#q-reponse').innerHTML = quizBilanQuestion(e, quizResultats[i]);
}

const QUIZ_LIBELLE_NIVEAU = {
  espece: 'Espèce trouvée : 4 points.',
  genre: 'Genre trouvé : 2 points.',
  famille: 'Famille trouvée : 1 point.',
  faux: 'Pas cette fois : 0 point.',
  rien: 'Pas de réponse : 0 point.',
};

function quizBilanQuestion(e, r) {
  const fam = quizFamille(e);
  return `<div class="quiz-bilan quiz-p${r.points}">
    <p class="quiz-verdict">${echap(QUIZ_LIBELLE_NIVEAU[r.niveau] || '')}</p>
    <p class="quiz-c-etait">C'était ${quizLigne(e)}${fam ? ` <span class="quiz-famille">de la famille des <strong>${echap(fam.nom)}</strong></span>` : ''}</p>
    ${r.reponse ? `<p class="note">Ta réponse : ${echap(r.reponse)}</p>` : ''}
  </div>`;
}

/* ---------- Bilan final ---------- */

/* Couleur du score : rouge (0 %), jaune (50 %), vert (100 %), éclaircie pour le dégradé. */
function quizCouleurScore(pct) {
  const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const ROUGE = hex('#C0392B'), JAUNE = hex('#E0B81E'), VERT = hex('#2E8B57');
  const [a, b, t] = pct < 50 ? [ROUGE, JAUNE, pct / 50] : [JAUNE, VERT, (pct - 50) / 50];
  const c = a.map((v, k) => Math.round(v + (b[k] - v) * t));
  const clair = c.map(v => Math.round(v + (255 - v) * 0.35));
  return { c: `rgb(${c.join(',')})`, clair: `rgb(${clair.join(',')})` };
}

function dessinerBilanFinal() {
  const v = $('#v-quiz');
  const n = quizQuestions.length;
  const faits = quizResultats.filter(Boolean);
  const max = 4 * n;
  const compte = niv => faits.filter(r => r.niveau === niv).length;
  const rates = n - compte('espece') - compte('genre') - compte('famille');
  const pct = max ? Math.round(quizScore / max * 100) : 0;
  const coul = quizCouleurScore(pct);
  const lignes = quizQuestions.map((e, k) => {
    const r = quizResultats[k];
    const pts = r ? r.points : 0;
    return `<li class="quiz-ligne-bilan quiz-p${pts}">
      <span class="quiz-pts">${pts} pt${pts > 1 ? 's' : ''}</span>
      <a class="quiz-nom" href="https://www.inaturalist.org/taxa/${e.id}" target="_blank" rel="noopener">${quizLigne(e)}</a>
      ${quizFamille(e) ? `<span class="quiz-famille">${echap(quizFamille(e).nom)}</span>` : ''}
      ${r && r.reponse ? `<span class="note">Ta réponse : ${echap(r.reponse)}</span>` : ''}
    </li>`;
  }).join('');
  v.innerHTML = `
    <div class="quiz-question">
      <h2 class="quiz-titre">Bilan du quiz</h2>
      <div class="quiz-nav quiz-nav-haut">
        <span class="quiz-nav-droite">
          <button class="discret" id="q-nouveaux">Nouveau paramétrage</button>
          <button class="primaire" id="q-recommencer">Recommencer</button>
        </span>
      </div>
      <div class="quiz-bilan-final" style="background:linear-gradient(135deg, ${coul.c}, ${coul.clair}); color:#fff">
        <div class="quiz-score-grand"><strong>${quizScore}</strong><span>sur ${max} points · ${pct} %</span></div>
        <div class="quiz-repartition">
          <span class="quiz-p4">${compte('espece')} espèce${compte('espece') > 1 ? 's' : ''}</span>
          <span class="quiz-p2">${compte('genre')} genre${compte('genre') > 1 ? 's' : ''}</span>
          <span class="quiz-p1">${compte('famille')} famille${compte('famille') > 1 ? 's' : ''}</span>
          <span class="quiz-p0">${rates} raté${rates > 1 ? 's' : ''}</span>
        </div>
      </div>
      <p class="note">Clique sur une espèce pour la voir sur iNaturalist.</p>
      <ol class="quiz-liste-bilan">${lignes}</ol>
    </div>`;
  $('#q-nouveaux').addEventListener('click', () => { quizTirage = null; quizQuestions = []; dessinerQuiz(); });
  $('#q-recommencer').addEventListener('click', quizPreparer);
}

module({
  id: 'quiz',
  tot: true,
  dessiner: dessinerQuiz,
  vider() { quizTirage = null; quizQuestions = []; quizResultats = []; quizScore = 0; quizCache.clear(); dessinerQuiz(); }
});

dessinerQuiz();
demarrer();
