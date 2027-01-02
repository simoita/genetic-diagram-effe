// ===== SUPABASE COLLABORATION =====
function iconSvg(name, size, cls) {
  const s = size || 16;
  return `<svg class="ic${cls ? ' ' + cls : ''}" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}
// Documento condiviso con merge per campo (stile Google Docs).
// Ogni campo ha un orologio logico: due persone possono modificare
// contemporaneamente parti diverse dello stesso diagramma senza sovrascriversi.
const CLOUD_DIAGRAM_ID = '00000000-0000-0000-0000-000000000000';
const CLOUD_DIAGRAM_NAME = 'Diagramma Cascata';
const CLOUD_HEARTBEAT_MS = 10000;
const CLOUD_ACTIVE_WINDOW_MS = 60000;
const CLOUD_SYNC_VERSION = 1;
const CLOUD_ENTITY_KEYS = new Set(['pages', 'phases', 'levels', 'boxes', 'connections', 'previewPhases']);
// Il nome visibile resta derivato; quando viene bloccato, il valore stabile
// viene conservato in lockedFile, che è un campo sincronizzato.
const CLOUD_DERIVED_KEYS = new Set(['_multiIndex', 'file']);
const SYNC_MISSING = Symbol('sync-missing');

// URL e chiave pubblica del progetto Supabase (supabase-config.js).
// Sono valori pubblici per definizione: servono a ogni browser che apre l'app.
function getBuiltInSupabaseConfig() {
  const cfg = window.SUPABASE_CONFIG || {};
  return {
    url: String(cfg.url || '').trim().replace(/\/+$/, ''),
    key: String(cfg.anonKey || cfg.anon_key || cfg.key || '').trim()
  };
}

function hasSupabaseCredentials() {
  const builtIn = getBuiltInSupabaseConfig();
  return !!((builtIn.url && builtIn.key) ||
    (localStorage.getItem('supabase_url') && localStorage.getItem('supabase_key')));
}

// ===== MODALITA' TEST =====
// Da localhost o da file l'app e' sempre in modalita' test: non contatta mai
// il diagramma condiviso. Sul sito pubblicato la modalita' test si accende
// dalle Impostazioni (o con ?test=1) e spegne il Cloud.
const TEST_CLOUD_DIAGRAM_ID = '00000000-0000-0000-0000-000000000001';
const TEST_MODE_KEY = 'cascade_test_mode';
const TEST_CLOUD_KEY = 'cascade_test_cloud';
const TRASH_KEY = 'cascade_trash';
const TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TRASH_MAX_ITEMS = 20;

function isLocalHostOrigin() {
  try {
    const host = String(location.hostname || '').toLowerCase();
    return location.protocol === 'file:' || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch (e) { return false; }
}

function isTestModeEnabled() {
  if (isLocalHostOrigin()) return true;
  try { if (new URLSearchParams(location.search).get('test') === '1') return true; } catch (e) {}
  try { return localStorage.getItem(TEST_MODE_KEY) === '1'; } catch (e) { return false; }
}

function isTestCloudSyncEnabled() {
  if (!isTestModeEnabled()) return false;
  try { return localStorage.getItem(TEST_CLOUD_KEY) === '1'; } catch (e) { return false; }
}

// Riga cloud da usare: quella vera solo fuori dalla modalita' test. Una
// stringa vuota significa Cloud spento (salvataggio solo locale).
function cloudDiagramId() {
  if (isTestModeEnabled()) return isTestCloudSyncEnabled() ? TEST_CLOUD_DIAGRAM_ID : '';
  return CLOUD_DIAGRAM_ID;
}

function isCloudOffForTest() { return !cloudDiagramId(); }

let supabaseClient = null;          // client Supabase (evita il globale "supabase" del CDN)
let supabaseConfig = null;          // { url, key }
let cloudChannel = null;
let presenceChannel = null;
let heartbeatTimer = null;
let cloudSaveTimer = null;
let remoteApplyTimer = null;
let presenceRefreshTimer = null;
let pendingRemoteState = null;
let isApplyingRemote = false;
let activeUsers = [];
let cloudGeneration = 0;
let cloudConnectToken = 0;
let lastLocalChangeAt = Date.parse(localStorage.getItem('cascade_local_updated_at') || '') || 0;

// Metadati di sincronizzazione: non fanno parte del documento visibile.
let syncShadow = null;              // ultima fotografia confrontata con appState
let syncShadowDirty = false;        // ci sono modifiche locali da confrontare con la fotografia
let lastRemoteUpdatedAt = null;     // ultimo updated_at del cloud allineato
let localCloudDirty = false;        // modifiche locali non ancora scrittu su Supabase
let localChangeVersion = 0;         // versione locale per non perdere salvataggi concorrenti
let cloudSyncRunning = false;
let cloudSyncQueued = false;
let realtimeWasSubscribed = false;
let realtimeReady = false;
let cloudLastState = 'local';
let realtimeReconcileTimer = null;
let localDocWasBlank = false;      // true finche' l'utente non modifica il documento locale

// Orologio ibrido logico (HLC): ordina causalmente le modifiche
// e usa l'id del client come spareggio deterministico.
let hlcWall = 0;
let hlcCounter = 0;

const CLOUD_USER_ID = (() => {
  try {
    let id = sessionStorage.getItem('cascade_user_id');
    if (!id) {
      id = 'user_' + Math.random().toString(36).slice(2, 9);
      sessionStorage.setItem('cascade_user_id', id);
    }
    return id;
  } catch (e) {
    return 'user_' + Math.random().toString(36).slice(2, 9);
  }
})();

// ===== UTENTI AUTORIZZATI =====
// L'elenco è condiviso tramite lo stato del diagramma. L'ID resta stabile
// quando l'amministratore rinomina o riordina un utente.
const ACCESS_USER_ID_KEY = 'cascade_access_user_id';
const DEFAULT_ACCESS_USERS = [
  {id:'simone', name:'Simone', admin:true},
  {id:'saracca', name:'Saracca', admin:false},
  {id:'scamorri', name:'Scamorri', admin:false},
  {id:'amoruso', name:'Amoruso', admin:false},
  {id:'innocenti-l', name:'Innocenti l.', admin:false},
  {id:'tofanelli', name:'Tofanelli', admin:false},
  {id:'fioretti', name:'Fioretti', admin:false},
  {id:'ospite', name:'Ospite', admin:false}
];
function defaultAccessUsers(){
  return DEFAULT_ACCESS_USERS.map(user=>({id:user.id, name:user.name, admin:user.admin}));
}
function newAccessUserId(){
  return 'user_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,8);
}
function normalizeAccessUsers(list){
  const source=Array.isArray(list)&&list.length?list:DEFAULT_ACCESS_USERS;
  const users=[], ids=new Set();
  source.forEach(entry=>{
    let name='', id='', admin=false;
    if(typeof entry==='string') name=entry;
    else if(entry&&typeof entry==='object'){
      name=entry.name;
      id=entry.id;
      admin=entry.admin===true;
    }
    name=String(name==null?'':name).trim();
    if(!name) return;
    const lower=name.toLowerCase();
    if(users.some(user=>user.name.toLowerCase()===lower)) return;
    const known=DEFAULT_ACCESS_USERS.find(user=>user.name.toLowerCase()===lower);
    id=String(id||'').trim().replace(/[^A-Za-z0-9_-]/g,'').slice(0,64);
    if(!id || ids.has(id)) id=known?known.id:newAccessUserId();
    while(ids.has(id)) id=newAccessUserId();
    ids.add(id);
    if(id==='simone') admin=true;
    users.push({id, name, admin});
  });
  if(!users.length) return defaultAccessUsers();
  const admins=users.filter(user=>user.admin);
  if(admins.length>1){
    users.forEach(user=>{ user.admin=false; });
    (users.find(user=>user.id==='simone')||admins[0]).admin=true;
  } else if(!admins.length){
    const simone=users.find(user=>user.name.toLowerCase()==='simone');
    (simone||users[0]).admin=true;
  }
  return users;
}
function ensureAccessUsers(){
  if(!appState) return false;
  const current=JSON.stringify(Array.isArray(appState.accessUsers)?appState.accessUsers:null);
  const normalized=normalizeAccessUsers(appState.accessUsers);
  if(current!==JSON.stringify(normalized)){
    appState.accessUsers=normalized;
    return true;
  }
  return false;
}
function getAccessUsers(){
  if(appState&&Array.isArray(appState.accessUsers)&&appState.accessUsers.length) return appState.accessUsers;
  return defaultAccessUsers();
}
function getCurrentAccessUser(){
  try {
    const users=appState&&Array.isArray(appState.accessUsers)?appState.accessUsers:[];
    if(!users.length) return null;
    const id=(localStorage.getItem(ACCESS_USER_ID_KEY)||'').trim();
    if(id) return users.find(user=>user.id===id) || null;
    const storedName=(localStorage.getItem('user_display_name')||'').trim().toLowerCase();
    return users.find(user=>storedName&&user.name.toLowerCase()===storedName) || null;
  } catch (e) { return null; }
}
function isCurrentUserAdmin(){
  const user=getCurrentAccessUser();
  return !!(user&&user.admin===true);
}
function updateCurrentUserStorage(user){
  if(!user) return;
  try {
    localStorage.setItem(ACCESS_USER_ID_KEY,user.id);
    localStorage.setItem('user_display_name',user.name);
  } catch (e) {}
  const nameEl=document.getElementById('html_display_name');
  if(nameEl) nameEl.value=user.name;
}
function syncAccessIdentity(){
  const user=getCurrentAccessUser();
  if(user){ updateCurrentUserStorage(user); return true; }
  let hadIdentity=false;
  try {
    hadIdentity=!!(localStorage.getItem(ACCESS_USER_ID_KEY)||localStorage.getItem('user_display_name'));
    if(hadIdentity){
      localStorage.removeItem(ACCESS_USER_ID_KEY);
      localStorage.removeItem('user_display_name');
    }
  } catch (e) {}
  if(hadIdentity){
    const modal=document.getElementById('nameModal');
    if(modal&&!modal.classList.contains('open')) openNameGate();
  }
  return false;
}

function getDisplayName() {
  const user=getCurrentAccessUser();
  if(user) return user.name;
  const stored = (localStorage.getItem('user_display_name') || '').trim();
  return stored || ('Utente ' + CLOUD_USER_ID.slice(-4));
}

// JSON stabile: ignora l'ordine delle chiavi (Postgres JSONB non lo conserva).
function stableStringify(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function safeClone(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return value;
  try { return JSON.parse(JSON.stringify(value)); } catch (e) { return value; }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isEntityRecord(value) {
  return isPlainObject(value) && typeof value.id === 'string' && value.id.length > 0;
}

function isValidDiagramState(state) {
  return !!state && Array.isArray(state.pages) && state.pages.length > 0 &&
    state.pages.every(p => p && Array.isArray(p.phases) && Array.isArray(p.connections));
}

function setSyncStatus(state, text) {
  const badge = document.getElementById('syncStatusIndicator');
  const label = document.getElementById('syncStatusText');
  const cloudText = document.getElementById('cloudStateText');
  const labels = { local: 'Locale', syncing: 'Sincronizzazione', online: 'Cloud', error: 'Errore' };
  const current = state || 'local';
  cloudLastState = current;
  const syncLabel = text || labels[current] || 'Locale';
  if (badge) {
    badge.classList.remove('hidden', 'local', 'syncing', 'online', 'error');
    badge.classList.add(current);
    badge.title = text ? ('Supabase: ' + text) : (current === 'error' ? 'Errore di sincronizzazione' : 'Stato sincronizzazione');
  }
  if (label) label.textContent = syncLabel;
  if (cloudText) cloudText.textContent = current === 'online' ? 'connesso' : current === 'error' ? 'errore' : current === 'syncing' ? 'connessione...' : 'locale';
  const mobileSyncText = document.getElementById('mobileSyncText');
  if (mobileSyncText) mobileSyncText.textContent = syncLabel;
  const mobileSyncDot = document.getElementById('mobileSyncDot');
  if (mobileSyncDot) mobileSyncDot.className = 'mobile-sync-dot ' + current;
  updateCloudSaveNotice();
}

// Il segnalatore deve dire subito se le modifiche finiscono davvero nel cloud:
// solo con realtime attivo e sincronizzazione online il salvataggio e' sicuro.
function updateCloudSaveNotice() {
  const badge = document.getElementById('syncStatusIndicator');
  const notice = document.getElementById('syncSaveNotice');
  const collabNotice = document.getElementById('collabSaveNotice');
  const mobileNotice = document.getElementById('mobileSaveNotice');
  const online = typeof navigator === 'undefined' || navigator.onLine !== false;
  let safe = false;
  let message = '';
  if (!online) {
    message = 'Offline: le modifiche non verranno salvate nel cloud';
  } else if (cloudLastState === 'online' && realtimeReady) {
    safe = true;
    message = 'Realtime attivo: tutte le modifiche vengono salvate nel cloud';
  } else if (cloudLastState === 'syncing') {
    message = 'Connessione al cloud: modifiche non ancora salvate';
  } else if (cloudLastState === 'local') {
    message = 'Cloud non collegato: le modifiche non verranno salvate nel cloud';
  } else {
    message = 'Realtime non attivo: le modifiche non verranno salvate nel cloud';
  }
  if (notice) notice.textContent = message;
  if (collabNotice) {
    collabNotice.textContent = message;
    collabNotice.className = 'collab-save-notice ' + (safe ? 'is-safe' : 'is-unsafe');
  }
  if (mobileNotice) mobileNotice.textContent = safe ? ' · Realtime attivo' : ' · salvataggio cloud non attivo';
  if (badge) {
    badge.classList.toggle('cloud-safe', safe);
    badge.classList.toggle('cloud-unsafe', !safe);
    badge.title = 'Supabase: ' + message;
  }
  const mobileSyncDot = document.getElementById('mobileSyncDot');
  if (mobileSyncDot && cloudLastState === 'online' && !safe) mobileSyncDot.className = 'mobile-sync-dot error';
}

function prefillSupabaseBar() {
  const urlEl = document.getElementById('html_supabase_url');
  const keyEl = document.getElementById('html_supabase_key');
  const nameEl = document.getElementById('html_display_name');
  const builtIn = getBuiltInSupabaseConfig();
  const usingBuiltIn = !!(builtIn.url && builtIn.key);
  const currentUser = getCurrentAccessUser();
  if (urlEl) {
    urlEl.value = builtIn.url || localStorage.getItem('supabase_url') || '';
    urlEl.style.display = usingBuiltIn ? 'none' : '';
  }
  if (keyEl) {
    keyEl.value = builtIn.key || localStorage.getItem('supabase_key') || '';
    keyEl.style.display = usingBuiltIn ? 'none' : '';
  }
  if (nameEl) nameEl.value = currentUser ? currentUser.name : '';
}

function openCollaborationModal(){ prefillSupabaseBar(); const m=document.getElementById('collaborationModal'); if(!m) return; m.classList.remove('hidden'); m.classList.add('open'); }
function closeCollaborationModal(){ const m=document.getElementById('collaborationModal'); if(!m) return; m.classList.remove('open'); setTimeout(()=>{ m.classList.add('hidden'); }, 200); }
function closeToolbarMenu(){ const d=document.getElementById('toolbarMore'); if(d) d.open=false; }

// ===== MENU LATERALE TELEFONO =====
let mobileMenuOpen = false;
function updateMobileChrome(){
  const search=document.getElementById('searchInput');
  if(search) search.placeholder=isMobilePager()?'Cerca nel diagramma…':'Cerca modifiche, zone, file…';
  if(!isMobilePager() && mobileMenuOpen) closeMobileMenu();
}
function currentMobileContext(){
  const vp=document.getElementById('viewport');
  const pg=getCurrentPage();
  if(!vp||!pg) return null;
  const vr=vp.getBoundingClientRect();
  let best=null,bestDist=Infinity;
  document.querySelectorAll('.level-block[data-level-id], .mobile-empty-level').forEach(el=>{
    const r=el.getBoundingClientRect();
    const d=Math.abs(r.left-vr.left);
    if(d<bestDist){ bestDist=d; best=el; }
  });
  if(!best) return null;
  if(best.dataset.levelId){
    for(let pi=0;pi<pg.phases.length;pi++){
      const ph=pg.phases[pi];
      const lv=(ph.levels||[]).find(l=>l.id===best.dataset.levelId);
      if(lv) return {pg,ph,lv,phaseIdx:pi,isLastPhase:pi===pg.phases.length-1};
    }
    return null;
  }
  const phaseEl=best.closest('.phase-block[data-phase-id]');
  const pi=phaseEl?pg.phases.findIndex(p=>p.id===phaseEl.dataset.phaseId):-1;
  return pi>=0 ? {pg,ph:pg.phases[pi],lv:null,phaseIdx:pi,isLastPhase:pi===pg.phases.length-1} : null;
}
function mobileContextButton(label, action, danger){
  return `<button type="button" class="mobile-menu-chip${danger?' danger':''}" onclick="closeMobileMenu();${action}">${label}</button>`;
}
function updateMobileMenuContent(){
  const pg=getCurrentPage();
  const pageEl=document.getElementById('mobileMenuPageName');
  if(pageEl) pageEl.textContent=pg?pg.name:'Pagina';
  const focusEl=document.getElementById('mobileFocusState');
  const f=resolveFocus(pg);
  if(focusEl){
    if(!f){ focusEl.textContent='Nessun focus attivo'; focusEl.classList.remove('has-focus'); }
    else {
      const bits=[f.phase&&f.phase.name,f.level&&f.level.name,f.box&&f.box.title,f.conn&&f.conn.file].filter(Boolean);
      focusEl.textContent=bits.join(' › ');
      focusEl.classList.add('has-focus');
    }
  }
  const focusHistoryEl=document.getElementById('mobileFocusHistory');
  if(focusHistoryEl){
    focusHistoryEl.innerHTML=focusHistory.length
      ? focusHistory.slice(0,6).map((e,i)=>{
          const bits=String(e.label||'Elemento').split(' › ');
          const last=bits[bits.length-1];
          return `<button type="button" class="mobile-menu-chip focus-history-chip" onclick="closeMobileMenu();focusFromHistory(${i})" title="${escapeHtml(e.label||'')}">◎ ${escapeHtml(last)}</button>`;
        }).join('')
      : '';
  }
  const ctx=currentMobileContext();
  const titleEl=document.getElementById('mobileContextTitle');
  const actionsEl=document.getElementById('mobileContextActions');
  const colorsEl=document.getElementById('mobileContextColors');
  if(!ctx){ if(titleEl) titleEl.textContent='Nessun contesto'; if(actionsEl) actionsEl.innerHTML=''; if(colorsEl) colorsEl.innerHTML=''; return; }
  const {ph,lv,phaseIdx,isLastPhase}=ctx;
  const ctxLevelTitle=lv ? (isObligationLevel(lv) ? ((obligationBoxOfLevel(lv)||{}).title||'Obbligazione') : lv.name) : ph.name;
  if(titleEl) titleEl.textContent=ctxLevelTitle+' · '+ph.name;
  const actions=[];
  const isObl=!!(lv && isObligationLevel(lv));
  if(isObl){
    if(obligationMoveTarget(pg,lv.id,-1)) actions.push(mobileContextButton('← Sposta a sinistra', `moveObligationLevel('${ph.id}','${lv.id}',-1)`));
    if(obligationMoveTarget(pg,lv.id,1)) actions.push(mobileContextButton('Sposta a destra →', `moveObligationLevel('${ph.id}','${lv.id}',1)`));
    actions.push(mobileContextButton('Elimina obbligazione', `deleteObligationLevel('${ph.id}','${lv.id}')`, true));
    actions.push(mobileContextButton('＋ Obbligazione', `addObligationToPhase('${ph.id}')`));
    if(phaseIdx>0) actions.push(mobileContextButton('Elimina fase', `deletePhase('${ph.id}')`, true));
  } else if(phaseIdx>0){
    if(lv) actions.push(mobileContextButton('＋ Modifica', `addBoxToLevel('${ph.id}','${lv.id}')`));
    actions.push(mobileContextButton('＋ Zona', `addLevelToPhase('${ph.id}')`));
    actions.push(mobileContextButton('◎ Focus', lv?`setFocus('level','${lv.id}')`:`setFocus('phase','${ph.id}')`));
    if(isLastPhase&&lv) actions.push(mobileContextButton('Elimina zona', `deleteLevel('${ph.id}','${lv.id}')`, true));
    actions.push(mobileContextButton('＋ Obbligazione', `addObligationToPhase('${ph.id}')`));
    actions.push(mobileContextButton('Elimina fase', `deletePhase('${ph.id}')`, true));
  } else {
    actions.push(mobileContextButton('◎ Focus', `setFocus('phase','${ph.id}')`));
    actions.push(mobileContextButton('＋ Obbligazione', `addObligationToPhase('${ph.id}')`));
  }
  actions.push(mobileContextButton('＋ Nuova fase', 'addNewPhase()'));
  if(actionsEl) actionsEl.innerHTML=actions.join('');
  if(colorsEl){
    const palette=['#ff0000','#ff7f00','#ffff00','#00ff00','#0000ff','#4b0082','#9400d3'];
    colorsEl.innerHTML=(phaseIdx>0&&isLastPhase)
      ? `<span class="mobile-menu-color-label">Colore fase</span><div class="mobile-menu-color-row">${palette.map(c=>`<button type="button" class="mobile-menu-color${c===(ph.color||'#22c55e')?' active':''}" style="background:${c}" title="Colore ${c}" aria-label="Colore fase ${c}" onclick="closeMobileMenu();updatePhaseColor('${ph.id}','${c}')"></button>`).join('')}</div>`
      : '';
  }
}
function openMobileMenu(){
  const layer=document.getElementById('mobileMenuLayer');
  const btn=document.getElementById('mobileMenuBtn');
  if(!layer) return;
  mobileMenuOpen=true;
  if(roadmapOpen) closeRoadmap();
  updateMobileMenuContent();
  layer.classList.add('open');
  layer.setAttribute('aria-hidden','false');
  if(btn) btn.setAttribute('aria-expanded','true');
  document.body.classList.add('mobile-menu-open');
  setTimeout(()=>{ const close=layer.querySelector('.mobile-menu-close'); if(close) close.focus({preventScroll:true}); }, 80);
}
function closeMobileMenu(){
  const layer=document.getElementById('mobileMenuLayer');
  const btn=document.getElementById('mobileMenuBtn');
  if(!layer) return;
  mobileMenuOpen=false;
  layer.classList.remove('open');
  layer.setAttribute('aria-hidden','true');
  if(btn) btn.setAttribute('aria-expanded','false');
  document.body.classList.remove('mobile-menu-open');
}
function toggleMobileMenu(){ mobileMenuOpen?closeMobileMenu():openMobileMenu(); }
function openImportFile(){
  const input=document.getElementById('importFile');
  if(!input) return;
  input.value='';
  input.click();
}

// ===== NOME UTENTE / AVVIO SINCRONIZZAZIONE =====

function openNameGate() {
  const modal = document.getElementById('nameModal');
  const select = document.getElementById('startUser');
  if (!modal || !select) return;
  ensureAccessUsers();
  const users = getAccessUsers();
  select.innerHTML = '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Seleziona utente…';
  placeholder.selected = true;
  select.appendChild(placeholder);
  users.forEach(user => {
    const option = document.createElement('option');
    option.value = user.id;
    option.textContent = user.name;
    select.appendChild(option);
  });
  let storedId = '';
  let storedName = '';
  try {
    storedId = localStorage.getItem(ACCESS_USER_ID_KEY) || '';
    storedName = (localStorage.getItem('user_display_name') || '').trim().toLowerCase();
  } catch (e) {}
  const current = users.find(user => storedId && user.id === storedId) ||
    users.find(user => storedName && user.name.toLowerCase() === storedName);
  select.value = current ? current.id : '';
  if (!current) select.selectedIndex = 0;
  modal.classList.remove('hidden');
  modal.classList.add('open');
  setTimeout(() => {
    try { select.focus(); } catch (e) {}
  }, 120);
}

function closeNameGate() {
  const modal = document.getElementById('nameModal');
  if (!modal) return;
  modal.classList.remove('open');
  setTimeout(() => modal.classList.add('hidden'), 200);
}

function setStartSyncBusy(busy) {
  const btn = document.getElementById('startUserBtn');
  if (!btn) return;
  btn.disabled = !!busy;
  btn.textContent = busy ? 'Sincronizzazione…' : 'Entra';
}

// La sincronizzazione iniziale è il primo passo della sessione: il diagramma
// non viene dichiarato pronto finché il Cloud non ha risposto.
async function syncUserSession(user, options) {
  const opts = options || {};
  setSyncStatus('syncing', 'Sincronizzazione...');
  if (isCloudOffForTest()) {
    setSyncStatus('local', 'Modalità test · Locale');
    if (opts.announceSuccess) showToast('Ciao ' + user.name + '! Modalità test: salvataggio solo locale.', 'info', 4000);
    return true;
  }
  if (!supabaseClient) initSupabase();
  if (!supabaseClient) {
    setSyncStatus('error', 'Cloud non disponibile');
    showToast('Cloud non disponibile: sincronizzazione non riuscita. Il diagramma resta in locale.', 'error', 8000);
    return false;
  }
  let ok = false;
  try {
    ok = await connectCloud(true, { silent: true });
  } catch (e) {
    console.error('Sincronizzazione iniziale fallita:', e);
  }
  if (ok) {
    if (opts.announceSuccess) {
      showToast('Ciao ' + user.name + '! Diagramma sincronizzato con il Cloud.', 'success', 4000);
    }
    return true;
  }
  setSyncStatus('error', 'Errore Cloud');
  showToast('Sincronizzazione con il Cloud non riuscita. Il diagramma resta in locale.', 'error', 8000);
  return false;
}

async function submitStartName(ev) {
  if (ev) ev.preventDefault();
  const select = document.getElementById('startUser');
  const user = select ? getAccessUsers().find(item => item.id === select.value) : null;
  if (!user) {
    showToast('Seleziona un utente per entrare', 'error');
    if (select) {
      try { select.focus(); } catch (e) {}
    }
    return;
  }
  updateCurrentUserStorage(user);
  setStartSyncBusy(true);
  let ok = false;
  try {
    ok = await syncUserSession(user, { announceSuccess: false });
  } catch (e) {
    console.error('Avvio sessione fallito:', e);
    setSyncStatus('error', 'Errore Cloud');
    showToast('Sincronizzazione con il Cloud non riuscita. Il diagramma resta in locale.', 'error', 8000);
  } finally {
    setStartSyncBusy(false);
    closeNameGate();
  }
  if (ok) {
    if (isCloudOffForTest()) showToast('Ciao ' + user.name + '! Modalità test: salvataggio solo locale.', 'info', 4000);
    else showToast('Ciao ' + user.name + '! Diagramma sincronizzato con il Cloud.', 'success', 4000);
  }
}

function teardownCloud() {
  cloudConnectToken++;
  stopHeartbeat();
  if (cloudSaveTimer) { clearTimeout(cloudSaveTimer); cloudSaveTimer = null; }
  if (remoteApplyTimer) { clearTimeout(remoteApplyTimer); remoteApplyTimer = null; }
  if (presenceRefreshTimer) { clearTimeout(presenceRefreshTimer); presenceRefreshTimer = null; }
  if (realtimeReconcileTimer) { clearTimeout(realtimeReconcileTimer); realtimeReconcileTimer = null; }
  pendingRemoteState = null;
  try { if (cloudChannel && supabaseClient) supabaseClient.removeChannel(cloudChannel); } catch (e) {}
  try { if (presenceChannel && supabaseClient) supabaseClient.removeChannel(presenceChannel); } catch (e) {}
  cloudChannel = null;
  presenceChannel = null;
  lastRemoteUpdatedAt = null;
  realtimeReady = false;
  realtimeWasSubscribed = false;
  activeUsers = [];
  updatePresenceUI();
  updateCloudSaveNotice();
}

// ===== OROLOGIO LOGICO E PERCORSI =====

function compareStamps(a, b) {
  if (!Array.isArray(a)) return Array.isArray(b) ? -1 : 0;
  if (!Array.isArray(b)) return 1;
  if ((a[0] || 0) !== (b[0] || 0)) return (a[0] || 0) < (b[0] || 0) ? -1 : 1;
  if ((a[1] || 0) !== (b[1] || 0)) return (a[1] || 0) < (b[1] || 0) ? -1 : 1;
  const ac = a[2] || '';
  const bc = b[2] || '';
  return ac === bc ? 0 : (ac < bc ? -1 : 1);
}

function maxStamp(a, b) {
  return compareStamps(a, b) >= 0 ? a : b;
}

function observeStamp(stamp) {
  if (!Array.isArray(stamp)) return;
  const wall = Number(stamp[0]) || 0;
  const counter = Number(stamp[1]) || 0;
  if (wall > hlcWall) {
    hlcWall = wall;
    hlcCounter = counter;
  } else if (wall === hlcWall && counter > hlcCounter) {
    hlcCounter = counter;
  }
}

function observeMetaClocks(meta) {
  if (!meta) return;
  Object.keys(meta.clocks || {}).forEach(k => observeStamp(meta.clocks[k]));
  Object.keys(meta.tombs || {}).forEach(k => observeStamp(meta.tombs[k]));
}

function nextStamp() {
  const now = Date.now();
  if (now > hlcWall) {
    hlcWall = now;
    hlcCounter = 0;
  } else {
    hlcCounter++;
    if (hlcCounter > 999999) { hlcWall++; hlcCounter = 0; }
  }
  return [hlcWall, hlcCounter, CLOUD_USER_ID];
}

function isEntityArrayKey(key, value) {
  if (!CLOUD_ENTITY_KEYS.has(key)) return false;
  if (!Array.isArray(value)) return true;
  return value.every(isEntityRecord);
}

function isEntityArrayValue(key, value) {
  return Array.isArray(value) && CLOUD_ENTITY_KEYS.has(key) && value.every(isEntityRecord);
}

function pathKey(path) {
  const i = path.lastIndexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

// Materializza solo gli orologi delle entita' (una per pagina/fase/zona/
// modifica/parte) e dei valori globali. I campi ereditano l'orologio
// dell'entita' a cui appartengono: molto meno JSON e molta meno RAM.
function materializeClocksInEntity(entity, entityPath, defaultStamp, clocks) {
  if (!clocks[entityPath]) clocks[entityPath] = defaultStamp;
  Object.keys(entity).forEach(k => {
    if (k === 'id' || k === '__sync' || CLOUD_DERIVED_KEYS.has(k)) return;
    const value = entity[k];
    if (isEntityArrayValue(k, value)) {
      value.forEach(child => {
        if (isEntityRecord(child)) materializeClocksInEntity(child, entityPath + '/' + k + '/' + child.id, defaultStamp, clocks);
      });
    }
  });
}

function materializeMissingClocksInMeta(state, meta, defaultStamp) {
  const clocks = meta.clocks;
  if (!isPlainObject(state)) return;
  Object.keys(state).forEach(k => {
    if (k === '__sync' || k === 'activePageIndex' || CLOUD_DERIVED_KEYS.has(k)) return;
    const value = state[k];
    if (isEntityArrayValue(k, value)) {
      value.forEach(entity => {
        if (isEntityRecord(entity)) materializeClocksInEntity(entity, k + '/' + entity.id, defaultStamp, clocks);
      });
    } else if (value !== undefined && !clocks[k]) {
      clocks[k] = defaultStamp;
    }
  });
}

function materializeMissingClocks(state, defaultStamp) {
  if (!state.__sync || typeof state.__sync !== 'object') {
    state.__sync = { v: CLOUD_SYNC_VERSION, clocks: {}, tombs: {} };
  }
  const meta = state.__sync;
  if (!meta.clocks) meta.clocks = {};
  if (!meta.tombs) meta.tombs = {};
  materializeMissingClocksInMeta(state, meta, defaultStamp);
  return meta;
}

function stampValue(value, path, key, stamp, clocks) {
  if (Array.isArray(value)) {
    if (isEntityArrayKey(key, value)) {
      value.forEach(entity => {
        if (!isEntityRecord(entity)) return;
        stampEntitySubtree(entity, path + '/' + entity.id, stamp, clocks);
      });
    }
    return;
  }
  if (isPlainObject(value)) {
    Object.keys(value).forEach(k => {
      if (k === '__sync' || CLOUD_DERIVED_KEYS.has(k)) return;
      stampValue(value[k], path + '/' + k, k, stamp, clocks);
    });
  }
}

function stampEntitySubtree(entity, entityPath, stamp, clocks) {
  clocks[entityPath] = stamp;
  Object.keys(entity).forEach(k => {
    if (k === 'id' || k === '__sync' || CLOUD_DERIVED_KEYS.has(k)) return;
    stampValue(entity[k], entityPath + '/' + k, k, stamp, clocks);
  });
}

function isEntityClockPath(path) {
  const i = path.lastIndexOf('/');
  if (i <= 0) return false;
  const prev = path.lastIndexOf('/', i - 1);
  const key = prev < 0 ? path.slice(0, i) : path.slice(prev + 1, i);
  return CLOUD_ENTITY_KEYS.has(key);
}

// Elimina gli orologi dei campi identici all'orologio dell'entita': il campo
// eredita gia' quel valore, quindi la copia e' solo peso inutile.
function compactSyncMetaMaps(clocks) {
  if (!isPlainObject(clocks)) return 0;
  let removed = 0;
  Object.keys(clocks).forEach(path => {
    if (isEntityClockPath(path)) return;
    const stamp = clocks[path];
    let p = path;
    let i = p.lastIndexOf('/');
    while (i > 0) {
      p = p.slice(0, i);
      const ancestor = clocks[p];
      if (ancestor && compareStamps(ancestor, stamp) === 0) {
        delete clocks[path];
        removed++;
        break;
      }
      i = p.lastIndexOf('/');
    }
  });
  return removed;
}

function compactSyncMeta(state) {
  if (!state || !state.__sync || !isPlainObject(state.__sync.clocks)) return 0;
  return compactSyncMetaMaps(state.__sync.clocks);
}

// Percorso dell'entita' che possiede un percorso di sincronizzazione, per
// esempio pages/P/connections/C/status appartiene a pages/P/connections/C.
function syncPathEntityPath(path) {
  const seg = String(path || '').split('/');
  if (seg[0] !== 'pages' || seg.length < 2) return '';
  let entity = 'pages/' + seg[1];
  let i = 2;
  while (i + 1 < seg.length && CLOUD_ENTITY_KEYS.has(seg[i])) {
    entity += '/' + seg[i] + '/' + seg[i + 1];
    i += 2;
  }
  return entity;
}

function collectExistingEntityPaths(state) {
  const out = new Set();
  (function walk(val, path) {
    if (!val || typeof val !== 'object') return;
    if (Array.isArray(val)) {
      val.forEach(item => { if (isEntityRecord(item)) walk(item, path + '/' + item.id); });
      return;
    }
    Object.keys(val).forEach(k => {
      if (k === '__sync' || k === 'id' || CLOUD_DERIVED_KEYS.has(k)) return;
      const v = val[k];
      if (v === undefined) return;
      const p = path ? path + '/' + k : k;
      if (Array.isArray(v) && CLOUD_ENTITY_KEYS.has(k)) {
        v.forEach(item => {
          if (!isEntityRecord(item)) return;
          const ip = p + '/' + item.id;
          out.add(ip);
          walk(item, ip);
        });
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, p);
      }
    });
  })(state, '');
  return out;
}

// Pulizia dei metadati: via gli orologi di entita' che non esistono piu' (per
// esempio pagine di test eliminate) e i tombstone di campo di entita' sparite.
// I tombstone di entita' e di pagina restano: impediscono a copie vecchie di
// far ricomparire elementi eliminati.
function pruneSyncMetaForState(state) {
  if (!state || !state.__sync) return 0;
  const meta = state.__sync;
  const clocks = isPlainObject(meta.clocks) ? meta.clocks : null;
  const tombs = isPlainObject(meta.tombs) ? meta.tombs : null;
  if (!clocks && !tombs) return 0;
  const existing = collectExistingEntityPaths(state);
  let removed = 0;
  if (clocks) Object.keys(clocks).forEach(path => {
    const owner = syncPathEntityPath(path);
    if (owner && !existing.has(owner)) { delete clocks[path]; removed++; }
  });
  if (tombs) Object.keys(tombs).forEach(path => {
    const owner = syncPathEntityPath(path);
    if (!owner || owner === path) return;
    if (!existing.has(owner)) { delete tombs[path]; removed++; }
  });
  return removed;
}

// Copia leggera per il confronto locale: esclude i derivati e riusa i
// sottoalberi invariati tra un salvataggio e l'altro.
function cloneShadowValue(value, key) {
  if (value === undefined || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    if (isEntityArrayValue(key, value)) return value.map(e => isEntityRecord(e) ? cloneShadowEntity(e) : cloneShadowValue(e));
    return value.map(v => cloneShadowValue(v));
  }
  const out = {};
  Object.keys(value).forEach(k => {
    if (k === '__sync' || CLOUD_DERIVED_KEYS.has(k)) return;
    const v = value[k];
    if (v !== undefined) out[k] = cloneShadowValue(v, k);
  });
  return out;
}

function cloneShadowEntity(entity) {
  const out = {};
  Object.keys(entity).forEach(k => {
    if (k === '__sync' || CLOUD_DERIVED_KEYS.has(k)) return;
    const v = entity[k];
    if (v !== undefined) out[k] = cloneShadowValue(v, k);
  });
  return out;
}

function buildSyncShadow(state) {
  const out = {};
  if (!state || typeof state !== 'object') return out;
  Object.keys(state).forEach(k => {
    if (k === '__sync' || k === 'activePageIndex' || CLOUD_DERIVED_KEYS.has(k)) return;
    const value = state[k];
    if (value === undefined) return;
    if (isEntityArrayValue(k, value)) out[k] = value.map(e => isEntityRecord(e) ? cloneShadowEntity(e) : cloneShadowValue(e));
    else out[k] = cloneShadowValue(value, k);
  });
  return out;
}

function syncLeafEqual(a, b) {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a), bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!syncLeafEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const ak = Object.keys(a), bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    const k = ak[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!syncLeafEqual(a[k], b[k])) return false;
  }
  return true;
}

// Confronta lo stato con la fotografia precedente e aggiorna la fotografia
// riusando i sottoalberi invariati: nessuna copia completa a ogni salvataggio.
function diffAndRefreshSyncValue(oldVal, newVal, path, key, ops) {
  if (oldVal === undefined && newVal === undefined) return undefined;
  const oldIsArray = Array.isArray(oldVal);
  const newIsArray = Array.isArray(newVal);
  const entityArray = (oldIsArray || newIsArray) &&
    isEntityArrayKey(key, oldIsArray ? oldVal : newVal);

  if (entityArray) {
    const oldList = oldIsArray ? oldVal.filter(isEntityRecord) : [];
    const newList = newIsArray ? newVal.filter(isEntityRecord) : [];
    const oldMap = new Map(oldList.map(e => [e.id, e]));
    const newMap = new Map(newList.map(e => [e.id, e]));
    oldMap.forEach((entity, id) => {
      if (!newMap.has(id)) ops.removals.push(path + '/' + id);
    });
    let changed = false;
    const outList = newList.map(entity => {
      const entityPath = path + '/' + entity.id;
      const oldEntity = oldMap.get(entity.id);
      if (!oldEntity) {
        ops.adds.push({ path: entityPath, value: entity });
        changed = true;
        return cloneShadowEntity(entity);
      }
      const entityKeys = Object.keys(entity);
      let identical = true;
      let includedCount = 0;
      for (let i = 0; i < entityKeys.length; i++) {
        const k = entityKeys[i];
        if (k === 'id' || k === '__sync' || CLOUD_DERIVED_KEYS.has(k)) continue;
        const nv = entity[k];
        if (nv === undefined) continue;
        includedCount++;
        const hasOld = Object.prototype.hasOwnProperty.call(oldEntity, k);
        const ov = hasOld ? oldEntity[k] : undefined;
        if (ov === nv) continue;
        if (!hasOld || !syncLeafEqual(ov, nv)) {
          identical = false;
          break;
        }
      }
      const oldKeyCount = Object.keys(oldEntity).length - (Object.prototype.hasOwnProperty.call(oldEntity, 'id') ? 1 : 0);
      if (identical && includedCount === oldKeyCount) return oldEntity;
      const outEntity = {};
      let entityChanged = false;
      Object.keys(entity).forEach(k => {
        if (k === 'id' || k === '__sync' || CLOUD_DERIVED_KEYS.has(k)) return;
        const fieldPath = entityPath + '/' + k;
        const oldChild = oldEntity[k];
        if (entity[k] === undefined) return;
        const exists = Object.prototype.hasOwnProperty.call(oldEntity, k);
        const next = diffAndRefreshSyncValue(oldChild, entity[k], fieldPath, k, ops);
        if (!exists || next !== oldChild) entityChanged = true;
        if (next !== undefined) outEntity[k] = next;
      });
      Object.keys(oldEntity).forEach(k => {
        if (k === 'id' || k === '__sync' || CLOUD_DERIVED_KEYS.has(k)) return;
        if ((!Object.prototype.hasOwnProperty.call(entity, k) || entity[k] === undefined) && oldEntity[k] !== undefined) {
          ops.removals.push(entityPath + '/' + k);
          entityChanged = true;
        }
      });
      if (!entityChanged) return oldEntity;
      changed = true;
      const refreshed = { id: oldEntity.id };
      Object.keys(entity).forEach(k => {
        if (k === 'id' || k === '__sync' || CLOUD_DERIVED_KEYS.has(k)) return;
        if (Object.prototype.hasOwnProperty.call(outEntity, k)) refreshed[k] = outEntity[k];
        else if (entity[k] !== undefined) refreshed[k] = cloneShadowValue(entity[k], k);
      });
      return refreshed;
    });
    if (!changed && oldIsArray && oldVal.length === outList.length) {
      let same = true;
      for (let i = 0; i < outList.length; i++) {
        if (outList[i] !== oldVal[i]) { same = false; break; }
      }
      if (same) return oldVal;
    }
    return outList;
  }

  if (isPlainObject(oldVal) && isPlainObject(newVal)) {
    const keys = new Set([...Object.keys(oldVal), ...Object.keys(newVal)]);
    const out = {};
    let changed = false;
    keys.forEach(k => {
      if (k === '__sync' || CLOUD_DERIVED_KEYS.has(k)) return;
      const hasNew = Object.prototype.hasOwnProperty.call(newVal, k) && newVal[k] !== undefined;
      const oldChild = oldVal[k];
      const childPath = path ? path + '/' + k : k;
      if (!hasNew) {
        if (oldChild !== undefined) {
          ops.removals.push(childPath);
          changed = true;
        }
        return;
      }
      const next = diffAndRefreshSyncValue(oldChild, newVal[k], childPath, k, ops);
      if (next !== oldChild || !Object.prototype.hasOwnProperty.call(oldVal, k)) changed = true;
      if (next !== undefined) out[k] = next;
    });
    return changed ? out : oldVal;
  }
  if (newVal === undefined) {
    if (oldVal !== undefined) ops.removals.push(path);
    return undefined;
  }
  if (syncLeafEqual(oldVal, newVal)) return oldVal;
  ops.changes.push({ path });
  return cloneShadowValue(newVal, key);
}

function captureLocalChanges() {
  if (!appState || !Array.isArray(appState.pages)) return 0;
  if (!appState.__sync || typeof appState.__sync !== 'object') {
    appState.__sync = { v: CLOUD_SYNC_VERSION, clocks: {}, tombs: {} };
  }
  const meta = appState.__sync;
  if (!meta.clocks) meta.clocks = {};
  if (!meta.tombs) meta.tombs = {};

  if (!syncShadow) {
    const stamp = [lastLocalChangeAt || Date.now(), 0, CLOUD_USER_ID];
    materializeMissingClocks(appState, stamp);
    compactSyncMeta(appState);
    observeMetaClocks(meta);
    syncShadow = buildSyncShadow(appState);
    syncShadowDirty = false;
    return 0;
  }

  const ops = { adds: [], removals: [], changes: [] };
  const refreshed = {};
  const keys = new Set([...Object.keys(syncShadow), ...Object.keys(appState)]);
  keys.forEach(k => {
    if (k === '__sync' || k === 'activePageIndex' || CLOUD_DERIVED_KEYS.has(k)) return;
    const oldVal = syncShadow[k];
    const newVal = appState[k];
    if (newVal === undefined) {
      if (oldVal !== undefined) ops.removals.push(k);
      return;
    }
    const next = diffAndRefreshSyncValue(oldVal, newVal, k, k, ops);
    if (next !== undefined) refreshed[k] = next;
  });
  syncShadow = refreshed;

  let count = 0;
  ops.adds.forEach(({ path, value }) => {
    const stamp = nextStamp();
    delete meta.tombs[path];
    stampEntitySubtree(value, path, stamp, meta.clocks);
    count++;
  });
  ops.removals.forEach(path => {
    meta.tombs[path] = nextStamp();
    count++;
  });
  ops.changes.forEach(({ path }) => {
    delete meta.tombs[path];
    meta.clocks[path] = nextStamp();
    count++;
  });

  if (count > 0) {
    localChangeVersion++;
    localCloudDirty = true;
  }
  syncShadowDirty = false;
  return count;
}

function prepareLocalStateAfterLoad() {
  if (!appState || !Array.isArray(appState.pages)) return;
  appState.pages.forEach(pg => normalizePreviewPhases(pg));
  const hadMeta = !!appState.__sync;
  if (!appState.__sync) appState.__sync = { v: CLOUD_SYNC_VERSION, clocks: {}, tombs: {} };
  const meta = appState.__sync;
  const hasClocks = meta.clocks && Object.keys(meta.clocks).length > 0;
  const defaultStamp = (hadMeta && hasClocks)
    ? [0, 0, CLOUD_USER_ID]
    : [lastLocalChangeAt || Date.now(), 0, CLOUD_USER_ID];
  materializeMissingClocks(appState, defaultStamp);
  compactSyncMeta(appState);
  pruneSyncMetaForState(appState);
  observeMetaClocks(meta);
  syncShadow = buildSyncShadow(appState);
  syncShadowDirty = false;
}

function diagramForExport(state) {
  const copy = safeClone(state) || {};
  delete copy.__sync;
  return copy;
}

// ===== MERGE PER CAMPO =====

function cloneSyncMeta(meta) {
  const out = { v: CLOUD_SYNC_VERSION, clocks: {}, tombs: {} };
  if (meta && typeof meta === 'object') {
    if (meta.v) out.v = meta.v;
    if (isPlainObject(meta.clocks)) Object.keys(meta.clocks).forEach(k => { out.clocks[k] = meta.clocks[k]; });
    if (isPlainObject(meta.tombs)) Object.keys(meta.tombs).forEach(k => { out.tombs[k] = meta.tombs[k]; });
  }
  return out;
}

function prepareSyncMetaForState(state, fallbackStamp, prefix) {
  const hadMeta = !!(state && state.__sync);
  const meta = cloneSyncMeta(state && state.__sync);
  const hasClocks = Object.keys(meta.clocks).length > 0;
  const defaultStamp = (hadMeta && hasClocks) ? [0, 0, prefix] : fallbackStamp;
  materializeMissingClocksInMeta(state, meta, defaultStamp);
  compactSyncMetaMaps(meta.clocks);
  observeMetaClocks(meta);
  return { meta, defaultStamp };
}

function prepareSyncStateForMerge(state, fallbackStamp, prefix) {
  const prepared = prepareSyncMetaForState(state, fallbackStamp, prefix);
  state.__sync = prepared.meta;
  return prepared;
}

function mergeClockMaps(a, b) {
  const out = {};
  if (a) Object.keys(a).forEach(k => { out[k] = a[k]; });
  if (b) Object.keys(b).forEach(k => { out[k] = out[k] ? maxStamp(out[k], b[k]) : b[k]; });
  return out;
}

function clockFromMeta(clocks, path, fallback) {
  let p = path;
  while (p) {
    const stamp = clocks[p];
    if (stamp) return stamp;
    const i = p.lastIndexOf('/');
    if (i < 0) break;
    p = p.slice(0, i);
  }
  return fallback;
}

// Massimo orologio per ogni entita' (include i discendenti): O(K) una volta
// per merge invece di scansionare tutti gli orologi per ogni entita'.
function buildEntityMaxClockMap(meta) {
  const map = new Map();
  const clocks = meta && meta.clocks ? meta.clocks : {};
  Object.keys(clocks).forEach(path => {
    const stamp = clocks[path];
    if (!stamp) return;
    let p = path;
    while (p) {
      const current = map.get(p);
      if (!current || compareStamps(stamp, current) > 0) map.set(p, stamp);
      const i = p.lastIndexOf('/');
      if (i < 0) break;
      p = p.slice(0, i);
    }
  });
  return map;
}

function mergeDiagrams(localState, localUpdatedAt, remoteState, remoteUpdatedAt) {
  const localFallback = [Date.parse(localUpdatedAt || '') || lastLocalChangeAt || Date.now(), 0, CLOUD_USER_ID];
  const remoteFallback = [Date.parse(remoteUpdatedAt || '') || 0, 0, 'remote'];
  const localPrepared = prepareSyncMetaForState(localState, localFallback, CLOUD_USER_ID);
  const remotePrepared = prepareSyncMetaForState(remoteState, remoteFallback, 'remote');

  const localMeta = localPrepared.meta;
  const remoteMeta = remotePrepared.meta;
  const localMaxClocks = buildEntityMaxClockMap(localMeta);
  const remoteMaxClocks = buildEntityMaxClockMap(remoteMeta);
  const ctx = {
    localClocks: localMeta.clocks,
    remoteClocks: remoteMeta.clocks,
    localTombs: localMeta.tombs,
    remoteTombs: remoteMeta.tombs,
    localDefault: localPrepared.defaultStamp,
    remoteDefault: remotePrepared.defaultStamp,
    localClock(path) { return clockFromMeta(this.localClocks, path, this.localDefault); },
    remoteClock(path) { return clockFromMeta(this.remoteClocks, path, this.remoteDefault); },
    localEntityClock(path) { return this.localMaxClocks.get(path) || this.localClocks[path] || this.localDefault; },
    remoteEntityClock(path) { return this.remoteMaxClocks.get(path) || this.remoteClocks[path] || this.remoteDefault; }
  };
  ctx.localMaxClocks = localMaxClocks;
  ctx.remoteMaxClocks = remoteMaxClocks;

  // Nessuna copia completa degli stati: il merge costruisce solo il risultato.
  const merged = mergeValue(localState, remoteState, '', ctx);
  merged.__sync = {
    v: CLOUD_SYNC_VERSION,
    clocks: mergeClockMaps(localMeta.clocks, remoteMeta.clocks),
    tombs: mergeClockMaps(localMeta.tombs, remoteMeta.tombs)
  };
  compactSyncMetaMaps(merged.__sync.clocks);
  pruneSyncMetaForState(merged);

  return {
    state: merged,
    localChanged: !syncStateEqual(merged, localState, { ignoreSync: true, ignoreActive: true, ignoreDerived: true }),
    remoteChanged: !syncStateEqual(merged, remoteState, { ignoreActive: true, ignoreDerived: true })
  };
}

function mergeValue(localVal, remoteVal, path, ctx) {
  const hasLocal = localVal !== undefined;
  const hasRemote = remoteVal !== undefined;
  if (!hasLocal && !hasRemote) return SYNC_MISSING;

  const key = pathKey(path);

  if (CLOUD_ENTITY_KEYS.has(key)) {
    const localIsArray = Array.isArray(localVal);
    const remoteIsArray = Array.isArray(remoteVal);
    if ((!hasLocal || localIsArray) && (!hasRemote || remoteIsArray)) {
      return mergeEntityArray(localIsArray ? localVal : [], remoteIsArray ? remoteVal : [], path, ctx);
    }
  }

  if (!hasLocal) {
    const tomb = ctx.localTombs[path];
    if (tomb && compareStamps(tomb, ctx.remoteClock(path)) > 0) return SYNC_MISSING;
    return safeClone(remoteVal);
  }
  if (!hasRemote) {
    const tomb = ctx.remoteTombs[path];
    if (tomb && compareStamps(tomb, ctx.localClock(path)) > 0) return SYNC_MISSING;
    return safeClone(localVal);
  }

  if (localVal === remoteVal) return localVal;
  if (isPlainObject(localVal) && isPlainObject(remoteVal)) {
    return mergeObject(localVal, remoteVal, path, ctx);
  }

  const localClock = ctx.localClock(path);
  const remoteClock = ctx.remoteClock(path);
  return compareStamps(localClock, remoteClock) >= 0 ? safeClone(localVal) : safeClone(remoteVal);
}

function mergeObject(localObj, remoteObj, path, ctx) {
  const out = {};
  const keys = new Set([...Object.keys(localObj), ...Object.keys(remoteObj)]);
  keys.forEach(k => {
    if (k === '__sync') return;
    if (path === '' && k === 'activePageIndex') {
      if (localObj[k] !== undefined) out[k] = localObj[k];
      else if (remoteObj[k] !== undefined) out[k] = remoteObj[k];
      return;
    }
    if (CLOUD_DERIVED_KEYS.has(k)) {
      if (localObj[k] !== undefined) out[k] = safeClone(localObj[k]);
      else if (remoteObj[k] !== undefined) out[k] = safeClone(remoteObj[k]);
      return;
    }
    const childPath = path ? path + '/' + k : k;
    const value = mergeValue(localObj[k], remoteObj[k], childPath, ctx);
    if (value !== SYNC_MISSING) out[k] = value;
  });
  return out;
}

// Una pagina protetta non si elimina con il merge: un tombstone (remoto o
// locale, per esempio di un client vecchio) non può toglierla dallo stato.
function isProtectedPageEntity(path, entity) {
  return path === 'pages' && !!entity && entity.protected === true;
}

function mergeEntityArray(localArr, remoteArr, path, ctx) {
  const localList = Array.isArray(localArr) ? localArr.filter(isEntityRecord) : [];
  const remoteList = Array.isArray(remoteArr) ? remoteArr.filter(isEntityRecord) : [];
  const localMap = new Map(localList.map(e => [e.id, e]));
  const remoteMap = new Map(remoteList.map(e => [e.id, e]));

  const order = [];
  const seen = new Set();
  localList.forEach(e => { if (!seen.has(e.id)) { seen.add(e.id); order.push(e.id); } });
  remoteList.forEach(e => { if (!seen.has(e.id)) { seen.add(e.id); order.push(e.id); } });

  const out = [];
  order.forEach(id => {
    const entityPath = path + '/' + id;
    const localEntity = localMap.get(id);
    const remoteEntity = remoteMap.get(id);

    if (localEntity && remoteEntity) {
      const merged = mergeValue(localEntity, remoteEntity, entityPath, ctx);
      if (merged !== SYNC_MISSING) out.push(merged);
      return;
    }
    if (localEntity) {
      const locked = isProtectedPageEntity(path, localEntity);
      const tomb = ctx.remoteTombs[entityPath];
      if (!locked && tomb && compareStamps(tomb, ctx.localEntityClock(entityPath)) > 0) return;
      out.push(safeClone(localEntity));
      return;
    }
    if (remoteEntity) {
      const locked = isProtectedPageEntity(path, remoteEntity);
      const tomb = ctx.localTombs[entityPath];
      if (!locked && tomb && compareStamps(tomb, ctx.remoteEntityClock(entityPath)) > 0) return;
      out.push(safeClone(remoteEntity));
    }
  });
  return out;
}

// Confronto profondo senza creare stringhe o copie giganti dello stato.
function syncStateEqual(a, b, opts) {
  const options = opts || {};
  const skipSync = !!options.ignoreSync;
  const skipActive = !!options.ignoreActive;
  const skipDerived = !!options.ignoreDerived;
  function equal(x, y, path) {
    if (x === y) return true;
    if (x === undefined || y === undefined || x === null || y === null) return false;
    const xIsArray = Array.isArray(x);
    const yIsArray = Array.isArray(y);
    if (xIsArray || yIsArray) {
      if (!xIsArray || !yIsArray || x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) {
        if (!equal(x[i], y[i], path + '/' + i)) return false;
      }
      return true;
    }
    if (isPlainObject(x) && isPlainObject(y)) {
      const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
      for (const k of keys) {
        if (skipDerived && CLOUD_DERIVED_KEYS.has(k)) continue;
        if (skipSync && k === '__sync') continue;
        if (skipActive && path === '' && k === 'activePageIndex') continue;
        const xv = x[k];
        const yv = y[k];
        if (xv === undefined && yv === undefined) continue;
        if (xv === undefined || yv === undefined) return false;
        if (!equal(xv, yv, path ? path + '/' + k : k)) return false;
      }
      return true;
    }
    return false;
  }
  return equal(a, b, '');
}

// Esposto per i test automatici del merge.
window.__cascadeMerge = mergeDiagrams;
window.__cascadeSyncMeta = () => appState && appState.__sync ? appState.__sync : null;

// ===== APPLICAZIONE DELLO STATO MERGIATO =====

function adoptLocalState(merged, options) {
  if (!merged || !Array.isArray(merged.pages) || merged.pages.length === 0) return false;
  const opts = options || {};
  const previousState = appState;
  appState = merged;
  alignParamNamesAcrossParts(appState);
  ensureAccessUsers();
  appState.priorityScoreDivisor=getPriorityScoreDivisor();

  persistParamNamesToStorage(appState.tableParamNames);
  if (!Number.isInteger(appState.activePageIndex) || appState.activePageIndex < 0 || appState.activePageIndex >= appState.pages.length) {
    appState.activePageIndex = 0;
  }
  if (!Array.isArray(appState.tableParamNames) || !appState.tableParamNames.length) {
    appState.tableParamNames = DEFAULT_TABLE_PARAM_NAMES.slice();
  }

  pruneSyncMetaForState(appState);
  syncShadow = buildSyncShadow(appState);
  syncShadowDirty = false;
  // I nomi file vengono normalizzati dopo la fotografia del merge: le
  // eventuali correzioni locali (blocco e unicità) restano da sincronizzare.
  ensurePartFileNames();
  observeMetaClocks(appState.__sync);
  try { writeLocalState(opts.updatedAt || new Date().toISOString()); } catch (e) {}

  const changed = !syncStateEqual(appState, previousState, { ignoreSync: true, ignoreActive: true, ignoreDerived: true });
  if (changed) {
    renderTabs();
    renderDiagram();
  }
  if (opts.status) setSyncStatus('online', opts.status);
  if (opts.toast && changed) showToast('Diagramma aggiornato da un collaboratore', 'info');
  syncAccessIdentity();
  if (changed) pushEditHistoryEntry('Aggiornamento dal cloud', false);
  return changed;
}

// ===== CLOUD: CONNESSIONE E SCRITTURA =====

// Inizializzazione sincrona del client: nessun await qui dentro.
function initSupabase() {
  cloudGeneration++;
  cloudSyncQueued = false;
  teardownCloud();
  if (!cloudDiagramId()) {
    supabaseClient = null;
    supabaseConfig = null;
    prefillSupabaseBar();
    setSyncStatus('local', isTestModeEnabled() ? 'Modalità test · Locale' : 'Locale');
    return false;
  }
  const builtIn = getBuiltInSupabaseConfig();
  const storedUrl = (localStorage.getItem('supabase_url') || '').trim().replace(/\/+$/, '');
  const storedKey = (localStorage.getItem('supabase_key') || '').trim();
  // La configurazione inclusa nell'app ha priorita': chi apre il link GitHub
  // inserisce solo il nome, senza URL e chiave.
  const url = builtIn.url || storedUrl;
  const key = builtIn.key || storedKey;
  prefillSupabaseBar();
  if (!url || !key) {
    supabaseClient = null;
    supabaseConfig = null;
    setSyncStatus('local', 'Locale');
    return false;
  }
  if (typeof window.supabase === 'undefined' || typeof window.supabase.createClient !== 'function') {
    supabaseClient = null;
    supabaseConfig = null;
    setSyncStatus('error', 'Libreria non caricata');
    console.error('Supabase JS non disponibile: controlla la connessione a Internet (CDN).');
    return false;
  }
  try {
    supabaseClient = window.supabase.createClient(url, key, {
      realtime: { params: { eventsPerSecond: 20 } }
    });
    supabaseConfig = { url, key };
    setSyncStatus('syncing', 'Connessione...');
    return true;
  } catch (e) {
    console.error('Creazione client Supabase fallita:', e);
    supabaseClient = null;
    supabaseConfig = null;
    setSyncStatus('error', 'Configurazione non valida');
    return false;
  }
}

function saveSupabaseFromHtml() {
  const urlEl = document.getElementById('html_supabase_url');
  const keyEl = document.getElementById('html_supabase_key');
  const currentUser = getCurrentAccessUser();
  if (!currentUser) {
    showToast('Seleziona un utente per accedere', 'error');
    openNameGate();
    return;
  }
  const builtIn = getBuiltInSupabaseConfig();
  const typedUrl = (urlEl ? urlEl.value : '').trim().replace(/\/+$/, '');
  const typedKey = (keyEl ? keyEl.value : '').trim();
  const url = builtIn.url || typedUrl;
  const key = builtIn.key || typedKey;
  if (!url || !key) {
    showToast('Supabase non configurato: mancano URL e Anon Key', 'error');
    setSyncStatus('error', 'Credenziali mancanti');
    return;
  }
  if (!/^https?:\/\//i.test(url)) {
    showToast('URL non valido: deve iniziare con https://', 'error');
    return;
  }
  if (!builtIn.url && typedUrl) localStorage.setItem('supabase_url', typedUrl);
  if (!builtIn.key && typedKey) localStorage.setItem('supabase_key', typedKey);
  updateCurrentUserStorage(currentUser);
  if (initSupabase()) {
    connectCloud(true);
    showToast('Sincronizzazione avviata come ' + currentUser.name + '.', 'info');
  } else {
    showToast('Impossibile inizializzare Supabase (libreria CDN non caricata?)', 'error');
  }
}

async function connectCloud(force, options) {
  const opts = options || {};
  if (!supabaseClient) return false;
  const token = ++cloudConnectToken;
  const generation = cloudGeneration;
  setSyncStatus('syncing', 'Sincronizzazione...');
  try {
    // Prima si allinea il documento, poi si attivano realtime e presenza:
    // il diagramma non parte da una copia locale prima del confronto Cloud.
    const ok = await requestCloudSync(true);
    if (token !== cloudConnectToken || generation !== cloudGeneration) return false;
    if (!ok) throw new Error('Sincronizzazione iniziale non riuscita');
    try {
      setupRealtime();
      setupPresence();
    } catch (realtimeError) {
      console.warn('Realtime/presenza non disponibili:', realtimeError);
    }
    await touchPresence();
    if (token !== cloudConnectToken || generation !== cloudGeneration) return false;
    startHeartbeat();
    await refreshActiveUsers();
    if (token !== cloudConnectToken || generation !== cloudGeneration) return false;
    setSyncStatus('online', 'Cloud connesso');
    return true;
  } catch (e) {
    if (token === cloudConnectToken && generation === cloudGeneration) {
      console.error('Connessione Cloud fallita:', e);
      setSyncStatus('error', 'Connessione fallita');
      if (!opts.silent) showToast('Supabase: ' + (e && e.message ? e.message : e), 'error');
    }
    return false;
  }
}

function sameRemoteTimestamp(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta === tb;
}

async function insertCloudState(state) {
  const nowIso = new Date().toISOString();
  const { error } = await supabaseClient.from('diagrams').insert({
    id: cloudDiagramId(),
    name: (state.pages && state.pages[0] && state.pages[0].name) || CLOUD_DIAGRAM_NAME,
    state: state,
    updated_at: nowIso
  });
  if (error) {
    if (error.code === '23505') { cloudSyncQueued = true; return false; }
    throw error;
  }
  lastRemoteUpdatedAt = nowIso;
  return true;
}

async function writeCloudStateCas(state, expectedUpdatedAt) {
  const targetId = cloudDiagramId();
  if (!targetId) throw new Error('Cloud non configurato');
  const nowIso = new Date().toISOString();
  let query = supabaseClient
    .from('diagrams')
    .update({
      name: (state.pages && state.pages[0] && state.pages[0].name) || CLOUD_DIAGRAM_NAME,
      state: state,
      updated_at: nowIso
    })
    .eq('id', targetId);
  if (expectedUpdatedAt) query = query.eq('updated_at', expectedUpdatedAt);
  const { data, error } = await query.select('id,updated_at');
  if (error) throw error;
  if (!data || !data.length) return false;
  lastRemoteUpdatedAt = (data[0] && data[0].updated_at) || nowIso;
  return true;
}

async function cloudSyncOnce(force) {
  if (!supabaseClient || !supabaseConfig || !cloudDiagramId()) return false;
  const generation = cloudGeneration;
  const versionAtStart = localChangeVersion;
  if (syncShadowDirty || !syncShadow) captureLocalChanges();

  // Percorso rapido: si invia solo lo stato locale con una UPDATE condizionata
  // sull'ultimo updated_at conosciuto. Niente download, cloni o merge completi
  // finche' nessun altro collaboratore ha scritto nel frattempo.
  if (!force && lastRemoteUpdatedAt && !localDocWasBlank) {
    if (localCloudDirty) {
      const ok = await writeCloudStateCas(appState, lastRemoteUpdatedAt);
      if (generation !== cloudGeneration) return false;
      if (ok) {
        if (localChangeVersion === versionAtStart) localCloudDirty = false;
        setSyncStatus('online', 'Salvato');
        return true;
      }
    } else {
      const { data: metaRow, error: metaError } = await supabaseClient
        .from('diagrams')
        .select('updated_at')
        .eq('id', cloudDiagramId())
        .maybeSingle();
      if (generation !== cloudGeneration) return false;
      if (metaError) throw metaError;
      if (!metaRow) {
        const ok = await insertCloudState(appState);
        if (generation !== cloudGeneration) return false;
        if (!ok) return false;
        if (localChangeVersion === versionAtStart) localCloudDirty = false;
        localDocWasBlank = false;
        setSyncStatus('online', 'Salvato');
        return true;
      }
      if (sameRemoteTimestamp(metaRow.updated_at, lastRemoteUpdatedAt)) {
        if (localChangeVersion === versionAtStart) localCloudDirty = false;
        setSyncStatus('online', 'Salvato');
        return true;
      }
      // Il cloud e' cambiato: si passa al confronto completo qui sotto.
    }
  }

  const { data, error } = await supabaseClient
    .from('diagrams')
    .select('state,updated_at')
    .eq('id', cloudDiagramId())
    .maybeSingle();
  if (generation !== cloudGeneration) return false;
  if (error) throw error;

  if (!data) {
    const ok = await insertCloudState(appState);
    if (generation !== cloudGeneration) return false;
    if (!ok) return false;
    if (localChangeVersion === versionAtStart) localCloudDirty = false;
    localDocWasBlank = false;
    setSyncStatus('online', 'Salvato');
    return true;
  }

  const remoteState = data.state;
  const remoteUpdatedAt = data.updated_at;
  lastRemoteUpdatedAt = remoteUpdatedAt;

  if (!isValidDiagramState(remoteState)) {
    const ok = await writeCloudStateCas(appState, remoteUpdatedAt);
    if (generation !== cloudGeneration) return false;
    if (!ok) { cloudSyncQueued = true; return false; }
    if (localChangeVersion === versionAtStart) localCloudDirty = false;
    localDocWasBlank = false;
    setSyncStatus('online', 'Salvato');
    return true;
  }

  // Un client appena aperto non ha un documento proprio: adotta quello remoto.
  if (localDocWasBlank) {
    const remoteCopy = safeClone(remoteState);
    prepareSyncStateForMerge(remoteCopy, [Date.parse(remoteUpdatedAt || '') || 0, 0, 'remote'], 'remote');
    adoptLocalState(remoteCopy, { updatedAt: remoteUpdatedAt, status: 'Aggiornato' });
    localDocWasBlank = false;
    if (!syncStateEqual(remoteCopy, remoteState, { ignoreActive: true, ignoreDerived: true })) {
      const ok = await writeCloudStateCas(remoteCopy, remoteUpdatedAt);
      if (generation !== cloudGeneration) return false;
      if (!ok) { cloudSyncQueued = true; return false; }
    }
    if (localChangeVersion === versionAtStart) localCloudDirty = false;
    setSyncStatus('online', 'Cloud connesso');
    return true;
  }

  const result = mergeDiagrams(appState, lastLocalChangeAt, remoteState, remoteUpdatedAt);
  if (generation !== cloudGeneration) return false;

  const changed = adoptLocalState(result.state, { updatedAt: remoteUpdatedAt });

  if (result.remoteChanged) {
    const ok = await writeCloudStateCas(result.state, remoteUpdatedAt);
    if (generation !== cloudGeneration) return false;
    if (!ok) { cloudSyncQueued = true; return false; }
    if (localChangeVersion === versionAtStart) localCloudDirty = false;
    setSyncStatus('online', 'Salvato');
    return true;
  }

  if (localChangeVersion === versionAtStart) localCloudDirty = false;
  setSyncStatus('online', changed ? 'Aggiornato' : (force ? 'Cloud connesso' : 'Salvato'));
  return true;
}

let cloudSyncPromise = null;

function requestCloudSync(force) {
  if (!supabaseClient) return Promise.resolve(false);
  if (cloudSyncPromise) {
    cloudSyncQueued = true;
    return cloudSyncPromise;
  }
  cloudSyncPromise = (async () => {
    cloudSyncRunning = true;
    let ok = true;
    try {
      for (let attempt = 0; attempt < 6; attempt++) {
        cloudSyncQueued = false;
        ok = await cloudSyncOnce(force && attempt === 0);
        if (!cloudSyncQueued) break;
      }
      return ok;
    } catch (syncError) {
      console.error('Salvataggio Cloud fallito:', syncError);
      const msg = String((syncError && syncError.message) || syncError || '');
      const blocked = !!(syncError && (String(syncError.code || '') === '23514' || /protetta|massiva/i.test(msg)));
      if (supabaseClient) setSyncStatus('error', blocked ? 'Salvataggio bloccato' : 'Salvataggio non riuscito');
      if (blocked && supabaseClient) {
        showToast('Salvataggio bloccato dal database: ' + msg, 'error', 8000);
        recoverFromRejectedCloudSave();
      }
      return false;
    } finally {
      cloudSyncRunning = false;
      cloudSyncPromise = null;
      const queued = cloudSyncQueued;
      cloudSyncQueued = false;
      if (queued && supabaseClient) setTimeout(() => requestCloudSync(false), 80);
    }
  })();
  return cloudSyncPromise;
}

async function pushCloudState(force) {
  return requestCloudSync(!!force);
}

function scheduleCloudSave() {
  if (!supabaseClient || isApplyingRemote) return;
  if (cloudSaveTimer) clearTimeout(cloudSaveTimer);
  cloudSaveTimer = setTimeout(() => {
    cloudSaveTimer = null;
    requestCloudSync(false);
  }, 450);
}

// ===== CRONOLOGIA VERSIONI NEL CLOUD =====
let versionHistoryRows = [];

function closeVersionHistoryModal(){ const m=document.getElementById('versionHistoryModal'); if(!m) return; m.classList.remove('open'); setTimeout(()=>{ m.classList.add('hidden'); }, 200); }

function renderVersionHistoryList(rows){
  const body=document.getElementById('versionHistoryBody');
  const undoBtn=document.getElementById('undoLastSaveBtn');
  if(undoBtn) undoBtn.disabled=!rows.length;
  if(!body) return;
  if(!rows.length){ body.innerHTML='<p class="form-section-text">Nessuna versione salvata finora.</p>'; return; }
  body.innerHTML='<p class="form-section-text">Ogni salvataggio nel Cloud conserva la versione precedente. "Ripristina" rimette il diagramma com\'era: lo stato attuale viene prima copiato nella cronologia.</p><div class="version-list">'+rows.map((r,idx)=>{
    const when=r.saved_at?new Date(r.saved_at).toLocaleString('it-IT'):'';
    const summary=(r.pages_count||0)+' pagine · '+(r.phases_count||0)+' fasi · '+(r.connections_count||0)+' collegamenti';
    const badge=idx===0?' <span class="version-badge">Prima dell\'ultimo salvataggio</span>':'';
    return `<div class="version-item"><div class="version-item-copy"><b>${escapeHtml(when)}${badge}</b><small>${escapeHtml(summary)}${r.pages_names?' · '+escapeHtml(String(r.pages_names)):''}</small></div><button type="button" class="btn btn-secondary btn-sm" onclick="restoreVersionFromHistory(${Number(r.id)})">Ripristina</button></div>`;
  }).join('')+'</div>';
}

async function openVersionHistoryModal(){
  if(!isCurrentUserAdmin()){ showToast("Solo l'amministratore può vedere la cronologia versioni",'error'); return; }
  const modal=document.getElementById('versionHistoryModal'); if(!modal) return;
  modal.classList.remove('hidden'); modal.classList.add('open');
  const body=document.getElementById('versionHistoryBody');
  const undoBtn=document.getElementById('undoLastSaveBtn');
  versionHistoryRows=[];
  if(undoBtn) undoBtn.disabled=true;
  if(!supabaseClient || !cloudDiagramId()){
    if(body) body.innerHTML='<p class="form-section-text">Cronologia non disponibile: il Cloud non è collegato in questo momento'+(isTestModeEnabled()?' (modalità test).':'.')+'</p>';
    return;
  }
  if(body) body.innerHTML='<p class="form-section-text">Caricamento cronologia...</p>';
  try{
    const { data, error } = await supabaseClient.from('diagrams_history_info')
      .select('id,saved_at,name,pages_count,pages_names,phases_count,connections_count')
      .eq('diagram_id', cloudDiagramId())
      .order('id',{ascending:false}).limit(30);
    if(error) throw error;
    versionHistoryRows=Array.isArray(data)?data:[];
    renderVersionHistoryList(versionHistoryRows);
  }catch(e){
    console.error('Cronologia versioni non disponibile:', e);
    if(body) body.innerHTML='<p class="form-section-text">Cronologia non disponibile: '+escapeHtml(String(e&&e.message?e.message:e))+'</p>';
  }
}

async function restoreVersionFromHistory(historyId){
  if(!isCurrentUserAdmin()){ showToast("Solo l'amministratore può ripristinare una versione",'error'); return; }
  const targetId=cloudDiagramId();
  if(!supabaseClient || !targetId){ showToast('Cloud non collegato: ripristino non disponibile','error'); return; }
  const row=versionHistoryRows.find(r=>Number(r.id)===Number(historyId));
  const when=row&&row.saved_at?new Date(row.saved_at).toLocaleString('it-IT'):'';
  if(!confirm('Ripristinare la versione'+(when?' del '+when:'')+'? Lo stato attuale viene prima salvato nella cronologia.')) return;
  setSyncStatus('syncing','Ripristino...');
  try{
    const { data, error } = await supabaseClient.from('diagrams_history').select('state')
      .eq('id', historyId).eq('diagram_id', targetId).maybeSingle();
    if(error) throw error;
    if(!data || !isValidDiagramState(data.state)){ showToast('Versione non valida o non trovata','error'); setSyncStatus('online','Cloud connesso'); return; }
    const target=safeClone(data.state);
    const fallback=[Date.parse((row&&row.row_updated_at)||'')||0,0,'remote'];
    const prepared=prepareSyncMetaForState(target, fallback, 'remote');
    target.__sync=prepared.meta;
    // Ogni valore ripristinato riceve un orologio nuovo: batte le modifiche
    // successive presenti negli altri browser.
    Object.keys(target.__sync.clocks).forEach(k=>{ target.__sync.clocks[k]=nextStamp(); });
    (appState.pages||[]).forEach(pp=>{
      if(!pp||pp.protected!==true) return;
      const found=(target.pages||[]).find(p=>p&&p.id===pp.id);
      if(found) found.protected=true;
    });
    const missingProtected=(appState.pages||[]).find(pp=>pp&&pp.protected===true&&!(target.pages||[]).some(p=>p&&p.id===pp.id));
    if(missingProtected){
      showToast('Ripristino bloccato: la versione non contiene la pagina protetta "'+(missingProtected.name||'')+'".','error',8000);
      setSyncStatus('online','Cloud connesso'); return;
    }
    // Le entita' aggiunte dopo la versione scelta vengono segnate come eliminate.
    const targetPaths=collectExistingEntityPaths(target);
    collectExistingEntityPaths(appState).forEach(p=>{ if(!targetPaths.has(p)) target.__sync.tombs[p]=nextStamp(); });
    const ok=await writeCloudStateCas(target, lastRemoteUpdatedAt);
    if(!ok){ showToast('Il diagramma è cambiato nel frattempo: riprova il ripristino.','error',7000); setSyncStatus('online','Cloud connesso'); return; }
    const localCopy=safeClone(target);
    localCloudDirty=false;
    adoptLocalState(localCopy, { updatedAt: lastRemoteUpdatedAt, status: 'Versione ripristinata' });
    closeVersionHistoryModal();
    showToast('Versione ripristinata.','success',4000);
  }catch(e){
    console.error('Ripristino versione fallito:', e);
    showToast('Ripristino non riuscito: '+String(e&&e.message?e.message:e),'error',8000);
    setSyncStatus('online','Cloud connesso');
  }
}

async function undoLastCloudSave(){
  if(!isCurrentUserAdmin()) return;
  if(!versionHistoryRows.length){ showToast('Nessuna versione da ripristinare','info'); return; }
  await restoreVersionFromHistory(versionHistoryRows[0].id);
}

// Se il database rifiuta un salvataggio (pagina protetta o riduzione massiva),
// si riallinea subito lo stato locale all'ultima versione valida nel Cloud.
let recoveringFromRejectedSave=false;
async function recoverFromRejectedCloudSave(){
  const targetId=cloudDiagramId();
  if(recoveringFromRejectedSave || !supabaseClient || !targetId) return;
  recoveringFromRejectedSave=true;
  try{
    const { data, error } = await supabaseClient.from('diagrams').select('state,updated_at').eq('id', targetId).maybeSingle();
    if(error) throw error;
    if(!data || !isValidDiagramState(data.state)) return;
    const remoteCopy=safeClone(data.state);
    prepareSyncStateForMerge(remoteCopy, [Date.parse(data.updated_at||'')||0,0,'remote'], 'remote');
    lastRemoteUpdatedAt=data.updated_at;
    localCloudDirty=false;
    adoptLocalState(remoteCopy, { updatedAt: data.updated_at, status: 'Cloud connesso' });
    localDocWasBlank=false;
    setSyncStatus('online','Cloud connesso');
    showToast('Salvataggio annullato: il diagramma è tornato alla versione valida nel Cloud.','info',7000);
  }catch(e){ console.error('Ripristino dopo salvataggio rifiutato fallito:', e); }
  finally{ recoveringFromRejectedSave=false; }
}

function receiveRemoteState(state, updatedAt, silent) {
  if (!isValidDiagramState(state)) return false;
  if (!supabaseClient) return false;
  if (lastRemoteUpdatedAt && sameRemoteTimestamp(updatedAt, lastRemoteUpdatedAt)) return false;
  const versionAtStart = localChangeVersion;
  if (syncShadowDirty || !syncShadow) captureLocalChanges();
  const result = mergeDiagrams(appState, lastLocalChangeAt, state, updatedAt);
  const changed = adoptLocalState(result.state, {
    updatedAt: updatedAt,
    status: result.localChanged ? 'Aggiornato' : null,
    toast: !silent
  });
  lastRemoteUpdatedAt = updatedAt;
  if (result.localChanged) setSyncStatus('online', 'Aggiornato');
  if (result.remoteChanged) {
    localCloudDirty = true;
    if (!cloudSaveTimer) {
      if (cloudSyncRunning) cloudSyncQueued = true;
      else scheduleCloudSave();
    }
  } else if (localChangeVersion === versionAtStart) {
    localCloudDirty = false;
  }
  return changed;
}

function queueRemoteState(state, updatedAt) {
  if (!isValidDiagramState(state)) return;
  if (lastRemoteUpdatedAt && sameRemoteTimestamp(updatedAt, lastRemoteUpdatedAt)) return;
  pendingRemoteState = { state, updatedAt };
  if (remoteApplyTimer) clearTimeout(remoteApplyTimer);
  remoteApplyTimer = setTimeout(() => {
    remoteApplyTimer = null;
    const pending = pendingRemoteState;
    pendingRemoteState = null;
    if (!pending) return;
    if (lastRemoteUpdatedAt && sameRemoteTimestamp(pending.updatedAt, lastRemoteUpdatedAt)) return;
    receiveRemoteState(pending.state, pending.updatedAt, false);
  }, 120);
}

function applyRemoteState(state, updatedAt, force, silent) {
  return receiveRemoteState(state, updatedAt, silent);
}

function setupRealtime() {
  const targetId = cloudDiagramId();
  if (!supabaseClient || !targetId) return;
  try { if (cloudChannel) supabaseClient.removeChannel(cloudChannel); } catch (e) {}
  cloudChannel = supabaseClient
    .channel('diagram-doc-' + targetId)
    .on('postgres_changes',
      { event: '*', schema: 'public', table: 'diagrams', filter: 'id=eq.' + targetId },
      (payload) => {
        const row = payload && payload.new;
        if (!row || row.id !== targetId || !row.state) return;
        // Ignora subito l'eco del proprio salvataggio (evita merge e RAM inutili).
        if (lastRemoteUpdatedAt && sameRemoteTimestamp(row.updated_at, lastRemoteUpdatedAt)) return;
        queueRemoteState(row.state, row.updated_at);
      })
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        realtimeReady = true;
        setSyncStatus('online', 'Realtime attivo');
        if (realtimeWasSubscribed && supabaseClient) {
          if (realtimeReconcileTimer) clearTimeout(realtimeReconcileTimer);
          realtimeReconcileTimer = setTimeout(() => {
            realtimeReconcileTimer = null;
            if (supabaseClient) requestCloudSync(false);
          }, 500);
        }
        realtimeWasSubscribed = true;
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        realtimeReady = false;
        setSyncStatus('error', 'Realtime non disponibile');
      }
    });
}

// ===== PRESENZA =====

function setupPresence() {
  if (!supabaseClient) return;
  try { if (presenceChannel) supabaseClient.removeChannel(presenceChannel); } catch (e) {}
  presenceChannel = supabaseClient
    .channel('active-users-' + CLOUD_USER_ID)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'active_users' }, () => {
      if (presenceRefreshTimer) clearTimeout(presenceRefreshTimer);
      presenceRefreshTimer = setTimeout(() => {
        presenceRefreshTimer = null;
        refreshActiveUsers();
      }, 300);
    })
    .subscribe();
}

async function touchPresence() {
  if (!supabaseClient) return;
  try {
    const { error } = await supabaseClient.from('active_users').upsert({
      user_id: CLOUD_USER_ID,
      display_name: getDisplayName(),
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id' });
    if (error) console.warn('Presenza non aggiornata:', error.message);
  } catch (e) {
    console.warn('Presenza non aggiornata:', e);
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    touchPresence();
    refreshActiveUsers();
  }, CLOUD_HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

async function refreshActiveUsers() {
  if (!supabaseClient) {
    activeUsers = [];
    updatePresenceUI();
    return;
  }
  try {
    const { data, error } = await supabaseClient
      .from('active_users')
      .select('user_id,display_name,updated_at')
      .order('updated_at', { ascending: false });
    if (error) {
      console.warn('Lettura collaboratori fallita:', error.message);
      return;
    }
    const cutoff = Date.now() - CLOUD_ACTIVE_WINDOW_MS;
    activeUsers = (data || []).filter(u => {
      const t = new Date(u.updated_at).getTime();
      return !Number.isFinite(t) || t >= cutoff;
    });
    if (!activeUsers.some(u => u.user_id === CLOUD_USER_ID)) {
      activeUsers.push({ user_id: CLOUD_USER_ID, display_name: getDisplayName(), updated_at: new Date().toISOString() });
    }
    updatePresenceUI();
  } catch (e) {
    console.warn('Lettura collaboratori fallita:', e);
  }
}

function updatePresenceUI() {
  const indicator = document.getElementById('presenceIndicator');
  const countEl = document.getElementById('activeUsersCount');
  if (!indicator) return;
  if (!supabaseClient) {
    indicator.classList.add('hidden');
    return;
  }
  const count = activeUsers.length;
  if (countEl) countEl.textContent = String(count);
  const mobilePresence = document.getElementById('mobilePresenceText');
  if (mobilePresence) mobilePresence.textContent = count ? ' · ' + count + ' attivi' : '';
  indicator.classList.toggle('hidden', count === 0);
  indicator.title = count
    ? 'Collaboratori attivi: ' + activeUsers.map(u => u.display_name || u.user_id).join(', ')
    : 'Nessun collaboratore attivo';
}

function leavePresence() {
  if (!supabaseConfig) return;
  const endpoint = supabaseConfig.url + '/rest/v1/active_users?user_id=eq.' + encodeURIComponent(CLOUD_USER_ID);
  try {
    fetch(endpoint, {
      method: 'DELETE',
      keepalive: true,
      headers: {
        'apikey': supabaseConfig.key,
        'Authorization': 'Bearer ' + supabaseConfig.key
      }
    }).catch(() => {});
  } catch (e) {}
  try {
    if (supabaseClient) supabaseClient.from('active_users').delete().eq('user_id', CLOUD_USER_ID).then(() => {}).catch(() => {});
  } catch (e) {}
}

async function testConnection() {
  if (!supabaseClient && !initSupabase()) {
    showToast('Inserisci URL e Anon Key, poi premi Salva', 'info');
    return { error: 'Supabase non configurato' };
  }
  setSyncStatus('syncing', 'Test...');
  try {
    const { error: diagramsError } = await supabaseClient.from('diagrams').select('id').limit(1);
    if (diagramsError) throw diagramsError;
    const { error: usersError } = await supabaseClient.from('active_users').select('user_id').limit(1);
    if (usersError) throw usersError;
    setSyncStatus('online', 'Test OK');
    showToast('Connessione Supabase OK: tabelle raggiungibili', 'success');
    await connectCloud(true);
    return { ok: true };
  } catch (e) {
    console.error('Test Supabase fallito:', e);
    setSyncStatus('error', 'Test fallito');
    showToast('Supabase: ' + (e && e.message ? e.message : e), 'error');
    return { error: e && e.message ? e.message : String(e) };
  }
}
window.testSupabaseConnection = testConnection;

async function syncNow() {
  if (!supabaseClient) {
    showToast('Supabase non configurato: inserisci URL e Anon Key', 'info');
    return false;
  }
  setSyncStatus('syncing', 'Sincronizzazione...');
  const ok = await requestCloudSync(true);
  showToast(ok ? 'Sincronizzato con il Cloud' : 'Errore di sincronizzazione', ok ? 'success' : 'error');
  return ok;
}

// ===== STATE =====
let appState = {
  activePageIndex: 0,
  pages: [],
  accessUsers: defaultAccessUsers(),
  priorityScoreDivisor: 75,
  tableParamNames: ["Parametro A","Parametro B","Parametro C","Parametro D","Parametro E"]
};
let fileHandle = null;
let activeHoverPath = [];

// ===== UTIL =====
const uid = (p='id') => p + '_' + Math.random().toString(36).substring(2,9);
const escapeHtml = s => !s ? '' : String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#039;');
const getGlobalNames = () => { if(!Array.isArray(appState.tableParamNames)||!appState.tableParamNames.length) appState.tableParamNames=DEFAULT_TABLE_PARAM_NAMES.slice(); return appState.tableParamNames; };
const createDefaultTableValues = () => getGlobalNames().map(n=>({name:n,value:''}));
const DEFAULT_TABLE_PARAM_NAMES = ["Parametro A","Parametro B","Parametro C","Parametro D","Parametro E"];
const normalizeTableParamNames = names => {
  const source = Array.isArray(names) ? names : [];
  if (!source.length) return DEFAULT_TABLE_PARAM_NAMES.slice();
  return source.map((name, i) => {
    const v = name != null ? String(name).trim() : '';
    return v || DEFAULT_TABLE_PARAM_NAMES[i] || ('Parametro ' + (i + 1));
  });
};
const createTableValuesFrom = names => names.map(n => ({ name: n, value: '' }));
// I nomi dei parametri vengono salvati anche in una chiave dedicata: cosi'
// restano sempre, anche quando lo stato principale viene riallineato dal cloud.
const PARAM_NAMES_STORAGE_KEY = 'cascade_table_param_names';
let paramNameLiveTimer = null;
function persistParamNamesToStorage(names) {
  try {
    localStorage.setItem(PARAM_NAMES_STORAGE_KEY, JSON.stringify(normalizeTableParamNames(names)));
  } catch (e) {}
}
function restoreParamNamesFromStorage() {
  try {
    const raw = localStorage.getItem(PARAM_NAMES_STORAGE_KEY);
    if (!raw) return false;
    const saved = JSON.parse(raw);
    if (!Array.isArray(saved) || !saved.length) return false;
    appState.tableParamNames = normalizeTableParamNames(saved);
    return true;
  } catch (e) { return false; }
}
// I nomi sono globali: ogni parte, anche quelle create in passato, usa gli
// stessi nomi nello stesso ordine.
function alignParamNamesAcrossParts(state) {
  if (!state || !Array.isArray(state.pages)) return false;
  const names = normalizeTableParamNames(state.tableParamNames);
  state.tableParamNames = names;
  let changed = false;
  state.pages.forEach(pg => {
    if (!pg || !Array.isArray(pg.connections)) return;
    pg.connections.forEach(c => {
      const old = Array.isArray(c.tableValues) ? c.tableValues : [];
      if (old.length !== names.length) changed = true;
      c.tableValues = names.map((name, i) => {
        const tv = old[i];
        if (!tv || tv.name !== name) changed = true;
        return { name, value: tv && tv.value != null ? String(tv.value) : '' };
      });
    });
  });
  return changed;
}
// Rinomina un parametro in TUTTE le parti di TUTTE le pagine, subito.
function renameParamEverywhere(index, rawName, opts) {
  const options = opts || {};
  const names = normalizeTableParamNames(appState.tableParamNames).slice();
  if (index < 0 || index >= names.length) return 0;
  const cleaned = rawName == null ? '' : String(rawName).trim();
  names[index] = cleaned || DEFAULT_TABLE_PARAM_NAMES[index] || ('Parametro ' + (index + 1));
  appState.tableParamNames = names;
  persistParamNamesToStorage(names);
  let changed = 0;
  appState.pages.forEach(pg => {
    if (!pg || !Array.isArray(pg.connections)) return;
    pg.connections.forEach(c => {
      const old = Array.isArray(c.tableValues) ? c.tableValues : [];
      c.tableValues = names.map((name, i) => {
        if (old[i] && old[i].name !== name) changed++;
        return { name, value: old[i] && old[i].value != null ? String(old[i].value) : '' };
      });
    });
  });
  if (!options.keepInputs) {
    const settingInputs = document.querySelectorAll('#settingsParamInputs input');
    if (settingInputs[index] && settingInputs[index].value !== names[index]) settingInputs[index].value = names[index];
    const partRows = document.querySelectorAll('#tableInputs .table-input-row');
    if (partRows[index]) {
      const input = partRows[index].querySelector('input');
      if (input && input.value !== names[index]) input.value = names[index];
    }
  }
  if (!options.quiet) {
    saveAppState({skipPrepare:true});
    if (options.render !== false) renderDiagram();
  }
  return changed;
}
const getCurrentPage = () => appState.pages[appState.activePageIndex] || appState.pages[0];
const buildBoxIndex = pg => { const map=new Map(); if(!pg || !Array.isArray(pg.phases)) return map; pg.phases.forEach((ph,pi)=>(ph.levels||[]).forEach((lv,li)=>(lv.boxes||[]).forEach(b=>map.set(b.id,{box:b,phase:ph,phaseIdx:pi,level:lv,levelIdx:li})))); return map; };
// ===== CRONOLOGIA MODIFICHE =====
// Ogni modifica salvata crea una voce con titolo. Si può tornare indietro,
// avanti o saltare a una voce. Le scorciatoie sono Ctrl+Z e Ctrl+Y (o
// Ctrl+Shift+Z). Le istantanee restano nel browser (IndexedDB) e si
// ritrovano anche dopo un ricaricamento completo della pagina.
const EDIT_HISTORY_LIMIT = 40;
const EDIT_HISTORY_DB = 'cascade_diagram_edit_history';
const EDIT_HISTORY_STORE = 'entries';
const EDIT_HISTORY_META_STORE = 'meta';
const EDIT_HISTORY_META_KEY = 'meta';
const editHistory = { entries: [], index: -1, applying: false };
let editHistorySeq = 0;
let editHistoryStorageReady = false;
let editHistoryDbPromise = null;
function makeEditHistoryEntry(title, state, at){
  editHistorySeq++;
  return {
    id: 'hist_' + Date.now().toString(36) + '_' + editHistorySeq + '_' + Math.random().toString(36).slice(2, 7),
    seq: editHistorySeq,
    title: title || 'Modifica diagramma',
    state,
    at: at || Date.now()
  };
}
function openEditHistoryDb(){
  if(typeof indexedDB === 'undefined') return Promise.resolve(null);
  if(editHistoryDbPromise) return editHistoryDbPromise;
  editHistoryDbPromise = new Promise(resolve => {
    let req;
    try { req = indexedDB.open(EDIT_HISTORY_DB, 1); }
    catch(e) { resolve(null); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if(!db.objectStoreNames.contains(EDIT_HISTORY_STORE)) db.createObjectStore(EDIT_HISTORY_STORE, { keyPath: 'id' });
      if(!db.objectStoreNames.contains(EDIT_HISTORY_META_STORE)) db.createObjectStore(EDIT_HISTORY_META_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return editHistoryDbPromise;
}
function normalizeStoredEditHistoryEntry(row){
  if(!row || !row.id || typeof row.state !== 'string' || !row.state) return null;
  try {
    const parsed = JSON.parse(row.state);
    if(!parsed || !Array.isArray(parsed.pages) || !parsed.pages.length) return null;
  } catch(e) { return null; }
  const seq = Number(row.seq) || 0;
  const at = Number(row.at) || 0;
  return {
    id: String(row.id),
    seq,
    title: String(row.title || 'Modifica diagramma'),
    state: row.state,
    at: at || Date.now()
  };
}
function loadEditHistoryRows(){
  return openEditHistoryDb().then(db => {
    if(!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction([EDIT_HISTORY_STORE, EDIT_HISTORY_META_STORE], 'readonly');
        const entriesReq = tx.objectStore(EDIT_HISTORY_STORE).getAll();
        const metaReq = tx.objectStore(EDIT_HISTORY_META_STORE).get(EDIT_HISTORY_META_KEY);
        tx.oncomplete = () => {
          const rows = Array.isArray(entriesReq.result) ? entriesReq.result : [];
          const entries = rows.map(normalizeStoredEditHistoryEntry).filter(Boolean)
            .sort((a, b) => (a.seq - b.seq) || (a.at - b.at));
          resolve({ entries, meta: metaReq.result || null });
        };
        tx.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      } catch(e) { resolve(null); }
    });
  }).catch(() => null);
}
function persistEditHistoryChanges(changes){
  if(!editHistoryStorageReady) return;
  const c = changes || {};
  const put = Array.isArray(c.put) ? c.put : [];
  const remove = Array.isArray(c.remove) ? c.remove : [];
  openEditHistoryDb().then(db => {
    if(!db) return;
    try {
      const tx = db.transaction([EDIT_HISTORY_STORE, EDIT_HISTORY_META_STORE], 'readwrite');
      const entriesStore = tx.objectStore(EDIT_HISTORY_STORE);
      remove.forEach(id => { if(id) entriesStore.delete(id); });
      put.forEach(entry => {
        if(!entry || !entry.id) return;
        entriesStore.put({ id: entry.id, seq: entry.seq, title: entry.title, state: entry.state, at: entry.at });
      });
      tx.objectStore(EDIT_HISTORY_META_STORE).put({ index: editHistory.index, seq: editHistorySeq, updatedAt: Date.now() }, EDIT_HISTORY_META_KEY);
    } catch(e) {}
  }).catch(() => {});
}
const HISTORY_TITLES = {
  renameParamEverywhere: 'Rinomina parametro',
  addNewPage: 'Nuova pagina',
  renameCurrentPage: 'Rinomina pagina',
  deleteCurrentPage: 'Elimina pagina',
  addNewPhase: 'Nuova fase',
  addLevelToPhase: 'Nuova zona',
  addObligationToPhase: 'Nuova obbligazione',
  moveObligationLevel: 'Riordina obbligazione',
  deleteObligationLevel: 'Elimina obbligazione',
  saveObligation: 'Modifica obbligazione',
  addBoxToLevel: 'Nuova modifica',
  deleteBox: 'Elimina modifica',
  moveLevelInPhase: 'Riordina zone',
  confirmSingleZoneToggle: 'Cambia zona singola',
  saveLevelDetails: 'Modifica zona',
  deleteLevel: 'Elimina zona',
  deletePhase: 'Elimina fase',
  updatePhaseName: 'Rinomina fase',
  updatePhaseColor: 'Colore fase',
  togglePhaseStatus: 'Stato fase',
  cycleLevelStatus: 'Stato zona',
  cycleBoxStatus: 'Stato modifica',
  cyclePartStatus: 'Stato parte',
  saveFailReason: 'Motivo fallimento',
  saveBoxTitle: 'Modifica dettagli modifica',
  resetPartFileNameToAuto: 'Nome file automatico',
  editPartScore: 'Punteggio parte',
  updateTableFieldDirect: 'Valori parametri parte',
  saveSpaceForm: 'Modifica parte',
  toggleConnectionState: 'Collega/scollega parte',
  cycleBoxPriority: 'Priorità modifica',
  toggleConnFailed: 'Stato fallito parte',
  setBoxPriority: 'Priorità modifica',
  setPartPriority: 'Priorità parte',
  toggleConnectionFromManager: 'Gestisci collegamenti',
  addAccessUser: 'Aggiungi utente',
  renameAccessUser: 'Rinomina utente',
  moveAccessUser: 'Riordina utenti',
  removeAccessUser: 'Elimina utente',
  applyParamLayout: 'Layout parametri',
  updateGlobalParamNameLive: 'Rinomina parametro',
  saveSettings: 'Salva impostazioni',
  resetSettingsToDefault: 'Ripristina impostazioni',
  exportFusionBridge: 'Allinea parametri Fusion',
  tryLoad: 'Carica diagramma',
  clearAll: 'Reset diagramma',
  applyReorder: 'Riordina modifiche',
  setWorkStatus: 'Stato lavoro',
  addPreviewPhase: 'Anteprima: nuova fase',
  addPreviewLevel: 'Anteprima: nuova zona',
  addPreviewBox: 'Anteprima: nuova modifica',
  renamePreviewPhase: 'Anteprima: rinomina fase',
  savePreviewLevel: 'Anteprima: modifica zona',
  deletePreviewPhase: 'Anteprima: elimina fase',
  deletePreviewLevel: 'Anteprima: elimina zona',
  deletePreviewBox: 'Anteprima: elimina modifica',
  savePreviewBox: 'Anteprima: modifica bozza',
  confirmPreviewAttach: 'Attiva anteprima'
};
const HISTORY_SKIP = new Set(['initAppState','switchPage','ensureAutomaticCombinations','saveFile','syncStickyOffsets']);
const HISTORY_COALESCE = new Set(['updateTableFieldDirect','updateGlobalParamNameLive']);
function editHistorySnapshot(){
  try{
    // Copia superficiale senza i metadati di sincronizzazione: evita il
    // replacer funzione che rallenta JSON.stringify sui documenti grandi.
    const copy=Object.assign({}, appState);
    delete copy.__sync;
    return JSON.stringify(copy);
  }catch(e){ return ''; }
}
function editHistoryCaller(){
  try{
    const stack=String((new Error()).stack||'').split('\n');
    const skip=new Set(['editHistoryCaller','editHistoryAction','recordEditHistory','pushEditHistoryEntry','saveAppState']);
    for(let i=1;i<stack.length;i++){
      const m=stack[i].match(/at\s+(?:async\s+)?([A-Za-z0-9_$]+)\s+\(/) || stack[i].match(/^([A-Za-z0-9_$]+)@/);
      if(!m) continue;
      const fn=m[1];
      if(skip.has(fn)) continue;
      return fn;
    }
  }catch(e){}
  return '';
}
let editHistoryActionOverride=null;
function editHistoryAction(){
  const fn=editHistoryActionOverride || editHistoryCaller();
  if(!fn || HISTORY_SKIP.has(fn)) return null;
  return { title: HISTORY_TITLES[fn] || 'Modifica diagramma', coalesce: HISTORY_COALESCE.has(fn) };
}
function updateHistoryUI(){
  const modal=document.getElementById('historyModal');
  if(!modal || modal.classList.contains('hidden')) return;
  const undoBtn=document.getElementById('historyUndoBtn');
  const redoBtn=document.getElementById('historyRedoBtn');
  const list=document.getElementById('historyList');
  const hasEntries=editHistory.entries.length>0;
  if(undoBtn) undoBtn.disabled=!hasEntries || editHistory.index<=0;
  if(redoBtn) redoBtn.disabled=!hasEntries || editHistory.index<0 || editHistory.index>=editHistory.entries.length-1;
  if(!list) return;
  if(!hasEntries){
    list.innerHTML='<div class="history-empty">Nessuna modifica registrata.</div>';
    return;
  }
  list.innerHTML=editHistory.entries.map((entry,idx)=>{
    const time=new Date(entry.at||Date.now()).toLocaleTimeString('it-IT',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
    const cls='history-item'+(idx===editHistory.index?' is-current':'')+(idx>editHistory.index?' is-future':'');
    const currentLabel=idx===editHistory.index?' · stato attuale':(idx>editHistory.index?' · avanti':' · indietro');
    return `<button type="button" class="${cls}" onclick="goToHistoryEntry(${idx})" title="${escapeHtml(entry.title||'Modifica')}"><span class="history-item-dot" aria-hidden="true"></span><span class="history-item-copy"><b>${escapeHtml(entry.title||'Modifica diagramma')}</b><small>${escapeHtml(time+currentLabel)}</small></span></button>`;
  }).reverse().join('');
}
function editHistoryStatesMatch(a, b){
  if(a === b) return true;
  if(!a || !b) return false;
  try {
    const pa = JSON.parse(a), pb = JSON.parse(b);
    if(!pa || !pb) return false;
    if(pa.activePageIndex !== pb.activePageIndex){
      pa.activePageIndex = 0;
      pb.activePageIndex = 0;
    }
    return JSON.stringify(pa) === JSON.stringify(pb);
  } catch(e) { return false; }
}
// Unisce la cronologia trovata nel browser con lo stato e le modifiche
// avvenute mentre veniva caricata (per esempio l'aggiornamento dal Cloud).
function reconcileLoadedEditHistory(seed, activeExtras, storedEntries, storedMeta){
  const stored = Array.isArray(storedEntries) ? storedEntries : [];
  const extras = Array.isArray(activeExtras) ? activeExtras : [];
  if(!stored.length){
    const entries = [];
    if(seed) entries.push(seed);
    extras.forEach(ex => entries.push(ex));
    if(entries.length > EDIT_HISTORY_LIMIT) entries.splice(0, entries.length - EDIT_HISTORY_LIMIT);
    return { entries, index: entries.length - 1, added: entries.slice(), removed: [] };
  }
  const maxStoredSeq = stored.reduce((max, e) => Math.max(max, Number(e.seq) || 0), 0);
  editHistorySeq = Math.max(editHistorySeq, maxStoredSeq, Number(storedMeta && storedMeta.seq) || 0);
  const nextEntry = entry => {
    editHistorySeq++;
    return Object.assign({}, entry, { seq: editHistorySeq });
  };
  let entries = stored.slice();
  let index = Number.isInteger(storedMeta && storedMeta.index) ? storedMeta.index : entries.length - 1;
  index = Math.max(0, Math.min(entries.length - 1, index));
  const added = [], removed = [];
  let baseIndex = -1;
  if(seed){
    if(editHistoryStatesMatch(entries[index].state, seed.state)) baseIndex = index;
    else baseIndex = entries.findIndex(e => editHistoryStatesMatch(e.state, seed.state));
  }
  if(baseIndex >= 0){
    if(extras.length){
      const future = entries.slice(baseIndex + 1);
      if(future.length){
        removed.push(...future.map(e => e.id));
        entries = entries.slice(0, baseIndex + 1);
      }
      extras.forEach(ex => { const fresh = nextEntry(ex); entries.push(fresh); added.push(fresh); });
      index = entries.length - 1;
    } else {
      // Si riparte dalla voce che corrisponde allo stato attuale: le voci
      // successive restano disponibili per "Avanti".
      index = baseIndex;
    }
  } else {
    // Lo stato attuale e' cambiato rispetto alla cronologia salvata: si
    // conserva tutto il passato e si aggiunge lo stato attuale in fondo.
    if(seed){ const fresh = nextEntry(seed); entries.push(fresh); added.push(fresh); }
    extras.forEach(ex => { const fresh = nextEntry(ex); entries.push(fresh); added.push(fresh); });
    index = entries.length - 1;
  }
  if(entries.length > EDIT_HISTORY_LIMIT){
    const cut = entries.splice(0, entries.length - EDIT_HISTORY_LIMIT);
    removed.push(...cut.map(e => e.id));
    index = Math.max(0, index - cut.length);
  }
  return { entries, index, added: added.filter(e => entries.includes(e)), removed };
}
async function loadEditHistoryFromStorage(){
  const seed = editHistory.entries[0] || null;
  const stored = await loadEditHistoryRows();
  if(!stored){
    editHistoryStorageReady = false;
    return;
  }
  const activeExtras = editHistory.entries.slice(1, Math.max(1, editHistory.index + 1));
  const result = reconcileLoadedEditHistory(seed, activeExtras, stored.entries, stored.meta);
  editHistory.entries = result.entries;
  editHistory.index = result.index;
  editHistoryStorageReady = true;
  updateHistoryUI();
  persistEditHistoryChanges({ put: result.added, remove: result.removed });
}
function initEditHistory(){
  editHistoryStorageReady = false;
  editHistorySeq = 0;
  let snapshot = '';
  try { snapshot = editHistorySnapshot(); } catch(e) { snapshot = ''; }
  const entry = snapshot ? makeEditHistoryEntry('Stato iniziale', snapshot, Date.now()) : null;
  editHistory.entries = entry ? [entry] : [];
  editHistory.index = entry ? 0 : -1;
  updateHistoryUI();
  loadEditHistoryFromStorage().catch(() => {});
}
function pushEditHistoryEntry(title, coalesce){
  if(editHistory.applying) return false;
  const snapshot=editHistorySnapshot();
  if(!snapshot) return false;
  const current=editHistory.entries[editHistory.index];
  if(current && current.state===snapshot) return false;
  if(!editHistory.entries.length){
    const initial=makeEditHistoryEntry('Stato iniziale', snapshot, Date.now());
    editHistory.entries=[initial];
    editHistory.index=0;
    updateHistoryUI();
    persistEditHistoryChanges({ put:[initial] });
    return false;
  }
  const now=Date.now();
  if(coalesce && editHistory.index===editHistory.entries.length-1 && current && current.title===title && (now-current.at)<1200){
    const updated=Object.assign({}, current, { state:snapshot, at:now });
    editHistory.entries[editHistory.index]=updated;
    updateHistoryUI();
    persistEditHistoryChanges({ put:[updated] });
    return true;
  }
  const removed=[];
  if(editHistory.index<editHistory.entries.length-1){
    removed.push(...editHistory.entries.slice(editHistory.index+1).map(e=>e.id).filter(Boolean));
    editHistory.entries=editHistory.entries.slice(0, editHistory.index+1);
  }
  const entry=makeEditHistoryEntry(title||'Modifica diagramma', snapshot, now);
  editHistory.entries.push(entry);
  if(editHistory.entries.length>EDIT_HISTORY_LIMIT){
    const cut=editHistory.entries.splice(0, editHistory.entries.length-EDIT_HISTORY_LIMIT);
    removed.push(...cut.map(e=>e.id).filter(Boolean));
  }
  editHistory.index=editHistory.entries.length-1;
  updateHistoryUI();
  persistEditHistoryChanges({ put:[entry], remove:removed });
  return true;
}
function recordEditHistory(){
  if(editHistory.applying) return;
  const action=editHistoryAction();
  if(!action) return;
  pushEditHistoryEntry(action.title, action.coalesce);
}
function applyEditHistoryIndex(idx, message){
  if(idx<0 || idx>=editHistory.entries.length) return false;
  if(idx===editHistory.index) return false;
  const target=editHistory.entries[idx];
  let restored=null;
  try{ restored=JSON.parse(target.state); }catch(e){ return false; }
  if(!restored || !Array.isArray(restored.pages) || !restored.pages.length) return false;
  if(appState && appState.__sync) restored.__sync=appState.__sync;
  if(!Number.isInteger(restored.activePageIndex) || restored.activePageIndex<0 || restored.activePageIndex>=restored.pages.length) restored.activePageIndex=0;
  editHistory.index=idx;
  editHistory.applying=true;
  try{
    appState=restored;
    ensureAccessUsers();
    persistParamNamesToStorage(appState.tableParamNames);
    alignParamNamesAcrossParts(appState);
    appState.priorityScoreDivisor=getPriorityScoreDivisor();
    saveAppState();
    renderTabs();
    renderDiagram();
  } finally {
    editHistory.applying=false;
  }
  updateHistoryUI();
  persistEditHistoryChanges({});
  if(message) showToast(message,'info');
  return true;
}
function undoEditHistory(){
  if(editHistory.index<=0){ showToast('Nessuna modifica da annullare','info'); return; }
  const undone=editHistory.entries[editHistory.index];
  applyEditHistoryIndex(editHistory.index-1, 'Annullato: '+(undone && undone.title ? undone.title : 'modifica'));
}
function redoEditHistory(){
  if(editHistory.index<0 || editHistory.index>=editHistory.entries.length-1){ showToast('Nessuna modifica da ripetere','info'); return; }
  const target=editHistory.entries[editHistory.index+1];
  applyEditHistoryIndex(editHistory.index+1, 'Ripetuto: '+(target && target.title ? target.title : 'modifica'));
}
function goToHistoryEntry(idx){
  const target=editHistory.entries[idx];
  if(!target) return;
  if(idx===editHistory.index) return;
  applyEditHistoryIndex(idx, 'Stato ripristinato: '+(target.title||'modifica'));
}
function openHistoryModal(){
  const modal=document.getElementById('historyModal');
  if(modal){
    modal.classList.remove('hidden');
    modal.classList.add('open');
  }
  updateHistoryUI();
}
function closeHistoryModal(){
  const modal=document.getElementById('historyModal');
  if(modal){
    modal.classList.remove('open');
    modal.classList.add('hidden');
  }
}

let suppressAutoSave=false;
let preparedPageRef=null;
// Una sola preparazione per pagina: cascata stati, parti automatiche, nomi e
// priorità vengono calcolati una volta sola e riusati dal render successivo.
function preparePageForPersist(pg){
  if(!pg || !Array.isArray(pg.phases)) return;
  normalizeObligationStructure(pg);
  migrateLegacyPriorities(pg);
  enforceStatusConstraints(pg);
  ensureAutomaticCombinations();
  enforceStatusConstraints(pg);
  recalculatePriorities(pg, {skipMigrate:true, skipEnforce:true});
  preparedPageRef=pg;
}
const saveAppState = (opts) => {
  if(suppressAutoSave) return;
  try { persistParamNamesToStorage(appState && appState.tableParamNames); } catch (e) {}
  ensureAccessUsers();
  const options=opts||{};
  const currentPage = (appState && Array.isArray(appState.pages) && appState.pages[appState.activePageIndex]) || null;
  if (currentPage && !options.skipPrepare) {
    preparePageForPersist(currentPage);
  }
  appState.priorityScoreDivisor=getPriorityScoreDivisor();
  lastLocalChangeAt = Date.now();
  syncShadowDirty=true;
  // I testi possono essere cambiati anche senza un nuovo render (es. valori
  // tabella): l'indice di ricerca si ricostruisce al prossimo tasto.
  if(renderCache && renderCache.searchIndex) renderCache.searchIndex=null;
  scheduleLocalPersist();
  recordEditHistory();
  scheduleCloudSave();
};
let localPersistDirty=false, localPersistTimer=null;
// Scrive lo stato nel browser. Se la memoria locale e' piena libera prima il
// cestino (le pagine eliminate sono solo una copia di comodo) e riprova, cosi'
// il diagramma non resta senza salvataggio locale.
function writeLocalState(updatedAt){
  const stamp=updatedAt || new Date(lastLocalChangeAt).toISOString();
  const payload=JSON.stringify(appState);
  const attempt=()=>{
    localStorage.setItem('cascade_diagram_app', payload);
    localStorage.setItem('cascade_local_updated_at', stamp);
  };
  try{ attempt(); return 'ok'; }
  catch(e){
    try{
      let list=loadTrash();
      while(list.length){
        list.pop();
        saveTrash(list);
        try{ attempt(); return 'freed'; }catch(err){}
      }
    }catch(err){}
    throw e;
  }
}
function flushLocalPersist(force){
  if(localPersistTimer){ clearTimeout(localPersistTimer); localPersistTimer=null; }
  if(!localPersistDirty && !force) return;
  localPersistDirty=false;
  try{
    if(syncShadowDirty || force){
      const changed=captureLocalChanges();
      if(changed>0) localDocWasBlank=false;
    }
    const saved=writeLocalState();
    if(saved==='freed'){
      try{ showToast('Memoria locale piena: liberato il cestino per salvare il diagramma.','info',3500); }catch(err){}
    }
  }catch(e){
    // Resta da salvare: si riprova al prossimo giro o alla chiusura.
    localPersistDirty=true;
    console.warn('Salvataggio locale non riuscito:', e);
    try{
      if(!window.__localSaveWarned){
        window.__localSaveWarned=true;
        showToast('Memoria locale piena: salvataggio locale non riuscito. Il cloud resta attivo.','error',4000);
      }
    }catch(err){}
  }
}
function scheduleLocalPersist(){
  localPersistDirty=true;
  if(localPersistTimer) clearTimeout(localPersistTimer);
  localPersistTimer=setTimeout(()=>{ localPersistTimer=null; flushLocalPersist(); },300);
}
let toastTimer=null, toastHideTimer=null;
const showToast = (msg,type='info',duration=2500) => {
  const t=document.getElementById('toast');
  if(!t) return;
  if(toastTimer) clearTimeout(toastTimer);
  if(toastHideTimer) clearTimeout(toastHideTimer);
  t.style.animation='';
  t.textContent=msg;
  t.className=type;
  t.classList.remove('hidden');
  const ms=Math.max(1200,Number(duration)||2500);
  toastTimer=setTimeout(()=>{
    t.style.animation='slideOut .3s ease';
    toastHideTimer=setTimeout(()=>t.classList.add('hidden'),300);
  },ms);
};

// ===== LOCALSTORAGE INIT =====
function initAppState(){
  const saved = localStorage.getItem('cascade_diagram_app');
  if(saved){
    try{ appState=JSON.parse(saved); if(!Array.isArray(appState.pages)||!appState.pages.length) throw new Error('stato locale non valido'); if(appState.activePageIndex>=appState.pages.length) appState.activePageIndex=0; ensureAccessUsers(); restoreParamNamesFromStorage(); alignParamNamesAcrossParts(appState); localDocWasBlank=false; prepareLocalStateAfterLoad(); renderTabs(); renderDiagram(); initEditHistory(); return; }
    catch(e){ console.error(e); }
  }
  localDocWasBlank = true;
  appState = { activePageIndex:0, pages:[ createDefaultPage('Diagramma Principale') ], accessUsers: defaultAccessUsers() };
  restoreParamNamesFromStorage();
  alignParamNamesAcrossParts(appState);
  prepareLocalStateAfterLoad();
  // Se c'è Supabase, non scrivere subito il default su localStorage: connectCloud adottera'
  // lo stato remoto (se esiste) o scrivera' il locale sul cloud. Scriviamo default solo
  // se non c'è cloud, per non perdere nulla in assenza di connessione.
  if (!supabaseClient && (!hasSupabaseCredentials() || isCloudOffForTest())) {
    saveAppState();
  }
  renderTabs(); renderDiagram();
  initEditHistory();
}
function createDefaultPage(name){
  const p0=uid('box'), p1a=uid('box'), p1b=uid('box'), c1=uid('conn'), c2=uid('conn');
  return {
    id:uid('page'), name:name,
    connections:[
      {id:c1,srcBoxId:p0,srcSpaceIndex:0,targetBoxId:p1a,file:'variante_alpha.py',priority:null,status:'todo',score:0,notes:'Strada principale',disconnected:false,tableValues:createDefaultTableValues(),_multiIndex:0},
      {id:c2,srcBoxId:p0,srcSpaceIndex:0,targetBoxId:p1b,file:'variante_beta.py',priority:null,status:'todo',score:0,notes:'Strada secondaria',disconnected:false,tableValues:createDefaultTableValues(),_multiIndex:1}
    ],
    phases:[
      {id:uid('phase'),name:'Fase 0 (Partenza)',color:'#ff0000',status:'done',levels:[{id:uid('level'),name:'Zona 1',status:'done',boxes:[{id:p0,title:'Radice Iniziale A0',priority:null,status:'todo'}]}]},
      {id:uid('phase'),name:'Fase 1',color:'#00ff00',status:'todo',levels:[{id:uid('level'),name:'Zona 1',status:'todo',boxes:[{id:p1a,title:'Modifica Alpha',priority:null,status:'todo'},{id:p1b,title:'Modifica Beta',priority:null,status:'todo'}]}]}
    ]
  };
}

// ===== TABS =====
function renderTabs(){
  const bar=document.getElementById('tabsBar'); bar.innerHTML='';
  const tabBar=document.querySelector('.tab-bar');
  if(tabBar) tabBar.classList.toggle('single-page', appState.pages.length<=1);
  const mobilePageName=document.getElementById('mobileMenuPageName');
  if(mobilePageName) mobilePageName.textContent=getCurrentPage()?getCurrentPage().name:'Pagina';
  const lockSvg='<svg class="ic tab-lock" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-lock"></use></svg>';
  appState.pages.forEach((pg,i)=>{
    const act=i===appState.activePageIndex;
    const btn=document.createElement('button');
    btn.className='tab'+(act?' active':'');
    const lock=pg&&pg.protected===true?lockSvg:'';
    btn.innerHTML=`<svg class="ic tab-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-page"></use></svg><span>${escapeHtml(pg.name)}</span>${lock}`;
    if(pg&&pg.protected===true) btn.title='Pagina protetta';
    btn.onclick=()=>switchPage(i);
    bar.appendChild(btn);
  });
  const locked=!!(getCurrentPage()&&getCurrentPage().protected===true);
  ['deletePageBtn','mobileDeletePageBtn'].forEach(id=>{
    const btn=document.getElementById(id);
    if(!btn) return;
    btn.disabled=locked;
    const label=locked?'Pagina protetta: non può essere eliminata':'Elimina pagina';
    btn.title=label;
    btn.setAttribute('aria-label',label);
  });
  const admin=isCurrentUserAdmin();
  const protectBtn=document.getElementById('toggleProtectPageBtn');
  if(protectBtn){
    protectBtn.classList.toggle('hidden',!admin);
    const label=locked?'Togli protezione pagina':'Proteggi pagina (non eliminabile)';
    protectBtn.title=label;
    protectBtn.setAttribute('aria-label',label);
    const pl=document.getElementById('toggleProtectLabel');
    if(pl) pl.textContent=locked?'Sblocca':'Proteggi';
  }
  const mobileProtect=document.getElementById('mobileProtectPageBtn');
  if(mobileProtect){
    mobileProtect.classList.toggle('hidden',!admin);
    const ml=document.getElementById('mobileProtectLabel');
    if(ml) ml.textContent=locked?'Togli protezione pagina':'Proteggi pagina';
  }
  ['versionHistoryMenuBtn','mobileVersionHistoryBtn'].forEach(id=>{ const el=document.getElementById(id); if(el) el.classList.toggle('hidden',!admin); });
  const trashCount=loadTrash().length;
  const tc=document.getElementById('trashCount'); if(tc) tc.textContent=trashCount?' ('+trashCount+')':'';
  const tmc=document.getElementById('mobileTrashCount'); if(tmc) tmc.textContent=trashCount?' ('+trashCount+')':'';
}
function switchPage(i){ if(i>=0&&i<appState.pages.length){ appState.activePageIndex=i; saveAppState(); renderTabs(); renderDiagram(); } }
function addNewPage(){ const n=appState.pages.length; const dn='Diagramma '+(n+1); const pn=prompt('Nome nuova pagina:',dn); const fn=(pn&&pn.trim())?pn.trim():dn; appState.pages.push(createDefaultPage(fn)); appState.activePageIndex=n; saveAppState(); renderTabs(); renderDiagram(); }
function renameCurrentPage(){ const pg=getCurrentPage(); const nn=prompt('Nuovo nome:',pg.name); if(nn&&nn.trim()){ pg.name=nn.trim(); saveAppState({skipPrepare:true}); renderTabs(); } }
function loadTrash(){
  try{
    const raw=localStorage.getItem(TRASH_KEY);
    const list=raw?JSON.parse(raw):[];
    if(!Array.isArray(list)) return [];
    const now=Date.now();
    const fresh=list.filter(e=>e&&e.page&&Array.isArray(e.page.phases)&&Array.isArray(e.page.connections)&&(now-(Date.parse(e.deletedAt)||0))<TRASH_TTL_MS);
    if(fresh.length!==list.length){ try{ localStorage.setItem(TRASH_KEY,JSON.stringify(fresh)); }catch(e){} }
    return fresh;
  }catch(e){ return []; }
}
function saveTrash(list){ try{ localStorage.setItem(TRASH_KEY, JSON.stringify(list)); }catch(e){} }
function addPageToTrash(page){
  if(!page) return false;
  const list=loadTrash();
  const user=getCurrentAccessUser();
  list.unshift({ key:uid('trash'), pageId:page.id, name:page.name||'Pagina', deletedAt:new Date().toISOString(), deletedBy:user?user.name:'', page:safeClone(page) });
  saveTrash(list.slice(0,TRASH_MAX_ITEMS));
  return true;
}
function closeTrashModal(){ const m=document.getElementById('trashModal'); if(!m) return; m.classList.remove('open'); setTimeout(()=>{ m.classList.add('hidden'); }, 200); }
function openTrashModal(){ renderTrashModal(); const m=document.getElementById('trashModal'); if(!m) return; m.classList.remove('hidden'); m.classList.add('open'); }
function renderTrashModal(){
  const body=document.getElementById('trashBody'); if(!body) return;
  const list=loadTrash();
  if(!list.length){ body.innerHTML='<p class="form-section-text">Il cestino è vuoto. Le pagine eliminate restano qui per 30 giorni.</p>'; return; }
  body.innerHTML='<p class="form-section-text">Le pagine eliminate restano nel cestino per 30 giorni. Il ripristino rimette la pagina nel diagramma, anche nel Cloud.</p><div class="trash-list">'+list.map(entry=>{
    const when=new Date(entry.deletedAt);
    const whenText=isNaN(when.getTime())?'':when.toLocaleString('it-IT');
    return `<div class="trash-item"><div class="trash-item-copy"><b>${escapeHtml(entry.name||'Pagina')}</b><small>Eliminata il ${escapeHtml(whenText)}${entry.deletedBy?' da '+escapeHtml(entry.deletedBy):''}</small></div><div class="trash-item-actions"><button type="button" class="btn btn-secondary btn-sm" onclick="restoreTrashPage('${entry.key}')">Ripristina</button><button type="button" class="btn btn-ghost btn-sm trash-remove" onclick="removeTrashPage('${entry.key}')" title="Elimina dal cestino" aria-label="Elimina dal cestino">✕</button></div></div>`;
  }).join('')+'</div>';
}
function restoreTrashPage(key){
  const list=loadTrash();
  const idx=list.findIndex(e=>e.key===key);
  if(idx<0){ renderTrashModal(); return; }
  const entry=list[idx];
  if(appState.pages.some(p=>p&&p.id===entry.pageId)){ alert('Questa pagina esiste già nel diagramma.'); return; }
  const restored=safeClone(entry.page);
  appState.pages.push(restored);
  appState.activePageIndex=appState.pages.length-1;
  list.splice(idx,1);
  saveTrash(list);
  saveAppState();
  renderTabs(); renderDiagram();
  renderTrashModal();
  showToast('Pagina "'+(restored.name||'Pagina')+'" ripristinata','success');
}
function removeTrashPage(key){
  saveTrash(loadTrash().filter(e=>e.key!==key));
  renderTrashModal();
}
function togglePageProtection(){
  if(!isCurrentUserAdmin()){ showToast("Solo l'amministratore può cambiare la protezione di una pagina",'error'); return; }
  const pg=getCurrentPage(); if(!pg) return;
  if(pg.protected===true){
    if(!confirm('Togliere la protezione dalla pagina "'+pg.name+'"? La pagina potrà essere eliminata.')) return;
    pg.protected=false;
  } else {
    pg.protected=true;
  }
  saveAppState({skipPrepare:true});
  renderTabs();
  showToast(pg.protected===true?'Pagina protetta: non potrà essere eliminata.':'Protezione rimossa dalla pagina.','success');
}
function deleteCurrentPage(){ const pg=getCurrentPage(); if(!pg) return; if(pg.protected===true){ alert('La pagina "'+pg.name+'" è protetta e non può essere eliminata.'); return } if(appState.pages.length<=1){ alert('Almeno una pagina necessaria'); return } if(confirm('Spostare "'+pg.name+'" nel cestino?')){ addPageToTrash(pg); appState.pages.splice(appState.activePageIndex,1); if(appState.activePageIndex>=appState.pages.length) appState.activePageIndex=appState.pages.length-1; saveAppState(); renderTabs(); renderDiagram(); showToast('Pagina spostata nel cestino: puoi recuperarla per 30 giorni','info',5000); } }

// ===== AUTO CONNECTIONS =====
// Zona immediatamente precedente a una posizione: nella stessa fase oppure,
// se e' la prima della fase, l'ultima zona della fase precedente.
function previousLevelFor(pg, phaseIdx, levelIdx){
  const levels=pg?.phases?.[phaseIdx]?.levels;
  if(levelIdx>0 && levels) return levels[levelIdx-1] || null;
  const prevLevels=pg?.phases?.[phaseIdx-1]?.levels;
  return prevLevels && prevLevels.length ? prevLevels[prevLevels.length-1] : null;
}
// Una modifica (box) che non ha nessuna strada che arriva dentro da sinistra
// (da una modifica della zona/livello precedente) non deve esistere.
// Fase 0 (radice) è esente. Rimuove ricorsivamente le box orfane a valle.
function pruneOrphanBoxes(pg){
  const phase0 = pg.phases[0];
  const rootBoxIds = new Set();
  if(phase0 && Array.isArray(phase0.levels)){
    phase0.levels.forEach(lv => (lv.boxes||[]).forEach(b => rootBoxIds.add(b.id)));
  }
  let changed = false;
  let guard = 0;
  while(guard++ < 200){
    const remove = new Set();
    for(let pi = 1; pi < pg.phases.length; pi++){
      const ph = pg.phases[pi];
      if(!Array.isArray(ph.levels)) continue;
      ph.levels.forEach((lv,li)=>{
        if(!Array.isArray(lv.boxes)) return;
        if(isObligationLevel(lv)) return;
        const prev = previousLevelFor(pg, pi, li);
        // Una modifica esiste se la zona precedente ha ancora modifiche:
        // anche se le parti a monte sono Fantasma (non visibili) la modifica
        // resta e riceverà le parti quando si attiveranno.
        const prevHasBox = !!(prev && (prev.boxes||[]).some(b=>!remove.has(b.id)));
        if(!prevHasBox){
          lv.boxes.forEach(b=>{ if(!rootBoxIds.has(b.id)) remove.add(b.id); });
        }
      });
    }
    if(!remove.size) break;
    changed = true;
    pg.connections = pg.connections.filter(c => !remove.has(c.srcBoxId) && !remove.has(c.targetBoxId));
    pg.phases.forEach(ph=>{
      (ph.levels||[]).forEach(lv=>{
        if(Array.isArray(lv.boxes)) lv.boxes = lv.boxes.filter(b=>!remove.has(b.id));
      });
    });
  }
  return changed;
}

// Una strada non puo' saltare zone o fasi: solo zona N -> N+1, e solo
// l'ultima zona di una fase -> la prima zona della fase successiva.
function isValidLevelStep(pg, index, c){
  const srcInfo=index.get(c.srcBoxId);
  const tgtInfo=index.get(c.targetBoxId);
  if(!srcInfo || !tgtInfo) return false;
  const srcPhaseIdx=srcInfo.phaseIdx, srcLevelIdx=srcInfo.levelIdx;
  const tgtPhaseIdx=tgtInfo.phaseIdx, tgtLevelIdx=tgtInfo.levelIdx;
  if(tgtPhaseIdx === 0 && !isObligationLevel(tgtInfo.level)) return false;
  if(srcPhaseIdx === tgtPhaseIdx){
    if(tgtLevelIdx !== srcLevelIdx + 1) return false;
  } else {
    if(tgtPhaseIdx !== srcPhaseIdx + 1 || srcLevelIdx !== pg.phases[srcPhaseIdx].levels.length - 1 || tgtLevelIdx !== 0) return false;
  }
  return true;
}

// Filtra le connessioni in place mantenendo solo quelle accettate dal
// predicato. Restituisce true se qualcosa e' stato rimosso.
function keepConnections(pg, predicate){
  if(!pg || !Array.isArray(pg.connections)) return false;
  const list=pg.connections;
  let kept=0;
  for(let i=0;i<list.length;i++){
    const connection=list[i];
    if(predicate(connection)) list[kept++]=connection;
  }
  if(kept===list.length) return false;
  list.length=kept;
  return true;
}
function countIncomingByTarget(pg){
  const counts=new Map();
  (pg.connections||[]).forEach(c=>{
    counts.set(c.targetBoxId,(counts.get(c.targetBoxId)||0)+1);
  });
  return counts;
}
function totalOutlets(flow, boxes){
  return (boxes||[]).reduce((total,box)=>total+((flow.outlets.get(box.id)||[]).length),0);
}
function isPreservedOutlet(flow, boxId, outlet){
  const kept=flow && flow.preservedOutlets ? flow.preservedOutlets.get(boxId) : null;
  return !!(kept && kept.includes(outlet));
}

// REGOLA: il numero di parti di una modifica deve essere sempre uguale al
// numero di parti non fallite del livello precedente.
// Le due cifre cambiano insieme: qui si aggiungono le strade mancanti (una
// per ogni uscita valida del livello precedente) e se ne rimuovono quelle che
// non hanno piu' un'uscita valida alla sinistra (parte sorgente fallita o
// disconnessa). Restituisce true se ha cambiato qualcosa.
function syncPartsWithPreviousLevel(pg){
  let changed=false;
  reindexAllBoxParts(pg);
  let flow=buildFlowIndex(pg);
  // 1) via le strade senza un'uscita valida a sinistra o verso modifica inesistenti
  const removed=keepConnections(pg,c=>{
    if(!flow.index.has(c.srcBoxId) || !flow.index.has(c.targetBoxId)) return false;
    const outlets=flow.outlets.get(c.srcBoxId)||[];
    const outlet=c.srcSpaceIndex||0;
    return outlets.includes(outlet) || isPreservedOutlet(flow,c.srcBoxId,outlet);
  });
  if(removed) changed=true;

  // 2) una strada per ogni uscita valida di ogni modifica del livello precedente.
  // Se il numero di parti in ingresso e' gia' quello atteso non serve
  // ricostruire indici e flusso per ogni zona: si controlla solo il conteggio.
  let incomingCounts=countIncomingByTarget(pg);
  pg.phases.forEach((ph,pi)=>{
    ph.levels.forEach((lv,li)=>{
      const prev=previousLevelFor(pg, pi, li);
      if(!prev || !prev.boxes.length || !lv.boxes.length) return;
      const expected=totalOutlets(flow, prev.boxes);
      const hasPreserved=prev.boxes.some(b=>(flow.preservedOutlets.get(b.id)||[]).length>0);
      // Verifica anche l'allineamento dei srcSpaceIndex: se le parti esistenti
      // non corrispondono agli outlet validi (anche solo per conteggio degli
      // indici), non considerare il livello completo.
      const validOutlets=new Set();
      prev.boxes.forEach(b=>{
        const outs=flow.outlets.get(b.id)||[];
        const off=flow.cancelledOutlets?flow.cancelledOutlets.get(b.id):null;
        outs.forEach(o=>{ if(!(off&&off.has(o))) validOutlets.add(o); });
        (flow.preservedOutlets.get(b.id)||[]).forEach(o=>validOutlets.add(o));
      });
      const actualIndices=new Set();
      lv.boxes.forEach(b=>{
        (pg.connections||[]).forEach(c=>{
          if(c.targetBoxId===b.id && !c.disconnected) actualIndices.add(Number(c.srcSpaceIndex)||0);
        });
      });
      let indicesMatch = actualIndices.size===validOutlets.size;
      if(indicesMatch){ for(const v of validOutlets){ if(!actualIndices.has(v)){ indicesMatch=false; break; } } }
      const complete=!hasPreserved && indicesMatch && lv.boxes.every(b=>(incomingCounts.get(b.id)||0)===expected);
      if(complete) return;
      const before=pg.connections.length;
      connectLevelToLevel(pg, prev, lv, true);
      if(pg.connections.length!==before){
        changed=true;
        flow=buildFlowIndex(pg);
        incomingCounts=countIncomingByTarget(pg);
      }
    });
  });
  return changed;
}

function ensureAutomaticCombinations(){
  const pg=getCurrentPage(); if(!pg.connections) pg.connections=[];

  const countBoxes=()=>pg.phases.reduce((n,ph)=>n+ph.levels.reduce((m,lv)=>m+lv.boxes.length,0),0);

  // CICLO DI STABILITA': riallinea parti e livello precedente, elimina le
  // modifica senza nessuna strada in ingresso e ripeti finche' un giro non
  // produce piu' alcun cambiamento.
  let changed=false, guard=0, index=buildBoxIndex(pg);
  while(guard++<50){
    let iterChanged=false;

    const removed=keepConnections(pg,c=>
      index.has(c.srcBoxId) && index.has(c.targetBoxId) && isValidLevelStep(pg,index,c)
    );
    if(removed) iterChanged=true;

    if(syncPartsWithPreviousLevel(pg)) iterChanged=true;
    if(pruneOrphanBoxes(pg)) iterChanged=true;

    index=buildBoxIndex(pg);
    if(!iterChanged) break;
    changed=true;
  }
  return changed;
}
function findBoxTitle(id){ for(const ph of getCurrentPage().phases) for(const lv of ph.levels){ const b=lv.boxes.find(x=>x.id===id); if(b) return b.title; } return 'Sconosciuto'; }

// ===== PHASE/LEVEL/BOX CRUD =====
function addNewPhase(){ const pg=getCurrentPage(); const colors=['#ff0000','#ff7f00','#ffff00','#00ff00','#0000ff','#4b0082','#9400d3']; const newPhaseId=uid('phase'); pg.phases.push({id:newPhaseId,name:'Fase '+pg.phases.length,color:colors[pg.phases.length%colors.length],status:'todo',levels:[]}); saveAppState(); renderTabs(); renderDiagram(); panToPhase(newPhaseId); }
function panToPhase(phaseId){
  if(isMobilePager()){ scrollMobileToPhase(phaseId); return; }
  requestAnimationFrame(()=>{
    const el=document.querySelector(`.phase-block[data-phase-id="${phaseId}"]`);
    if(!el) return;
    const vp=document.getElementById('viewport').getBoundingClientRect();
    const r=el.getBoundingClientRect();
    const pad=24;
    const dx=r.width<=vp.width-pad*2
      ? Math.round(vp.left+vp.width/2-(r.left+r.width/2))
      : Math.round(vp.left+pad-r.left);
    panX += dx;
    updateTransform();
  });
}
function addLevelToPhase(pid){
  const pg=getCurrentPage();
  const p=pg.phases.find(x=>x.id===pid);
  const phaseIdx=pg.phases.indexOf(p);
  if(!p) return;
  if(phaseIdx===0 || phaseIdx<pg.phases.length-1){
    addObligationToPhase(pid,true);
    return;
  }
  const newLevel={id:uid('level'),name:'Zona '+(p.levels.length+1),status:'todo',boxes:[]};
  p.levels.push(newLevel);
  saveAppState();
  renderDiagram();
}
function addBoxToLevel(pid,lid){
  const pg=getCurrentPage();
  const p=pg.phases.find(x=>x.id===pid);
  const phaseIdx=pg.phases.indexOf(p);
  if(!p || phaseIdx===0){ alert('Fase 0 ha 1 sola modifica'); return; }
  const lv=p.levels.find(x=>x.id===lid);
  if(!lv) return;
  if(isObligationLevel(lv)){
    alert('L\'obbligazione ha una sola modifica: non puoi aggiungerne altre');
    return;
  }
  const li=p.levels.indexOf(lv);
  const prevLevel=previousLevelFor(pg,phaseIdx,li);
  const prevBoxes=prevLevel && Array.isArray(prevLevel.boxes) ? prevLevel.boxes : [];
  if(prevBoxes.length===0){
    alert('Impossibile creare la modifica: la zona precedente non ha modifiche, quindi non esisterebbero parti da collegare.');
    return;
  }
  const newBox={id:uid('box'),title:'Nodo #'+(lv.boxes.length+1),priority:null,status:'todo'};
  lv.boxes.push(newBox);
  createBidirectionalConnectionsWithinPhase(pg,p,lv,newBox);
  if(li===0) createConnectionsFromPreviousPhases(pg,newBox.id);
  connectBoxToNextPhase(pg,p,lv,newBox);
  ensureAutomaticCombinations();
  const partCount=pg.connections.filter(c=>c.targetBoxId===newBox.id && !c.disconnected).length;
  showToast('Modifica creata con '+partCount+' parti','success');
  saveAppState();
  renderDiagram();
}
// Numero di parti attivi (strade in entrata) di una modifica
// Una modifica fallita non produce parti: le sue uscite non contano
function failedBoxIds(pg){
  const s=new Set();
  pg.phases.forEach(ph=>ph.levels.forEach(lv=>lv.boxes.forEach(b=>{ if(normalizeStatus(b.status)==='failed') s.add(b.id); })));
  return s;
}
function isRootBox(pg, boxId){
  const root=pg.phases[0];
  return !!(root && root.levels.some(l=>l.boxes.some(b=>b.id===boxId)));
}
function boxSpaceCount(pg, boxId){
  const failed=failedBoxIds(pg);
  return pg.connections.filter(c=>c.targetBoxId===boxId && !c.disconnected && !failed.has(c.srcBoxId)).length;
}

// Parti della modifica nell'ordine visualizzato (indice = uscita)
function boxSpaces(pg, boxId){
  return pg.connections.filter(c=>c.targetBoxId===boxId && !c.disconnected)
    .sort((a,b)=>(a._multiIndex||0)-(b._multiIndex||0));
}
// Ogni parte è un'uscita verso la zona successiva; una modifica radice vale 1 uscita
function outletIndexes(pg, boxId){
  const info=buildBoxIndex(pg).get(boxId);
  const spaces=boxSpaces(pg, boxId);
  const failed=failedBoxIds(pg);
  if(failed.has(boxId)) return [];
  if(!spaces.length) return (!info || !isObligationBox(info.box)) && isRootBox(pg, boxId) ? [0] : [];
  const idx=[];
  spaces.forEach((c,i)=>{ if(normalizeStatus(c.status)!=='failed' && !c.disconnected && !failed.has(c.srcBoxId)) idx.push(i); });
  return idx;
}
function boxOutletCount(pg, boxId){
  return outletIndexes(pg, boxId).length;
}
// Indici rapidi delle connessioni di una pagina: evitano di scandire tutte
// le parti per ogni modifica o per ogni parte. Si costruiscono una volta e
// restano validi finché non cambiano le connessioni.
function buildConnectionLookup(pg){
  const connections=(pg && Array.isArray(pg.connections))?pg.connections:[];
  const index=buildBoxIndex(pg);
  const bySrc=new Map(), byTarget=new Map();
  connections.forEach(c=>{
    let s=bySrc.get(c.srcBoxId); if(!s){ s=[]; bySrc.set(c.srcBoxId,s); } s.push(c);
    let t=byTarget.get(c.targetBoxId); if(!t){ t=[]; byTarget.set(c.targetBoxId,t); } t.push(c);
  });
  const sortedByTarget=new Map();
  byTarget.forEach((arr,bid)=>{
    sortedByTarget.set(bid, arr.filter(c=>!c.disconnected).sort((a,b)=>(a._multiIndex||0)-(b._multiIndex||0)));
  });
  return {index, bySrc, byTarget, sortedByTarget};
}
function sourcePartFromLookup(lookup, part, depth){
  if(!part || !lookup) return null;
  const parts=lookup.sortedByTarget.get(part.srcBoxId)||[];
  if(!parts.length) return null;
  const srcPart=parts[(Number(part.srcSpaceIndex)||0)%parts.length]||null;
  if(!srcPart) return null;
  const srcInfo=lookup.index.get(part.srcBoxId);
  if(srcInfo && isObligationBox(srcInfo.box)){
    // L'obbligazione e' trasparente: la parte che esce prosegue la stessa
    // parte che entra, come se la fermata obbligatoria non esistesse.
    if((depth||0)>=20) return null;
    return sourcePartFromLookup(lookup, srcPart, (depth||0)+1);
  }
  return srcPart;
}
function buildFlowIndex(pg){
  const lookup=buildConnectionLookup(pg);
  const {index,byTarget}=lookup;
  const rootIds=new Set();
  const root=pg && pg.phases && pg.phases[0];
  if(root && Array.isArray(root.levels)){
    root.levels.forEach(lv=>(lv.boxes||[]).forEach(b=>rootIds.add(b.id)));
  }
  const failedBoxes=new Set();
  index.forEach((info,bid)=>{ if(normalizeStatus(info.box.status)==='failed') failedBoxes.add(bid); });
  const spaceCounts=new Map();
  byTarget.forEach((arr,bid)=>{
    let count=0;
    arr.forEach(c=>{ if(!c.disconnected && !failedBoxes.has(c.srcBoxId)) count++; });
    spaceCounts.set(bid,count);
  });
  // Una parte non visibile (fantasma o nascosta) non genera parti a valle:
  // resta come se non esistesse finché la parte a monte non si attiva.
  const inactive=inactivePartIds(pg, lookup);
  const outlets=new Map();
  // Uscite non attive (parti fantasma o nascoste) che restano valide: le
  // parti gia' esistenti a valle vanno conservate, solo nascoste. Non si
  // generano nuove parti da queste uscite finche' non si attivano.
  const preservedOutlets=new Map();
  index.forEach((info,bid)=>{
    const spaces=lookup.sortedByTarget.get(bid)||[];
    if(failedBoxes.has(bid)){
      // Una modifica fallita nasconde le uscite normali, ma le parti
      // annullate continuano la catena di strade. Le altre uscite restano
      // conservate e tornano se la modifica viene riattivata.
      const idx=[], kept=[];
      if(!spaces.length){ if(rootIds.has(bid)) kept.push(0); }
      else spaces.forEach((c,i)=>{
        if(c.disconnected) return;
        if(normalizeStatus(c.status)==='cancelled') idx.push(i);
        else kept.push(i);
      });
      outlets.set(bid,idx);
      preservedOutlets.set(bid,kept);
      return;
    }
    const obligation=isObligationBox(info.box);
    if(!spaces.length){
      // Un'obbligazione senza parti in ingresso non crea un passaggio:
      // prosegue solo cio' che arriva davvero.
      outlets.set(bid, (!obligation && rootIds.has(bid))?[0]:[]);
      preservedOutlets.set(bid,[]);
      return;
    }
    const idx=[], kept=[];
    spaces.forEach((c,i)=>{
      // Una parte fallita, fantasma o nascosta non genera nuove parti a
      // valle; quelle gia' collegate restano dormienti e ricompaiono quando
      // la parte a monte torna attiva.
      if(normalizeStatus(c.status)==='cancelled'){
        idx.push(i);
        return;
      }
      if(normalizeStatus(c.status)==='failed' || failedBoxes.has(c.srcBoxId) || (!obligation && inactive.has(c.id))){
        kept.push(i);
        return;
      }
      idx.push(i);
    });
    outlets.set(bid,idx);
    preservedOutlets.set(bid,kept);
  });
  // Uscite che partono da una parte annullata: non creano parti nuove a
  // valle, ma lasciano passare quelle gia' In corso o Fatte.
  const cancelledOutlets=new Map();
  lookup.sortedByTarget.forEach((spaces,bid)=>{
    const set=new Set();
    spaces.forEach((c,i)=>{ if(normalizeStatus(c.status)==='cancelled') set.add(i); });
    if(set.size) cancelledOutlets.set(bid,set);
  });
  return {index, bySrc:lookup.bySrc, byTarget, sortedByTarget:lookup.sortedByTarget, rootIds, failedBoxes, spaceCounts, outlets, preservedOutlets, cancelledOutlets};
}
function autoRoadFileName(srcBox, tgtBox){
  const slug=s=>String(s||'nodo').toLowerCase().trim().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'')||'nodo';
  return 'auto_'+slug(srcBox.title)+'_to_'+slug(tgtBox.title)+'.py';
}
// Lettera progressiva della parte nella zona: prima l'alfabeto latino
// (a..z), poi gli apostrofi a', b', c', ... z', dopo riparte da a con a'',
// b'', c'', ecc. Senza coppie latine aa, ab, ac.
const APOS='’';
function partLetter(i){
  let n=Math.max(0, i|0);
  if(n<26) return String.fromCharCode(97+n);
  n-=26;
  if(n<26) return String.fromCharCode(97+n)+APOS;
  n-=26;
  return String.fromCharCode(97+(n%26))+APOS+APOS;
}
// Nome file della parte: parte dal nome file VISIBILE della parte precedente
// collegata (non dalla sua posizione) e aggiunge zona e ordine della parte
// corrente. Se la parte precedente si vede come "Macchina_1b", la parte che
// arriva nella zona 2 diventa "Macchina_1b.2d".
function buildPartNameContext(pg, lookup, inactiveOverride){
  const lk=lookup||buildConnectionLookup(pg);
  const partsByBox=new Map();
  lk.byTarget.forEach((arr,bid)=>{
    partsByBox.set(bid, arr.slice().sort((a,b)=>(a._multiIndex||0)-(b._multiIndex||0)));
  });
  const sourceByBox=lk.sortedByTarget;
  const boxIndex=lk.index;

  // Ordine della parte all'interno della sua zona (la zona e il livello della fase).
  // Le parti fantasma/nascoste non entrano nell'ordine: non devono spostare
  // le lettere delle parti attive. Contano solo quando si attivano.
  const inactive=inactiveOverride || inactivePartIds(pg, lk);
  const ordinal=new Map();
  pg.phases.forEach(ph=>ph.levels.forEach(lv=>{
    const parts=[];
    lv.boxes.forEach(b=>{
      (partsByBox.get(b.id)||[]).forEach(c=>{ if(!c.disconnected && !inactive.has(c.id)) parts.push(c); });
    });
    parts.forEach((c,i)=>ordinal.set(c.id,i));
  }));
  // Numero della zona usato nei nomi file. Una zona a modifica singola non
  // consuma un numero: la zona successiva riprende la numerazione normale
  // (es. 3g -> 3ga nella zona singola, poi ...3ga.4c nella zona dopo).
  const levelNumber=new Map();
  pg.phases.forEach(ph=>{
    let n=0;
    (ph.levels||[]).forEach(lv=>{
      if(!isSingleModificationLevel(lv) && !isObligationLevel(lv)) n++;
      levelNumber.set(lv.id,n);
    });
  });
  // Lettera della modifica dentro una zona singola: la prima non aggiunge
  // nulla, la seconda aggiunge "a", la terza "b" e così via.
  const boxSuffix=new Map();
  pg.phases.forEach(ph=>(ph.levels||[]).forEach(lv=>{
    if(!isSingleModificationLevel(lv)) return;
    const active=(lv.boxes||[]).filter(b=>normalizeStatus(b.status)!=='failed');
    active.forEach((b,i)=>boxSuffix.set(b.id, i===0?'':partLetter(i-1)));
  }));
  return {partsByBox, sourceByBox, boxIndex, ordinal, levelNumber, boxSuffix, inactive};
}
function sourcePartFromPartsByBox(partsByBox, conn, boxIndex, depth){
  if(!conn || !partsByBox) return null;
  const parts=partsByBox.get(conn.srcBoxId)||[];
  if(!parts.length) return null;
  const srcPart=parts[(Number(conn.srcSpaceIndex)||0)%parts.length]||null;
  if(!srcPart) return null;
  const srcInfo=boxIndex ? boxIndex.get(conn.srcBoxId) : null;
  if(srcInfo && isObligationBox(srcInfo.box)){
    if((depth||0)>=20) return null;
    return sourcePartFromPartsByBox(partsByBox, srcPart, boxIndex, (depth||0)+1);
  }
  return srcPart;
}
// Modifica da cui parte davvero una strada: se la sorgente e' un'obbligazione
// si risale alla modifica prima dell'obbligazione, come se non esistesse.
function effectiveSourceBoxInfo(boxIndex, sortedByTarget, conn, depth){
  if(!conn || !boxIndex) return null;
  const info=boxIndex.get(conn.srcBoxId)||null;
  if(!info || !isObligationBox(info.box)) return info;
  if((depth||0)>=20) return info;
  const parts=(sortedByTarget && sortedByTarget.get(conn.srcBoxId))||[];
  if(!parts.length) return info;
  const inPart=parts[(Number(conn.srcSpaceIndex)||0)%parts.length]||null;
  if(!inPart) return info;
  return effectiveSourceBoxInfo(boxIndex, sortedByTarget, inPart, (depth||0)+1);
}
// ===== ZONA A MODIFICA SINGOLA =====
// In una zona segnata "modifica singola" la prima modifica prosegue le parti
// della zona precedente senza cambiarne nome, stato e priorità; le modifiche
// successive aggiungono solo una lettera al nome (3g -> 3ga) invece di aprire
// un nuovo livello (3g -> 3g.4a).
function isSingleModificationLevel(lv){ return !!(lv && lv.singleModification===true); }
// ===== OBBLIGAZIONE =====
// Una modifica di obbligazione occupa una colonna tutta sua, tra le zone o
// tra le fasi: tutte le strade entrano nell'obbligazione e ripartono da essa.
// Ha solo titolo e descrizione; la sua unica parte e' un passaggio fittizio.
function isObligationLevel(lv){ return !!(lv && lv.obligation===true); }
function isObligationBox(bx){ return !!(bx && bx.obligation===true); }
function obligationBoxOfLevel(lv){
  if(!isObligationLevel(lv)) return null;
  const boxes=(lv && lv.boxes) || [];
  return boxes.find(isObligationBox) || boxes[0] || null;
}
function obligationBoxIdSet(pg){
  const set=new Set();
  ((pg&&pg.phases)||[]).forEach(ph=>(ph.levels||[]).forEach(lv=>{
    if(isObligationLevel(lv)) (lv.boxes||[]).forEach(b=>set.add(b.id));
  }));
  return set;
}
// Una colonna di obbligazione contiene una sola modifica: solo titolo e
// descrizione, senza stato, priorita' o altre proprieta'.
function normalizeObligationStructure(pg){
  let changed=false;
  if(!pg || !Array.isArray(pg.phases)) return false;
  pg.phases.forEach(ph=>{
    (ph.levels||[]).forEach(lv=>{
      if(!isObligationLevel(lv)){
        (lv.boxes||[]).forEach(b=>{ if(isObligationBox(b)){ delete b.obligation; changed=true; } });
        return;
      }
      if(lv.singleModification){ lv.singleModification=false; changed=true; }
      if(!lv.name){ lv.name='Obbligazione'; changed=true; }
      if(!Array.isArray(lv.boxes)){ lv.boxes=[]; changed=true; }
      const keep=obligationBoxOfLevel(lv);
      if(!keep){
        lv.boxes=[{id:uid('box'),title:'Obbligazione',description:'',obligation:true}];
        changed=true;
        return;
      }
      if(!isObligationBox(keep)){ keep.obligation=true; changed=true; }
      if(lv.boxes.length!==1){ lv.boxes=[keep]; changed=true; }
      if('priority' in keep){ delete keep.priority; changed=true; }
      if('status' in keep){ delete keep.status; changed=true; }
      if('failReason' in keep){ delete keep.failReason; changed=true; }
      if('failed' in keep){ delete keep.failed; changed=true; }
    });
  });
  return changed;
}
function flattenedMovableLevels(pg){
  const out=[];
  if(!pg || !Array.isArray(pg.phases)) return out;
  pg.phases.forEach((ph,pi)=>{
    (ph.levels||[]).forEach((lv,li)=>{
      // La zona radice della Fase 0 resta sempre in testa; le obbligazioni
      // possono stare ovunque, anche in Fase 0 dopo la radice.
      if(pi===0 && li===0 && !isObligationLevel(lv)) return;
      out.push({pi,li,level:lv});
    });
  });
  return out;
}
function obligationMoveTarget(pg, lid, dir){
  const flat=flattenedMovableLevels(pg);
  const pos=flat.findIndex(x=>x.level && x.level.id===lid);
  if(pos<0) return null;
  const target=flat[pos+dir]||null;
  if(target) return target;
  const cur=flat[pos];
  // Dalla prima colonna della Fase 1 si puo' entrare in Fase 0, subito dopo
  // la zona radice.
  if(dir===-1 && cur.pi===1 && cur.li===0 && pg.phases[0] && (pg.phases[0].levels||[]).length){
    return {pi:0, li:(pg.phases[0].levels||[]).length, level:null, enterPhase0:true};
  }
  return null;
}
function panToLevel(lid){
  if(isMobilePager()){
    requestAnimationFrame(()=>{ const el=document.querySelector(`.level-block[data-level-id="${lid}"]`); if(el) scrollMobilePage(el,false); });
    return;
  }
  requestAnimationFrame(()=>{
    const el=document.querySelector(`.level-block[data-level-id="${lid}"]`);
    if(!el) return;
    const vp=document.getElementById('viewport').getBoundingClientRect();
    const r=el.getBoundingClientRect();
    const pad=24;
    const dx=r.width<=vp.width-pad*2
      ? Math.round(vp.left+vp.width/2-(r.left+r.width/2))
      : Math.round(vp.left+pad-r.left);
    panX += dx;
    updateTransform();
  });
}
// Un'obbligazione aggiunta in fondo a una fase si inserisce tra l'ultima
// modifica della fase e la prima zona della fase successiva. Le parti che
// attraversano quel confine sono le stesse di prima: cambia solo la strada,
// che passa dall'obbligazione. Spostiamo le loro sorgenti sui passaggi
// interni dell'obbligazione senza toccare stato, nome, punteggio e note.
function preservePartsAcrossNewObligation(pg, prevLevel, obligationLevel, nextLevel){
  const obBox=obligationBoxOfLevel(obligationLevel);
  if(!obBox || !prevLevel || !Array.isArray(prevLevel.boxes)) return;
  if(!nextLevel || !Array.isArray(nextLevel.boxes) || !nextLevel.boxes.length) return;
  const prevIds=new Set(prevLevel.boxes.map(b=>b.id));
  const nextIds=new Set(nextLevel.boxes.map(b=>b.id));
  const oldParts=(pg.connections||[]).filter(c=>prevIds.has(c.srcBoxId) && nextIds.has(c.targetBoxId));
  if(!oldParts.length) return;
  const flow=buildFlowIndex(pg);
  const existingByKey=buildExistingPartKeys(pg);
  const counts=new Map(flow.spaceCounts);
  // Una parte di passaggio per ogni strada che attraversa il confine, anche
  // se la sua uscita e' annullata: la strada annullata non deve fermarsi.
  const slots=new Map();
  oldParts.forEach(c=>{
    const key=c.srcBoxId+'|'+(Number(c.srcSpaceIndex)||0);
    if(!slots.has(key)) slots.set(key,[]);
    slots.get(key).push(c);
  });
  slots.forEach((parts,key)=>{
    const sep=key.indexOf('|');
    const srcBox=prevLevel.boxes.find(b=>b.id===key.slice(0,sep));
    if(!srcBox) return;
    const outlet=Number(key.slice(sep+1))||0;
    const created=connectFlowAdd(pg, existingByKey, counts, srcBox, outlet, obBox);
    const pass=existingByKey.get(partFlowKey(srcBox.id,outlet,obBox.id));
    if(created && pass) pass.status=normalizeStatus(parts[0].status);
  });
  const lookup=reindexAllBoxParts(pg)||buildConnectionLookup(pg);
  const obParts=lookup.sortedByTarget.get(obBox.id)||[];
  const innerIndex=new Map();
  obParts.forEach((c,i)=>innerIndex.set(c.srcBoxId+'|'+(Number(c.srcSpaceIndex)||0), i));
  oldParts.forEach(c=>{
    const idx=innerIndex.get(c.srcBoxId+'|'+(Number(c.srcSpaceIndex)||0));
    if(idx==null) return;
    c.srcBoxId=obBox.id;
    c.srcSpaceIndex=idx;
  });
}
// Fotografa i dati delle parti visibili e li riapplica dopo un riordino
// strutturale: le connessioni ricostruite non devono perdere stato, note,
// punteggio, nome o valori tabella.
function visiblePartMeta(c){
  const meta=safeClone(c)||{};
  delete meta.id; delete meta.srcBoxId; delete meta.srcSpaceIndex; delete meta.targetBoxId; delete meta._multiIndex;
  return meta;
}
function applyVisiblePartMeta(target, meta){
  if(!target || !meta) return;
  const structural={
    id:target.id,
    srcBoxId:target.srcBoxId,
    srcSpaceIndex:target.srcSpaceIndex,
    targetBoxId:target.targetBoxId,
    _multiIndex:target._multiIndex
  };
  Object.keys(target).forEach(k=>{ delete target[k]; });
  Object.keys(meta).forEach(k=>{ target[k]=safeClone(meta[k]); });
  Object.keys(structural).forEach(k=>{
    if(structural[k]!==undefined) target[k]=structural[k];
    else delete target[k];
  });
}
// Slot logico di una parte: risale le obbligazioni fino alla modifica reale
// che alimenta la strada, così il dato resta riconoscibile dopo lo spostamento.
function logicalPartOrigin(pg, lookup, c, depth){
  if(!c) return null;
  const info=lookup && lookup.index ? lookup.index.get(c.srcBoxId) : buildBoxIndex(pg).get(c.srcBoxId);
  if(info && isObligationBox(info.box)){
    if((depth||0)>=20) return null;
    const sorted=(lookup && lookup.sortedByTarget) || buildConnectionLookup(pg).sortedByTarget;
    const parts=sorted.get(c.srcBoxId)||[];
    if(!parts.length) return null;
    const incoming=parts[(Number(c.srcSpaceIndex)||0)%parts.length]||null;
    return incoming ? logicalPartOrigin(pg, lookup, incoming, (depth||0)+1) : null;
  }
  return {boxId:c.srcBoxId, outlet:Number(c.srcSpaceIndex)||0};
}
function logicalPartKey(pg, lookup, c){
  if(!c) return null;
  const info=lookup.index.get(c.targetBoxId);
  if(!info || isObligationBox(info.box)) return null;
  const origin=logicalPartOrigin(pg, lookup, c);
  if(!origin) return null;
  return origin.boxId+'|'+origin.outlet+'|'+c.targetBoxId;
}
function captureLogicalVisibleParts(pg){
  const lookup=buildConnectionLookup(pg);
  const snapshots=new Map();
  (pg.connections||[]).forEach(c=>{
    const key=logicalPartKey(pg, lookup, c);
    if(key) snapshots.set(key, visiblePartMeta(c));
  });
  return snapshots;
}
function restoreLogicalVisibleParts(pg, snapshots){
  if(!snapshots || !snapshots.size) return false;
  const lookup=buildConnectionLookup(pg);
  let restored=false;
  (pg.connections||[]).forEach(c=>{
    const key=logicalPartKey(pg, lookup, c);
    if(!key) return;
    const meta=snapshots.get(key);
    if(!meta) return;
    applyVisiblePartMeta(c, meta);
    restored=true;
  });
  return restored;
}
// Per lo scambio di due zone: le parti restano sulla modifica di destinazione
// e conservano i dati nell'ordine in cui erano mostrate.
function captureTargetBoxParts(pg){
  const lookup=buildConnectionLookup(pg);
  const grouped=new Map();
  (pg.connections||[]).forEach(c=>{
    if(c.disconnected) return;
    const info=lookup.index.get(c.targetBoxId);
    if(!info || isObligationBox(info.box)) return;
    let list=grouped.get(c.targetBoxId);
    if(!list){ list=[]; grouped.set(c.targetBoxId,list); }
    list.push({order:Number(c._multiIndex)||0, meta:visiblePartMeta(c)});
  });
  const out=new Map();
  grouped.forEach((list,boxId)=>{
    list.sort((a,b)=>a.order-b.order);
    out.set(boxId,list.map(item=>item.meta));
  });
  return out;
}
function restoreTargetBoxParts(pg, snapshots){
  if(!snapshots || !snapshots.size) return false;
  const lookup=buildConnectionLookup(pg);
  let restored=false;
  (pg.phases||[]).forEach(ph=>(ph.levels||[]).forEach(lv=>{
    if(isObligationLevel(lv)) return;
    (lv.boxes||[]).forEach(box=>{
      const metas=snapshots.get(box.id);
      if(!metas || !metas.length) return;
      const parts=(lookup.sortedByTarget.get(box.id)||[]).slice().sort((a,b)=>(a._multiIndex||0)-(b._multiIndex||0));
      parts.forEach((part,index)=>{
        if(index>=metas.length) return;
        applyVisiblePartMeta(part, metas[index]);
        restored=true;
      });
    });
  }));
  return restored;
}
function addObligationToPhase(pid, fromZoneRequest){
  const pg=getCurrentPage();
  const ph=pg && pg.phases.find(p=>p.id===pid);
  if(!ph) return;
  const levels=ph.levels||(ph.levels=[]);
  const lvId=uid('level'), boxId=uid('box');
  const pi=pg.phases.indexOf(ph);
  const prevLevel=previousLevelFor(pg,pi,levels.length);
  const nextPhase=pg.phases[pi+1];
  const nextLevel=nextPhase && nextPhase.levels && nextPhase.levels.length ? nextPhase.levels[0] : null;
  const newLevel={id:lvId,name:'Obbligazione',obligation:true,boxes:[{id:boxId,title:'Obbligazione',description:'',obligation:true}]};
  levels.push(newLevel);
  preservePartsAcrossNewObligation(pg, prevLevel, newLevel, nextLevel);
  saveAppState();
  renderDiagram();
  showToast(fromZoneRequest ? 'In questa fase una nuova zona diventa un\'obbligazione: tutte le strade passano di qui' : 'Obbligazione creata: tutte le strade passano di qui','success');
  panToLevel(lvId);
}
function deleteObligationLevel(pid,lid){
  const pg=getCurrentPage();
  const ph=pg && pg.phases.find(p=>p.id===pid);
  if(!ph) return;
  const lv=(ph.levels||[]).find(l=>l.id===lid);
  if(!lv || !isObligationLevel(lv)) return;
  const title=(obligationBoxOfLevel(lv)||{}).title||'Obbligazione';
  if(!confirm('Eliminare l\'obbligazione "'+title+'"?')) return;
  const snapshots=captureLogicalVisibleParts(pg);
  removeConnectionsForBoxes(pg,lv.boxes);
  ph.levels=ph.levels.filter(l=>l.id!==lid);
  ensureAutomaticCombinations();
  restoreLogicalVisibleParts(pg, snapshots);
  saveAppState();
  renderDiagram();
  showToast('Obbligazione eliminata','success');
}
function moveObligationLevel(pid,lid,dir){
  const pg=getCurrentPage();
  if(!pg || !Array.isArray(pg.phases)) return;
  const ph=pg.phases.find(p=>p.id===pid);
  if(!ph) return;
  const lv=(ph.levels||[]).find(l=>l.id===lid);
  if(!lv || !isObligationLevel(lv)) return;
  const flat=flattenedMovableLevels(pg);
  const pos=flat.findIndex(x=>x.level && x.level.id===lid);
  if(pos<0) return;
  const from=flat[pos];
  const to=obligationMoveTarget(pg,lid,dir);
  if(!to) return;
  const snapshots=captureLogicalVisibleParts(pg);
  if(to.enterPhase0){
    // Entra in Fase 0 subito dopo la zona radice.
    ph.levels.splice(from.li,1);
    pg.phases[0].levels.push(lv);
  } else if(from.pi===0 && !isObligationLevel(to.level)){
    // Esce dalla Fase 0 senza trascinare una zona normale nella Fase 0:
    // si posiziona nella fase della zona adiacente, subito dopo di essa.
    ph.levels.splice(from.li,1);
    const tp=pg.phases[to.pi];
    tp.levels.splice(tp.levels.indexOf(to.level)+1,0,lv);
  } else {
    // Scambio di posizione anche tra fasi diverse: l'obbligazione puo' essere
    // riordinata liberamente tra le zone e tra le fasi.
    pg.phases[from.pi].levels[from.li]=to.level;
    pg.phases[to.pi].levels[to.li]=lv;
  }
  normalizeObligationStructure(pg);
  ensureAutomaticCombinations();
  restoreLogicalVisibleParts(pg, snapshots);
  saveAppState();
  renderDiagram();
  showToast('Obbligazione spostata','success');
}
function findObligationBox(boxId){
  const pg=getCurrentPage();
  const info=buildBoxIndex(pg).get(boxId);
  return (info && isObligationBox(info.box)) ? {pg, info} : null;
}
function openObligationModal(boxId){
  const found=findObligationBox(boxId);
  if(!found) return;
  document.getElementById('editObligationId').value=boxId;
  document.getElementById('editObligationTitle').value=found.info.box.title||'';
  document.getElementById('editObligationDesc').value=found.info.box.description||'';
  const m=document.getElementById('obligationModal');
  if(!m) return;
  m.classList.remove('hidden'); m.classList.add('open');
}
function closeObligationModal(){
  const m=document.getElementById('obligationModal');
  if(!m) return;
  m.classList.remove('open');
  setTimeout(()=>{ m.classList.add('hidden'); },200);
}
function saveObligation(e){
  e.preventDefault();
  const found=findObligationBox(document.getElementById('editObligationId').value);
  if(!found) return;
  const title=String(document.getElementById('editObligationTitle').value||'').trim();
  found.info.box.title=title||'Obbligazione';
  found.info.box.description=String(document.getElementById('editObligationDesc').value||'');
  closeObligationModal();
  saveAppState();
  renderDiagram();
  showToast('Obbligazione aggiornata','success');
}
function singleZoneFirstBox(lv){
  if(!isSingleModificationLevel(lv)) return null;
  const active=(lv.boxes||[]).filter(b=>normalizeStatus(b.status)!=='failed');
  return active[0]||null;
}
// La prima modifica di una zona singola e' un passaggio: la sua parte e' la
// stessa della parte a monte. Se cambia stato, si aggiorna anche la sorgente
// così il ricalcolo non riporta indietro il valore.
function passThroughSourcePart(pg, part, lookup){
  if(!pg || !part) return null;
  const info=buildBoxIndex(pg).get(part.targetBoxId);
  if(!info) return null;
  // Le zone a modifica singola sono passaggi trasparenti: la parte che esce
  // prosegue la parte che entra.
  if(isSingleModificationLevel(info.level)){
    const firstBox=singleZoneFirstBox(info.level);
    if(!firstBox || firstBox.id!==info.box.id) return null;
    return sourcePartFromLookup(lookup || buildConnectionLookup(pg), part);
  }
  // L'obbligazione e' trasparente allo stesso modo: la parte che entra
  // prosegue sulla stessa uscita, quindi un cambio di stato si propaga
  // anche alla parte a monte e attiva le parti fantasma a valle.
  if(isObligationBox(info.box)){
    return sourcePartFromLookup(lookup || buildConnectionLookup(pg), part);
  }
  return null;
}
function setPartStatusWithPassThrough(pg, part, status, lookup){
  if(!pg || !part) return;
  const next=normalizeStatus(status);
  let current=part, lk=lookup||null;
  const seen=new Set();
  while(current && !seen.has(current.id)){
    seen.add(current.id);
    if(current.status!==next) current.status=next;
    if(next==='in-progress'){
      const info=buildBoxIndex(pg).get(current.targetBoxId);
      if(info && normalizeStatus(info.box.status)==='todo') info.box.status='in-progress';
    }
    if(!lk) lk=buildConnectionLookup(pg);
    const src=passThroughSourcePart(pg,current,lk);
    if(!src || src.id===current.id) break;
    current=src;
  }
}
// Etichetta della zona: le zone singole non consumano un numero e diventano
// sotto-zone della zona normale precedente (3 -> 3a, 3b, 3c...). La zona
// normale successiva riprende la numerazione (4).
function levelDisplayLabels(ph){
  const labels=new Map();
  let n=0, letter=0, inSingleRun=false;
  (ph.levels||[]).forEach(lv=>{
    if(isObligationLevel(lv)){
      labels.set(lv.id,'—');
      inSingleRun=false;
      return;
    }
    if(isSingleModificationLevel(lv)){
      if(!inSingleRun) letter=0;
      const base=n>0?n:1;
      labels.set(lv.id, base+partLetter(letter));
      letter++;
      inSingleRun=true;
    } else {
      n++;
      labels.set(lv.id, String(n));
      inSingleRun=false;
    }
  });
  return labels;
}
// Solo i nomi generati automaticamente ("Zona 4", "Zona 3a") vengono
// riallineati: quelli scelti a mano restano intatti.
function isAutoZoneName(name){
  return /^Zona\s+\d+[a-z]*$/i.test(String(name==null?'':name).trim());
}
function syncZoneLabels(pg){
  let changed=false;
  (pg.phases||[]).forEach(ph=>{
    const labels=levelDisplayLabels(ph);
    (ph.levels||[]).forEach(lv=>{
      if(!isAutoZoneName(lv.name)) return;
      const next='Zona '+labels.get(lv.id);
      if(lv.name!==next){ lv.name=next; changed=true; }
    });
  });
  return changed;
}
function isPassThroughPart(pg, conn, ctx){
  if(!pg || !conn) return false;
  const index=(ctx && ctx.boxIndex) || buildBoxIndex(pg);
  const tInfo=index.get(conn.targetBoxId);
  if(!tInfo) return false;
  const firstBox=singleZoneFirstBox(tInfo.level);
  if(!firstBox || firstBox.id!==tInfo.box.id) return false;
  const src=ctx && ctx.sourceByBox ? sourcePartFromPartsByBox(ctx.sourceByBox,conn,ctx.boxIndex) : sourcePartOf(pg, conn);
  return !!src;
}
// Due nomi uguali sono ammessi solo quando una delle due parti è la copia
// trasparente della sua sorgente in una zona a modifica singola.
function samePartNameAllowed(pg,a,b){
  if(!pg || !a || !b) return false;
  const sourceId=x=>{ const s=sourcePartOf(pg,x); return s?s.id:null; };
  return (isPassThroughPart(pg,a) && sourceId(a)===b.id) || (isPassThroughPart(pg,b) && sourceId(b)===a.id);
}
// Nome della parte sorgente: se la parte precedente e' nascosta o fantasma
// non ha un nome file visibile, quindi si risale lungo la catena fino alla
// prima parte che ne ha uno. Cosi' una parte annullata non prende mai il
// nome dalla modifica che la precede (es. "Canale parallelo_1j").
function resolveSourceNameFromChain(ctx, conn, nameOf){
  if(!ctx || !conn || !nameOf) return null;
  let part=sourcePartFromPartsByBox(ctx.partsByBox, conn, ctx.boxIndex);
  let guard=0;
  while(part && guard++<20){
    const name=cleanPartFileName(nameOf(part));
    if(name) return {name, part};
    const prev=sourcePartFromPartsByBox(ctx.partsByBox, part, ctx.boxIndex);
    if(!prev || prev.id===part.id) break;
    part=prev;
  }
  return null;
}
function autoPartFileName(pg, conn, ctx, nameOf){
  const tInfo=ctx.boxIndex.get(conn.targetBoxId);
  if(!tInfo) return '';
  const resolvedSource=resolveSourceNameFromChain(ctx, conn, nameOf);
  const sourceName=resolvedSource ? resolvedSource.name : '';
  const sourceBoxInfo=resolvedSource ? ctx.boxIndex.get(resolvedSource.part.targetBoxId) : null;
  const sInfo=effectiveSourceBoxInfo(ctx.boxIndex, ctx.sourceByBox, conn) || ctx.boxIndex.get(conn.srcBoxId);
  if(isSingleModificationLevel(tInfo.level)){
    // La zona singola non apre un nuovo livello: aggiunge solo una lettera
    // al nome che arriva dalla parte collegata a monte (anche da un'altra
    // zona singola: ...1aa -> ...1aaa).
    const suffix=ctx.boxSuffix.get(conn.targetBoxId)||'';
    if(sourceName) return sourceName+suffix;
    const base=(sInfo?sInfo.box.title:'Macchina');
    return suffix ? base+'_'+suffix : base;
  }
  const num=ctx.levelNumber.get(tInfo.level.id)||(tInfo.levelIdx+1);
  const seg=num+partLetter(ctx.ordinal.get(conn.id)||0);
  if(sourceName){
    const sep=((sourceBoxInfo||sInfo) && (sourceBoxInfo||sInfo).phaseIdx===tInfo.phaseIdx) ? '.' : '_';
    return sourceName+sep+seg;
  }
  return (sInfo?sInfo.box.title:'Macchina')+'_'+seg;
}

function cleanPartFileName(value){
  return String(value == null ? '' : value).trim();
}

// Unicità senza distinzione tra maiuscole/minuscole: i nomi devono restare
// diversi anche su file system che non distinguono il caso.
function uniquePartFileName(base, used){
  const fallback=cleanPartFileName(base)||'parte';
  const extMatch=fallback.match(/(\.[A-Za-z0-9]+)$/);
  const stem=extMatch?fallback.slice(0,-extMatch[1].length):fallback;
  const ext=extMatch?extMatch[1]:'';
  let candidate=fallback, n=2;
  while(used.has(candidate.toLowerCase())){
    candidate=stem+'_'+n+ext;
    n++;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

// Il nome diventa definitivo appena la parte esce da "Da fare". Da quel
// momento non viene più rigenerato, anche se cambia la gerarchia. I nomi
// sono unici in tutto il diagramma, non solo nella pagina corrente.
function ensurePartFileNames(options){
  if(!appState || !Array.isArray(appState.pages)) return false;
  const opts=options||{};
  let changed=false;
  const contexts=new Map();
  const inactiveByPage=new Map();
  // Le parti che entrano in un'obbligazione sono passaggi interni, non parti
  // visibili: non ricevono nome e non riservano nomi della zona successiva.
  const isObligationTargetConn=(ctx,c)=>{
    if(!ctx || !ctx.boxIndex) return false;
    const t=ctx.boxIndex.get(c.targetBoxId);
    return !!(t && isObligationBox(t.box));
  };

  // Prima fase: il nome delle parti già avviate diventa definitivo.
  appState.pages.forEach(pg=>{
    if(!pg || !Array.isArray(pg.connections) || !Array.isArray(pg.phases)) return;
    // _multiIndex è derivato e non arriva dal cloud: va ricostruito prima di
    // calcolare i nomi, soprattutto quando si adotta uno stato remoto.
    let lookup=null;
    if(opts.skipReindexPage!==pg){
      lookup=reindexAllBoxParts(pg);
    }else if(opts.lookup && opts.lookupPage===pg){
      lookup=opts.lookup;
    }
    const inactiveOverride=(opts.inactivePage===pg && opts.inactive) ? opts.inactive : null;
    const ctx=buildPartNameContext(pg, lookup, inactiveOverride);
    contexts.set(pg,ctx);
    inactiveByPage.set(pg,ctx.inactive);
    const inactive=inactiveByPage.get(pg);
    // Ripara i nomi bloccati in passato con il vecchio ripiego sul titolo
    // della modifica quando la parte a monte non aveva nome (nascosta o
    // fantasma), e i nomi a valle che li hanno ereditati.
    const badLegacyIds=new Set(), badLegacyName=new Map();
    const escRe=s=>String(s||'').replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const legacyFallback=(c)=>{
      if(!c || c.fileManual===true || c.fileLocked!==true) return false;
      const cur=cleanPartFileName(c.lockedFile)||cleanPartFileName(c.file);
      if(!cur) return false;
      const src=sourcePartFromPartsByBox(ctx.partsByBox,c,ctx.boxIndex);
      if(!src || cleanPartFileName(src.file)) return false;
      const tInfo=ctx.boxIndex.get(c.targetBoxId);
      const sInfo=effectiveSourceBoxInfo(ctx.boxIndex, ctx.sourceByBox, c) || ctx.boxIndex.get(c.srcBoxId);
      const title=(sInfo && sInfo.box && sInfo.box.title)||'';
      if(!tInfo || !title) return false;
      if(isSingleModificationLevel(tInfo.level)){
        return new RegExp('^'+escRe(title)+'(?:_[a-z\\u2019]+)?$').test(cur);
      }
      return new RegExp('^'+escRe(title)+'_\\d+[a-z\\u2019]*$').test(cur);
    };
    pg.connections.forEach(c=>{
      if(!legacyFallback(c)) return;
      badLegacyIds.add(c.id);
      badLegacyName.set(c.id,cleanPartFileName(c.lockedFile)||cleanPartFileName(c.file));
    });
    const badRoots=[...badLegacyName.values()].filter(Boolean);
    if(badRoots.length){
      pg.connections.forEach(c=>{
        if(!c || c.fileManual===true || badLegacyIds.has(c.id)) return;
        const cur=cleanPartFileName(c.lockedFile)||cleanPartFileName(c.file);
        if(!cur) return;
        const fromBadRoot=badRoots.some(old=>{
          if(cur===old) return true;
          if(!cur.startsWith(old) || cur.length<=old.length) return false;
          const ch=cur[old.length];
          return ch==='.' || ch==='_' || (ch>='a' && ch<='z') || ch==='’';
        });
        if(!fromBadRoot) return;
        badLegacyIds.add(c.id);
        badLegacyName.set(c.id,cur);
      });
    }
    pg.connections.forEach(c=>{
      // Un nome scelto a mano vince sempre e non viene mai bloccato.
      if(c.fileManual===true) return;
      if(badLegacyIds.has(c.id)){
        if(c.fileLocked){ c.fileLocked=false; changed=true; }
        if(c.lockedFile!=null){ delete c.lockedFile; changed=true; }
        if(c.file){ c.file=''; changed=true; }
        return;
      }
      // Le parti fantasma (e quelle nascoste a valle) non hanno nome file:
      // lo ricevono quando la parte a monte si attiva.
      if(inactive.has(c.id)) return;
      // Il passaggio dentro l'obbligazione non è una parte visibile.
      if(isObligationTargetConn(ctx,c)) return;
      // La prima modifica di una zona singola segue sempre la parte a monte.
      if(isPassThroughPart(pg,c,ctx)) return;
      if(normalizeStatus(c.status)!=='todo' && c.fileLocked!==true){
        // Il nome corrente diventa quello definitivo, anche se in seguito
        // la parte tornasse "Da fare". Se il nome è vuoto (es. dopo un
        // ripristino) o è ancora il segnaposto di una strada appena creata,
        // viene calcolato e bloccato nella fase automatica.
        const visible=cleanPartFileName(c.file);
        if(!visible) return;
        const sb=ctx.boxIndex.get(c.srcBoxId), tb=ctx.boxIndex.get(c.targetBoxId);
        const placeholder=(sb&&tb)?autoRoadFileName(sb.box,tb.box):'';
        if(visible===placeholder) return;
        c.fileLocked=true;
        c.lockedFile=visible;
        changed=true;
      } else if(c.fileLocked===true && !cleanPartFileName(c.lockedFile)){
        const visible=cleanPartFileName(c.file);
        if(visible){ c.lockedFile=visible; changed=true; }
      }
    });
  });

  const used=new Set();
  const resolved=new Map();
  // I nomi scelti a mano sono i primi a essere riservati: le parti create a
  // valle partiranno da questo nome.
  appState.pages.forEach(pg=>{
    const ctx=contexts.get(pg);
    if(!ctx) return;
    const inactive=inactiveByPage.get(pg)||new Set();
    pg.connections.forEach(c=>{
      if(inactive.has(c.id)) return;
      if(c.fileManual!==true) return;
      if(isObligationTargetConn(ctx,c)) return;
      const base=cleanPartFileName(c.manualFile)||cleanPartFileName(c.file);
      const next=uniquePartFileName(base, used);
      if(c.manualFile!==next){ c.manualFile=next; changed=true; }
      if(c.file!==next){ c.file=next; changed=true; }
      resolved.set(c.id,next);
    });
  });
  // Le parti già avviate tengono il nome visibile e lo riservano prima di
  // qualunque nome automatico.
  appState.pages.forEach(pg=>{
    const ctx=contexts.get(pg);
    if(!ctx) return;
    const inactive=inactiveByPage.get(pg)||new Set();
    pg.connections.forEach(c=>{
      if(inactive.has(c.id)) return;
      if(c.fileManual===true || c.fileLocked!==true) return;
      if(isObligationTargetConn(ctx,c)) return;
      const next=uniquePartFileName(cleanPartFileName(c.lockedFile)||cleanPartFileName(c.file)||autoPartFileName(pg,c,ctx,null), used);
      if(c.lockedFile!==next){ c.lockedFile=next; changed=true; }
      if(c.file!==next){ c.file=next; changed=true; }
      resolved.set(c.id,next);
    });
  });
  // Le parti ancora da fare ricevono il nome dalla parte precedente visibile,
  // in ordine di cascata: così il nome segue quello che si vede a monte e non
  // la posizione della parte precedente nella gerarchia.
  appState.pages.forEach(pg=>{
    const ctx=contexts.get(pg);
    if(!ctx) return;
    const inactive=inactiveByPage.get(pg)||new Set();
    pg.phases.forEach(ph=>ph.levels.forEach(lv=>lv.boxes.forEach(box=>{
      if(isObligationBox(box)){
        (ctx.partsByBox.get(box.id)||[]).forEach(c=>{
          if(c.fileManual===true) return;
          if(c.file){ c.file=''; changed=true; }
          if(c.lockedFile!=null){ delete c.lockedFile; changed=true; }
          if(c.fileLocked){ c.fileLocked=false; changed=true; }
        });
        return;
      }
      (ctx.partsByBox.get(box.id)||[]).forEach(c=>{
        if(inactive.has(c.id)){
          if(c.fileManual!==true){
            if(c.file){ c.file=''; changed=true; }
            if(c.lockedFile!=null){ delete c.lockedFile; changed=true; }
            if(c.fileLocked){ c.fileLocked=false; changed=true; }
          }
          return;
        }
        if(c.fileManual===true || c.fileLocked===true) return;
        if(isPassThroughPart(pg,c,ctx)){
          // Zona singola, prima modifica: nome identico alla parte a monte.
          const resolvedSrc=resolveSourceNameFromChain(ctx,c,part=>resolved.get(part.id)||cleanPartFileName(part.file));
          const srcName=resolvedSrc ? resolvedSrc.name : '';
          if(srcName){
            if(c.file!==srcName){ c.file=srcName; changed=true; }
            if(c.lockedFile!=null){ delete c.lockedFile; changed=true; }
            if(c.fileLocked){ c.fileLocked=false; changed=true; }
            resolved.set(c.id,srcName);
            return;
          }
        }
        const auto=autoPartFileName(pg,c,ctx,part=>resolved.get(part.id)||cleanPartFileName(part.file));
        const targetInfo=ctx.boxIndex.get(c.targetBoxId);
        const singleTarget=!!(targetInfo && isSingleModificationLevel(targetInfo.level));
        let next;
        if(singleTarget){
          // Nelle zone singole il nome cresce per lettere (...1aa, ...1aaa):
          // non si aggiunge il suffisso di unicità _2.
          next=cleanPartFileName(auto)||'parte';
          used.add(next.toLowerCase());
        } else {
          next=uniquePartFileName(auto, used);
        }
        if(c.file!==next){ c.file=next; changed=true; }
        if(c.lockedFile!=null){ delete c.lockedFile; changed=true; }
        // Una parte già avviata senza nome (o appena riportata all'automatico)
        // blocca il nome appena calcolato dalla catena a monte.
        if(normalizeStatus(c.status)!=='todo'){
          c.fileLocked=true;
          c.lockedFile=next;
          changed=true;
        }
        resolved.set(c.id,next);
      });
    })));
  });
  return changed;
}
function partFlowKey(srcBoxId,srcSpaceIndex,targetBoxId){
  return srcBoxId+'|'+(srcSpaceIndex||0)+'|'+targetBoxId;
}
function buildExistingPartKeys(pg){
  const map=new Map();
  (pg.connections||[]).forEach(c=>map.set(partFlowKey(c.srcBoxId,c.srcSpaceIndex,c.targetBoxId),c));
  return map;
}
function connectFlowAdd(pg, existingByKey, counts, srcBox, outlet, targetBox, onlyMissing){
  const key=partFlowKey(srcBox.id,outlet,targetBox.id);
  const existing=existingByKey.get(key);
  if(existing){
    if(!onlyMissing && existing.disconnected){
      existing.disconnected=false;
      counts.set(targetBox.id,(counts.get(targetBox.id)||0)+1);
    }
    return false;
  }
  const mi=counts.get(targetBox.id)||0;
  const conn={
    id:uid('conn'), srcBoxId:srcBox.id, srcSpaceIndex:outlet, targetBoxId:targetBox.id,
    file:autoRoadFileName(srcBox,targetBox), priority:null,
    score:0, notes:'', disconnected:false, status:'todo',
    tableValues:createDefaultTableValues(),
    _multiIndex:mi
  };
  pg.connections.push(conn);
  existingByKey.set(key,conn);
  counts.set(targetBox.id,mi+1);
  return true;
}
// Collega OGNI parte della zona precedente a una parte della modifica di destinazione
function connectLevelToBox(pg, prevLevel, targetBox, onlyMissing, shared){
  if(!prevLevel || !targetBox) return;
  const flow=shared ? shared.flow : buildFlowIndex(pg);
  const existingByKey=shared ? shared.existingByKey : buildExistingPartKeys(pg);
  const counts=shared ? shared.counts : new Map(flow.spaceCounts);
  prevLevel.boxes.forEach(srcBox=>{
    const outlets=flow.outlets.get(srcBox.id)||[];
    const off=flow.cancelledOutlets ? flow.cancelledOutlets.get(srcBox.id) : null;
    outlets.forEach(outlet=>{
      if(off && off.has(outlet)) return;
      connectFlowAdd(pg, existingByKey, counts, srcBox, outlet, targetBox, onlyMissing);
    });
  });
}
// Collega tutte le modifiche di una zona a tutte quelle della zona successiva
function connectLevelToLevel(pg, prevLevel, targetLevel, onlyMissing, shared){
  if(!prevLevel || !targetLevel) return;
  const flow=shared ? shared.flow : buildFlowIndex(pg);
  const existingByKey=shared ? shared.existingByKey : buildExistingPartKeys(pg);
  const counts=shared ? shared.counts : new Map(flow.spaceCounts);
  prevLevel.boxes.forEach(srcBox=>{
    const outlets=flow.outlets.get(srcBox.id)||[];
    const off=flow.cancelledOutlets ? flow.cancelledOutlets.get(srcBox.id) : null;
    targetLevel.boxes.forEach(targetBox=>{
      outlets.forEach(outlet=>{
        if(off && off.has(outlet)) return;
        connectFlowAdd(pg, existingByKey, counts, srcBox, outlet, targetBox, onlyMissing);
      });
    });
  });
}
// Il modifica alimenta ogni parte delle modifiche della zona successiva
function connectBoxToLevel(pg, srcBox, nextLevel, shared){
  if(!srcBox || !nextLevel) return;
  const flow=shared ? shared.flow : buildFlowIndex(pg);
  const outlets=flow.outlets.get(srcBox.id)||[];
  const off=flow.cancelledOutlets ? flow.cancelledOutlets.get(srcBox.id) : null;
  const existingByKey=shared ? shared.existingByKey : buildExistingPartKeys(pg);
  const counts=shared ? shared.counts : new Map(flow.spaceCounts);
  nextLevel.boxes.forEach(tgtBox=>{
    outlets.forEach(outlet=>{
      if(off && off.has(outlet)) return;
      connectFlowAdd(pg, existingByKey, counts, srcBox, outlet, tgtBox);
    });
  });
}
function createBidirectionalConnectionsWithinPhase(pg, phase, level, newBox){
  if(!pg.connections) pg.connections=[];
  const li=phase.levels.indexOf(level);
  if(li>0) connectLevelToBox(pg, phase.levels[li-1], newBox);
  if(li<phase.levels.length-1) connectBoxToLevel(pg, newBox, phase.levels[li+1]);
}
// Una modifica aggiunta nell'ultima zona di una fase alimenta la fase successiva
function connectBoxToNextPhase(pg, phase, level, box){
  const pi=pg.phases.indexOf(phase);
  const li=phase.levels.indexOf(level);
  if(pi<0 || li!==phase.levels.length-1) return;
  const next=pg.phases[pi+1];
  if(!next || !next.levels.length) return;
  connectBoxToLevel(pg, box, next.levels[0]);
}
function createConnectionsFromPreviousPhases(pg, targetBoxId){
  // Solo il primo zona di una fase riceve strade dalla fase precedente:
  // altrimenti la strada salterebbe i zone intermedi della fase.
  let targetLevelIdx=-1, tgtPhaseIdx=-1, tgtBox=null;
  for(let pi=0; pi<pg.phases.length; pi++){
    for(let li=0; li<pg.phases[pi].levels.length; li++){
      const found=pg.phases[pi].levels[li].boxes.find(b=>b.id===targetBoxId);
      if(found){ targetLevelIdx=li; tgtPhaseIdx=pi; tgtBox=found; break; }
    }
    if(tgtBox) break;
  }
  if(!tgtBox || targetLevelIdx!==0 || tgtPhaseIdx<=0) return;
  const prevPhase=pg.phases[tgtPhaseIdx-1];
  if(!prevPhase || !prevPhase.levels.length) return;
  connectLevelToBox(pg, prevPhase.levels[prevPhase.levels.length-1], tgtBox);
}
function removeConnectionsForBoxIds(pg, boxIds){
  const ids=new Set(boxIds||[]);
  if(!pg || !Array.isArray(pg.connections) || ids.size===0) return;
  pg.connections=pg.connections.filter(c=>!ids.has(c.srcBoxId) && !ids.has(c.targetBoxId));
}
function removeConnectionsForBoxes(pg, boxes){
  removeConnectionsForBoxIds(pg,(boxes||[]).map(b=>b.id));
}
function deleteBox(bid){
  const pg=getCurrentPage();
  const binfo=buildBoxIndex(pg).get(bid);
  if(binfo && isObligationBox(binfo.box)) return;
  for(let pi=1;pi<pg.phases.length;pi++){
    const ph=pg.phases[pi];
    for(const lv of ph.levels){
      const index=lv.boxes.findIndex(b=>b.id===bid);
      if(index===-1) continue;
      lv.boxes.splice(index,1);
      removeConnectionsForBoxIds(pg,[bid]);
      pruneAndRebuild(pg);
      saveAppState();
      renderDiagram();
      return;
    }
  }
}
// Riordino zone nella fase: si puo' scambiare una zona "Da fare" con la
// zona adiacente solo se anche questa e' "Da fare". Cosi' un blocco di zone
// ancora da fare (2, 3 o 4 di fila) si puo' riordinare finche' non incontra
// una zona In corso, Fatto o Fallita.
function moveLevelInPhase(pid, lid, dir){
  const pg=getCurrentPage();
  if(!pg || !Array.isArray(pg.phases)) return;
  const phaseIdx=pg.phases.findIndex(p=>p.id===pid);
  if(phaseIdx<=0) return;
  const ph=pg.phases[phaseIdx];
  const levels=ph.levels||[];
  const i=levels.findIndex(l=>l.id===lid);
  const j=i+dir;
  if(i<0 || j<0 || j>=levels.length) return;
  const moving=levels[i], other=levels[j];
  if(isObligationLevel(moving) || isObligationLevel(other)){
    showToast('Usa le frecce dell\'obbligazione per spostarla','info');
    return;
  }
  if(normalizeStatus(moving.status)!=='todo' || normalizeStatus(other.status)!=='todo'){
    showToast('Puoi spostare una zona solo accanto a un\'altra zona ancora Da fare','error');
    return;
  }
  const prevLevel=previousLevelFor(pg,phaseIdx,i);
  // Dopo lo scambio la zona che sale in posizione i deve poter ricevere le
  // parti dalla zona precedente; e quella che scende deve avere box a monte.
  if(other.boxes.length && (!prevLevel || !prevLevel.boxes.length)){
    showToast('Impossibile spostare: la zona precedente non ha modifiche','error');
    return;
  }
  if(moving.boxes.length && !other.boxes.length){
    showToast('Impossibile spostare: la zona adiacente non ha modifiche','error');
    return;
  }
  const snapshots=captureTargetBoxParts(pg);
  levels[i]=other; levels[j]=moving;
  ph.levels.forEach((l,idx)=>{
    if(/^Zona \d+$/.test(String(l.name||'').trim())) l.name='Zona '+(idx+1);
  });
  ensureAutomaticCombinations();
  restoreTargetBoxParts(pg, snapshots);
  saveAppState();
  renderDiagram();
  showToast('Zona spostata','success');
}
function openLevelModal(pid,lid){
  const pg=getCurrentPage();
  const ph=pg.phases.find(p=>p.id===pid);
  const lv=ph&&ph.levels.find(l=>l.id===lid);
  if(!lv) return;
  document.getElementById('zonePhaseId').value=pid;
  document.getElementById('zoneId').value=lid;
  document.getElementById('zoneName').value=lv.name||'';
  document.getElementById('zoneDesc').value=lv.description||''; document.getElementById('zoneStatus').value=normalizeStatus(lv.status);
  const singleEl=document.getElementById('zoneSingleModification');
  if(singleEl) singleEl.checked=isSingleModificationLevel(lv);
  const m=document.getElementById('zoneModal');
  m.classList.remove('hidden'); m.classList.add('open');
}
function closeLevelModal(){
  const m=document.getElementById('zoneModal');
  if(!m) return;
  m.classList.remove('open');
  setTimeout(()=>{ m.classList.add('hidden'); }, 200);
}
// Attiva/disattiva la zona a modifica singola. Il cambio di struttura
// ricalcola i nomi automatici della zona (i nomi scelti a mano restano).
function setSingleModificationLevel(pg,lv,on){
  if(!pg || !lv) return false;
  if(on && !isSingleModificationLevel(lv)){
    const ph=(pg.phases||[]).find(p=>(p.levels||[]).includes(lv));
    const idx=ph?ph.levels.indexOf(lv):-1;
    const hasBase=idx>0 && ph.levels.slice(0,idx).some(l=>!isSingleModificationLevel(l));
    if(!hasBase){
      showToast('Una zona a modifica singola deve seguire una zona normale','error');
      return false;
    }
  }
  lv.singleModification=!!on;
  const index=buildBoxIndex(pg);
  (pg.connections||[]).forEach(c=>{
    if(c.fileManual===true) return;
    const t=index.get(c.targetBoxId);
    if(!t || t.level.id!==lv.id) return;
    if(c.fileLocked){ c.fileLocked=false; }
    delete c.lockedFile;
    // Forza il ricalcolo: il nome deve seguire la nuova regola della zona.
    c.file='';
  });
  ensurePartFileNames();
  return true;
}
// Anteprima dei cambiamenti di una zona singola: lavora su una copia della
// pagina, così il diagramma reale non viene toccato finché non si conferma.
function snapshotPageForPreview(pg){
  const parts=new Map();
  (pg.connections||[]).forEach(c=>parts.set(c.id,{
    file:String(c.file||'').trim(),
    priority:c.priority==null?null:Number(c.priority),
    status:normalizeStatus(c.status)
  }));
  const zones=new Map();
  (pg.phases||[]).forEach(ph=>(ph.levels||[]).forEach(lv=>zones.set(lv.id,{name:lv.name||''})));
  return {parts,zones};
}
function diffPageSnapshots(before,after){
  const nameChanges=[], priorityChanges=[], statusChanges=[];
  after.parts.forEach((a,id)=>{
    const b=before.parts.get(id);
    if(!b) return;
    if(b.file!==a.file) nameChanges.push({id,from:b.file,to:a.file});
    if(String(b.priority)!==String(a.priority)) priorityChanges.push({id,from:b.priority,to:a.priority});
    if(b.status!==a.status) statusChanges.push({id,from:b.status,to:a.status});
  });
  const changed=new Set([...nameChanges,...priorityChanges,...statusChanges].map(x=>x.id));
  return {nameChanges,priorityChanges,statusChanges,changedCount:changed.size};
}
function simulateSingleToggle(pg,lv,on){
  ensurePartFileNames();
  recalculatePriorities(pg);
  const before=snapshotPageForPreview(pg);
  const pages=appState.pages;
  let clones=null;
  try{ clones=JSON.parse(JSON.stringify(pages)); }catch(e){ return null; }
  const idx=pages.indexOf(pg);
  if(idx<0 || !clones[idx]) return null;
  const cpg=clones[idx];
  let clv=null;
  (cpg.phases||[]).forEach(ph=>(ph.levels||[]).forEach(l=>{ if(l.id===lv.id) clv=l; }));
  if(!clv) return null;
  clv.singleModification=!!on;
  appState.pages=clones;
  suppressAutoSave=true;
  try{
    ensurePartFileNames();
    recalculatePriorities(cpg);
  } finally {
    suppressAutoSave=false;
    appState.pages=pages;
  }
  const after=snapshotPageForPreview(cpg);
  const diff=diffPageSnapshots(before,after);
  const oldName=(before.zones.get(lv.id)||{}).name || lv.name || '';
  const newName=(after.zones.get(lv.id)||{}).name || oldName;
  let nextZone=null;
  const ph=(pg.phases||[]).find(p=>(p.levels||[]).includes(lv));
  if(ph){
    const i=ph.levels.indexOf(lv);
    for(let j=i+1;j<ph.levels.length;j++){
      const next=ph.levels[j];
      if(isSingleModificationLevel(next)) continue;
      const b=before.zones.get(next.id), a=after.zones.get(next.id);
      if(b && a && b.name!==a.name) nextZone={from:b.name,to:a.name};
      break;
    }
  }
  return {diff,oldName,newName,nextZone};
}
let pendingSingleToggle=null;
function requestSingleModificationToggle(pid,lid,on,opts){
  const pg=getCurrentPage();
  const ph=pg.phases.find(p=>p.id===pid);
  const lv=ph&&ph.levels.find(l=>l.id===lid);
  if(!lv) return;
  if(on && !isSingleModificationLevel(lv)){
    const idx=ph.levels.indexOf(lv);
    const hasBase=idx>0 && ph.levels.slice(0,idx).some(l=>!isSingleModificationLevel(l));
    if(!hasBase){
      showToast('Una zona a modifica singola deve seguire una zona normale','error');
      if(opts && opts.onCancel) opts.onCancel();
      return;
    }
  }
  const info=simulateSingleToggle(pg,lv,on);
  pendingSingleToggle={pid,lid,on,opts:opts||{}};
  renderSingleZoneConfirm(info,lv,on);
  const m=document.getElementById('singleZoneModal');
  if(m){ m.classList.remove('hidden'); m.classList.add('open'); }
}
function renderSingleZoneConfirm(info,lv,on){
  const title=document.getElementById('singleZoneTitle');
  const intro=document.getElementById('singleZoneIntro');
  const details=document.getElementById('singleZoneDetails');
  const confirmBtn=document.getElementById('singleZoneConfirmBtn');
  const zoneName=(info && info.newName) || lv.name || '';
  if(title) title.textContent=on?'Attivare la zona a modifica singola?':'Disattivare la zona a modifica singola?';
  if(intro){
    intro.innerHTML=on
      ? `La zona selezionata (<b>${escapeHtml(lv.name||'')}</b>) diventerà <b>${escapeHtml(zoneName)}</b>: non consumerà un numero di zona e le parti continueranno la catena della zona precedente.`
      : `La zona selezionata (<b>${escapeHtml(lv.name||'')}</b>) tornerà una zona normale (<b>${escapeHtml(zoneName)}</b>): le parti riprenderanno lo schema con il numero di zona.`;
  }
  let html='';
  if(info){
    const d=info.diff;
    if(d.changedCount===0){
      html+=`<p class="form-section-text">Nessuna parte cambierebbe nome, priorità o stato.</p>`;
    } else {
      html+=`<p class="form-section-text"><b>${d.changedCount} ${d.changedCount===1?'parte cambierebbe':'parti cambierebbero'}</b>: ${d.nameChanges.length} nomi file, ${d.priorityChanges.length} priorità, ${d.statusChanges.length} stati.</p>`;
      if(d.nameChanges.length){
        html+='<ul class="single-zone-changes">'+d.nameChanges.slice(0,4).map(x=>`<li><span>${escapeHtml(x.from||'—')}</span> → <b>${escapeHtml(x.to||'—')}</b></li>`).join('');
        if(d.nameChanges.length>4) html+=`<li>… e altre ${d.nameChanges.length-4}</li>`;
        html+='</ul>';
      }
    }
    if(info.nextZone) html+=`<p class="form-section-text">La zona successiva <b>${escapeHtml(info.nextZone.from)}</b> diventerà <b>${escapeHtml(info.nextZone.to)}</b>.</p>`;
  }
  html+= on
    ? `<p class="form-section-text">La prima modifica proseguirà la parte precedente (stesso nome, stato e priorità); le modifiche successive aggiungeranno una lettera (es. <code>…3g</code> → <code>…3ga</code>). I nomi scelti a mano restano invariati.</p>`
    : `<p class="form-section-text">La zona tornerà normale: i nomi riprenderanno lo schema <code>…4a</code>, <code>…4b</code> e le priorità saranno ricalcolate con il rango della modifica. I nomi scelti a mano restano invariati.</p>`;
  if(details) details.innerHTML=html;
  if(confirmBtn) confirmBtn.textContent=on?'Attiva singola':'Disattiva singola';
}
function closeSingleZoneModal(cancelled){
  const m=document.getElementById('singleZoneModal');
  if(m){ m.classList.remove('open'); setTimeout(()=>{ m.classList.add('hidden'); }, 200); }
  const p=pendingSingleToggle;
  pendingSingleToggle=null;
  if(cancelled && p && p.opts && p.opts.onCancel) p.opts.onCancel();
}
function confirmSingleZoneToggle(){
  const p=pendingSingleToggle;
  if(!p){ closeSingleZoneModal(false); return; }
  const pg=getCurrentPage();
  const ph=pg.phases.find(x=>x.id===p.pid);
  const lv=ph&&ph.levels.find(l=>l.id===p.lid);
  pendingSingleToggle=null;
  if(!lv){ closeSingleZoneModal(false); return; }
  const applied=setSingleModificationLevel(pg,lv,p.on);
  if(applied){
    saveAppState();
    renderDiagram();
    showToast(p.on?'Zona a modifica singola attiva':'Zona a modifica singola disattivata','success');
  } else if(p.opts && p.opts.onCancel){
    p.opts.onCancel();
  }
  closeSingleZoneModal(false);
  if(applied && p.opts && p.opts.onConfirm) p.opts.onConfirm();
}
function onZoneSingleCheckboxChange(el){
  const pid=document.getElementById('zonePhaseId').value;
  const lid=document.getElementById('zoneId').value;
  const pg=getCurrentPage();
  const ph=pg.phases.find(p=>p.id===pid);
  const lv=ph&&ph.levels.find(l=>l.id===lid);
  if(!lv){ el.checked=false; return; }
  const was=isSingleModificationLevel(lv);
  const on=!!el.checked;
  if(on===was) return;
  requestSingleModificationToggle(pid,lid,on,{
    fromModal:true,
    onCancel:()=>{ el.checked=was; },
    onConfirm:()=>{
      el.checked=isSingleModificationLevel(lv);
      const nameEl=document.getElementById('zoneName');
      if(nameEl) nameEl.value=lv.name||'';
    }
  });
}
function saveLevelDetails(e){
  e.preventDefault();
  const pg=getCurrentPage();
  const ph=pg.phases.find(p=>p.id===document.getElementById('zonePhaseId').value);
  const lv=ph&&ph.levels.find(l=>l.id===document.getElementById('zoneId').value);
  if(!lv) return;
  lv.name=document.getElementById('zoneName').value;
  lv.description=document.getElementById('zoneDesc').value;
  const wasDone=normalizeStatus(lv.status)==='done';
  lv.status=normalizeStatus(document.getElementById('zoneStatus').value);
  const singleEl=document.getElementById('zoneSingleModification');
  const nextSingle=!!(singleEl && singleEl.checked);
  if(nextSingle!==isSingleModificationLevel(lv)){
    if(singleEl) singleEl.checked=isSingleModificationLevel(lv);
    showToast('Conferma il cambio della zona singola nel riquadro di conferma','error');
    return;
  }
  if(lv.status==='done' && !wasDone) completeDescendants(pg,'level',lv.id);
  closeLevelModal();
  saveAppState();
  renderDiagram();
}
// Rimappa le uscite sul nuovo ordine dopo un cambio di priorità
function reindexAllBoxParts(pg){
  if(!pg || !Array.isArray(pg.connections) || !Array.isArray(pg.phases)) return null;
  const lookup=buildConnectionLookup(pg);
  const cmp=(a,b)=>{
    // Ordine nella colonna della parte: prima le annullate (in cima), poi le
    // attive e le fantasma, in fondo le fallite compatte.
    const statusRank=s=>{ s=normalizeStatus(s); return s==='cancelled'?0:(s==='failed'?2:1); };
    const ar=statusRank(a.status), br=statusRank(b.status);
    if(ar!==br) return ar-br;
    const ap=Number(a.priority), bp=Number(b.priority);
    const av=Number.isFinite(ap)&&ap>0?ap:Infinity;
    const bv=Number.isFinite(bp)&&bp>0?bp:Infinity;
    if(av!==bv) return av-bv;
    return (a._multiIndex||0)-(b._multiIndex||0);
  };
  pg.phases.forEach(ph=>(ph.levels||[]).forEach(lv=>(lv.boxes||[]).forEach(box=>{
    const parts=lookup.sortedByTarget.get(box.id)||[];
    if(!parts.length) return;
    const ordered=parts.slice().sort(cmp);
    const newIndex=new Map(ordered.map((c,i)=>[c.id,i]));
    const outgoing=lookup.bySrc.get(box.id)||[];
    outgoing.forEach(c=>{
      const oldPart=parts[c.srcSpaceIndex||0];
      if(oldPart && newIndex.has(oldPart.id)) c.srcSpaceIndex=newIndex.get(oldPart.id);
    });
    ordered.forEach((c,i)=>{ c._multiIndex=i; });
  })));
  return buildConnectionLookup(pg);
}
function pruneAndRebuild(pg){
  reindexAllBoxParts(pg);
  const flow=buildFlowIndex(pg);
  pg.connections=pg.connections.filter(c=>{
    if(!flow.index.has(c.srcBoxId) || !flow.index.has(c.targetBoxId)) return false;
    const outlets=flow.outlets.get(c.srcBoxId)||[];
    const outlet=c.srcSpaceIndex||0;
    return outlets.includes(outlet) || isPreservedOutlet(flow,c.srcBoxId,outlet);
  });
  // Un solo indice di flusso per tutto il giro: prima veniva ricostruito
  // per ogni zona, costando O(zone x parti) sui diagrammi grandi.
  const shared={flow, existingByKey:buildExistingPartKeys(pg), counts:new Map(flow.spaceCounts)};
  pg.phases.forEach((ph,pi)=>{
    ph.levels.forEach((lv,li)=>{
      const prev=previousLevelFor(pg,pi,li);
      if(!prev) return;
      connectLevelToLevel(pg, prev, lv, true, shared);
    });
  });
  ensureAutomaticCombinations();
}
// ===== PRIORITÀ AUTOMATICHE =====
// Le modifiche hanno un rango 1..N dentro la zona, determinato dall'ordine
// visualizzato. Le parti moltiplicano il rango della modifica con la priorità
// della parte da cui derivano. Le fallite non hanno priorità.
const PRIORITY_PALETTE = [
  {color:'#22c55e', rgb:'34,197,94'},
  {color:'#3b82f6', rgb:'59,130,246'},
  {color:'#a855f7', rgb:'168,85,247'},
  {color:'#eab308', rgb:'234,179,8'},
  {color:'#f97316', rgb:'249,115,22'},
  {color:'#ec4899', rgb:'236,72,153'},
  {color:'#06b6d4', rgb:'6,182,212'},
  {color:'#14b8a6', rgb:'20,184,166'},
  {color:'#6366f1', rgb:'99,102,241'},
  {color:'#84cc16', rgb:'132,204,22'},
  {color:'#f43f5e', rgb:'244,63,94'},
  {color:'#0ea5e9', rgb:'14,165,233'}
];
// ===== PUNTEGGIO E PRIORITÀ EFFETTIVA =====
// La priorità teorica (la cascata automatica) si riduce in base al punteggio
// della parte: teorica - teorica * (punteggio / divisore). Il divisore è
// impostato dall'amministratore; il risultato è arrotondato per eccesso e non
// può scendere sotto 1.
const DEFAULT_PRIORITY_SCORE_DIVISOR = 75;
const PRIORITY_SCORE_MAX = 100;
function normalizePriorityScoreDivisor(value){
  const n=Number(value);
  if(!Number.isFinite(n)||n<1||n>1000) return DEFAULT_PRIORITY_SCORE_DIVISOR;
  return Math.round(n);
}
function getPriorityScoreDivisor(){
  return normalizePriorityScoreDivisor(appState&&appState.priorityScoreDivisor);
}
function normalizePartScore(value){
  const n=Number(value);
  if(!Number.isFinite(n)||n<=0) return 0;
  return Math.min(PRIORITY_SCORE_MAX,Math.round(n));
}
function effectivePartPriority(theoretical,score){
  const t=Number(theoretical);
  if(!Number.isFinite(t)||t<=0) return null;
  const div=getPriorityScoreDivisor();
  const s=normalizePartScore(score);
  return Math.max(1,Math.ceil(t-t*(s/div)-1e-9));
}
function priorityPaletteEntry(rank){
  const n=Number(rank);
  if(!Number.isFinite(n)||n<1) return null;
  return PRIORITY_PALETTE[Math.min(PRIORITY_PALETTE.length, Math.floor(n))-1]||null;
}
function priorityColorForRank(rank){
  const p=priorityPaletteEntry(rank);
  return p?p.color:'#94a3b8';
}
function prioritySoftForRank(rank){
  const p=priorityPaletteEntry(rank);
  return p?'rgba('+p.rgb+',.14)':'rgba(148,163,184,.12)';
}
function priorityBorderForRank(rank){
  const p=priorityPaletteEntry(rank);
  return p?'rgba('+p.rgb+',.45)':'rgba(148,163,184,.35)';
}
function priorityBandValue(value,max){
  const v=Number(value), m=Number(max);
  if(!Number.isFinite(v)||v<=0||!Number.isFinite(m)||m<=0) return 0;
  // La zona viene divisa in 6 intervalli; per massimi piccoli l'intervallo
  // minimo resta 1, così le priorità basse non finiscono tutte nell'ultima fascia.
  const interval=Math.max(1,m/6);
  return Math.max(1,Math.min(6,Math.ceil(v/interval-1e-9)));
}
function priorityBandColor(band){
  const b=Number(band);
  return b>=1&&b<=6 ? PRIORITY_PALETTE[b-1].color : '#94a3b8';
}
// Attenuazione progressiva: P1 resta piena, le priorità successive si
// alleggeriscono senza scendere sotto il 50%, così restano leggibili.
function priorityAttenuation(level){
  const n=Number(level);
  if(!Number.isFinite(n)||n<=1) return 1;
  return Math.max(.5,1-(Math.floor(n)-1)*.12);
}
// Spessore delle strade legato alla stessa fascia che determina il colore.
function priorityStrokeWidth(band){
  const b=Math.max(1,Math.min(6,Math.floor(Number(band))||6));
  return [4.2,3.4,2.8,2.3,1.9,1.5][b-1];
}
function priorityMaps(pg, lookup, ghostStateOverride){
  const lk=lookup||buildConnectionLookup(pg);
  const index=lk.index;
  const ghostState=ghostStateOverride || ghostPartState(pg, lk);
  const ghostIds=ghostState.ghost, hiddenIds=ghostState.hidden;
  const maxByLevel=new Map();
  (pg.connections||[]).forEach(c=>{
    if(c.disconnected || ghostIds.has(c.id) || hiddenIds.has(c.id)) return;
    const info=index.get(c.targetBoxId);
    const value=Number(c.priority);
    if(!info||!Number.isFinite(value)||value<=0) return;
    const old=maxByLevel.get(info.level.id)||0;
    if(value>old) maxByLevel.set(info.level.id,value);
  });
  const bandByPart=new Map();
  (pg.connections||[]).forEach(c=>{
    if(c.disconnected) return;
    const info=index.get(c.targetBoxId);
    const max=info?(maxByLevel.get(info.level.id)||0):0;
    bandByPart.set(c.id,(ghostIds.has(c.id)||hiddenIds.has(c.id))?0:priorityBandValue(c.priority,max));
  });
  return {maxByLevel,bandByPart,index,ghostIds,hiddenIds,lookup:lk};
}
function migrateLegacyPriorities(pg){
  if(!pg||!Array.isArray(pg.phases)) return false;
  let changed=false;
  pg.phases.forEach(ph=>(ph.levels||[]).forEach(lv=>{ if(isObligationLevel(lv)) return; (lv.boxes||[]).forEach(b=>{
    const st=normalizeStatus(b.status);
    if(b.status!==st){ b.status=st; changed=true; }
    if(b.failed){
      b.failed=false;
      if(b.status!=='failed'){ b.status='failed'; }
      changed=true;
    }
    if(b.priority==='failed'){
      if(b.status!=='failed'){ b.status='failed'; changed=true; }
    }
    if(b.status==='failed' && b.priority!==null){ b.priority=null; changed=true; }
  }); }));
  (pg.connections||[]).forEach(c=>{
    const st=normalizeStatus(c.status);
    if(c.status!==st){ c.status=st; changed=true; }
    if(c.failed){
      c.failed=false;
      if(c.status!=='failed'){ c.status='failed'; }
      changed=true;
    }
    if(c.priority==='failed' && c.status!=='failed'){ c.status='failed'; changed=true; }
    if(c.status==='failed' && c.priority!==null){ c.priority=null; changed=true; }
  });
  return changed;
}
// Riallinea ranghi delle modifiche e priorità derivate delle parti.
let lastRecalcCache=null;
function recalculatePriorities(pg, opts){
  if(!pg||!Array.isArray(pg.phases)) return false;
  const options=opts||{};
  let changed=options.skipMigrate?false:migrateLegacyPriorities(pg);
  if(normalizeObligationStructure(pg)) changed=true;
  if(syncZoneLabels(pg)) changed=true;
  if(!options.skipEnforce && enforceStatusConstraints(pg)) changed=true;

  // Le modifiche attive stanno in alto nell'ordine della zona; le fallite in fondo.
  pg.phases.forEach(ph=>(ph.levels||[]).forEach(lv=>{
    if(isObligationLevel(lv)){
      const keep=obligationBoxOfLevel(lv);
      if(keep && 'priority' in keep){ delete keep.priority; changed=true; }
      return;
    }
    const active=[], failed=[];
    (lv.boxes||[]).forEach(b=>{ if(normalizeStatus(b.status)==='failed') failed.push(b); else active.push(b); });
    const ordered=[...active,...failed];
    if((lv.boxes||[]).length!==ordered.length || (lv.boxes||[]).some((b,i)=>b!==ordered[i])){ lv.boxes=ordered; changed=true; }
    active.forEach((b,i)=>{
      const rank=i+1;
      if(b.priority!==rank){ b.priority=rank; changed=true; }
    });
    failed.forEach(b=>{ if(b.priority!==null){ b.priority=null; changed=true; } });
  }));

  // Zona a modifica singola: la prima modifica prosegue le parti precedenti,
  // quindi ne eredita anche lo stato (la priorità è calcolata più sotto).
  let lookup=buildConnectionLookup(pg);
  pg.phases.forEach(ph=>(ph.levels||[]).forEach(lv=>{
    // Zone a modifica singola e obbligazioni sono passaggi trasparenti:
    // la parte che esce prosegue la parte che entra, quindi lo stato si
    // sincronizza con la sorgente a monte.
    const isObl=isObligationLevel(lv);
    if(!isSingleModificationLevel(lv) && !isObl) return;
    const targetBoxes=isObl ? (lv.boxes||[]).filter(b=>isObligationBox(b)) : [singleZoneFirstBox(lv)].filter(Boolean);
    targetBoxes.forEach(box=>{
      if(!box) return;
      (lookup.byTarget.get(box.id)||[]).forEach(c=>{
        if(c.disconnected) return;
        if(normalizeStatus(c.status)==='failed' || normalizeStatus(c.status)==='cancelled') return;
        const srcPart=sourcePartFromLookup(lookup,c);
        if(!srcPart || normalizeStatus(srcPart.status)==='failed') return;
        const st=normalizeStatus(srcPart.status);
        if(c.status!==st){ c.status=st; changed=true; }
      });
    });
  }));

  const ghostState=ghostPartState(pg, lookup);
  const inactiveIds=new Set([...ghostState.ghost,...ghostState.hidden]);
  // Le parti fallite non hanno punteggio; le altre lo mantengono tra 0 e 100.
  (pg.connections||[]).forEach(c=>{
    if(normalizeStatus(c.status)==='failed'){
      if(c.score!==null){ c.score=null; changed=true; }
    } else {
      const s=normalizePartScore(c.score);
      if(c.score!==s){ c.score=s; changed=true; }
    }
  });

  lookup=reindexAllBoxParts(pg)||lookup;
  const index=lookup.index;
  // La priorità teorica di una parte deriva dalla priorità effettiva della
  // parte collegata a monte: quando quella cambia, anche le parti successive
  // vengono ricalcolate. Il punteggio riduce poi il valore della parte stessa.
  const effectiveById=new Map();

  // Le strade valide vanno solo alla zona successiva: elaborando le zone in
  // ordine, la priorità della parte a monte è già disponibile.
  pg.phases.forEach(ph=>(ph.levels||[]).forEach(lv=>{
    (lv.boxes||[]).forEach(box=>{
      const obligationBlock=isObligationBox(box);
      const targetFailed=!obligationBlock && normalizeStatus(box.status)==='failed';
      const singleZone=isSingleModificationLevel(lv);
      const baseRank=targetFailed?null:(obligationBlock?1:(Number(box.priority)||null));
      (lookup.byTarget.get(box.id)||[]).forEach(c=>{
        const partCancelled=normalizeStatus(c.status)==='cancelled';
        // Una parte annullata prosegue la catena di strade anche dentro una
        // modifica fallita: continua ad avere priorità e uscite.
        const targetRank=partCancelled?(baseRank!=null?baseRank:1):baseRank;
        const srcPart=sourcePartFromLookup(lookup,c);
        const srcInfo=index.get(c.srcBoxId)||null;
        const srcCancelled=!!(srcPart&&normalizeStatus(srcPart.status)==='cancelled');
        const sourceFailed=((srcInfo&&normalizeStatus(srcInfo.box.status)==='failed')&&!srcCancelled) || (srcPart&&normalizeStatus(srcPart.status)==='failed');
        let sourceValue=null;
        if(srcPart) sourceValue=effectiveById.has(srcPart.id)?effectiveById.get(srcPart.id):null;
        else if(srcInfo) sourceValue=Number(srcInfo.box.priority)||1;
        else sourceValue=1;
        const targetBlocked=targetFailed && !partCancelled;
        const canCompute=(!c.disconnected && !inactiveIds.has(c.id) && !targetBlocked && (singleZone || targetRank!==null) && !sourceFailed && normalizeStatus(c.status)!=='failed' && sourceValue!==null && Number.isFinite(sourceValue));
        const theoretical=canCompute ? (singleZone ? sourceValue : sourceValue*targetRank) : null;
        const value=theoretical===null?null:effectivePartPriority(theoretical,c.score);
        if(value!==null) effectiveById.set(c.id,value);
        if(c.priority!==value){ c.priority=value; changed=true; }
      });
    });
  }));
  // Le priorità appena calcolate possono cambiare l'ordine delle parti:
  // riallineiamo indici e nomi prima del render, così le schede si riordinano subito.
  const finalLookup=reindexAllBoxParts(pg);
  ensurePartFileNames({skipReindexPage:pg, lookupPage:pg, lookup:finalLookup, inactivePage:pg, inactive:inactiveIds});
  lastRecalcCache={pg, lookup:finalLookup, ghostState, inactiveIds};
  return changed;
}
// ===== STATI: DA FARE / IN CORSO / FATTO / FALLITO / ANNULLATO =====
// "Annullato" esiste solo per le parti: nasce quando la modifica a cui
// arrivano fallisce dopo che erano Fatte, o a valle di una parte annullata.
const STATUS_VALUES=['todo','in-progress','done','failed'];
const PART_STATUS_VALUES=['todo','in-progress','done','failed','cancelled'];
function normalizeStatus(s){ return s==='todo'||s==='in-progress'||s==='done'||s==='failed'||s==='cancelled'?s:'todo'; }
function statusLabel(s){ s=normalizeStatus(s); return s==='done'?'Fatto':s==='in-progress'?'In corso':s==='failed'?'Fallito':s==='cancelled'?'Annullato':'Da fare'; }
function nextStatus(s){ const i=STATUS_VALUES.indexOf(normalizeStatus(s)); return STATUS_VALUES[(i+1)%STATUS_VALUES.length]; }
function nextPartStatus(s){ const i=PART_STATUS_VALUES.indexOf(normalizeStatus(s)); return PART_STATUS_VALUES[(i+1)%PART_STATUS_VALUES.length]; }
// Gli stati sono liberi in entrambi i sensi: anche un elemento "Fatto" può
// tornare a "Da fare" o "In corso", a qualsiasi livello della gerarchia.
function isDoneStatus(status){
  return normalizeStatus(status)==='done';
}
function parentHierarchyDone(phase, level, box){
  return isDoneStatus(phase&&phase.status) ||
    isDoneStatus(level&&level.status) ||
    isDoneStatus(box&&box.status);
}
const STATUS_OPTIONS_CACHE={};
function statusSelectMarkup(status, kind, id, titlePrefix){
  const s=normalizeStatus(status);
  const isPart=kind==='conn';
  const cacheKey=(isPart?'part:':'')+s;
  let options=STATUS_OPTIONS_CACHE[cacheKey];
  if(!options){
    const values=isPart?PART_STATUS_VALUES:STATUS_VALUES;
    options=values.map(v=>`<option value="${v}"${v===s?' selected':''}>${statusLabel(v)}</option>`).join('');
    STATUS_OPTIONS_CACHE[cacheKey]=options;
  }
  // Il menu a discesa personalizzato si apre con delega globale (vedi in fondo
  // al file): niente involucro, freccia e pulsante trasparente per ogni select.
  return `<select class="status-select status-${s}" data-select-shell="1" aria-haspopup="listbox" aria-expanded="false" onclick="event.stopPropagation()" onchange="event.stopPropagation();setStatusFromSelect('${kind}','${id}',this.value)" title="${titlePrefix||'Cambia stato'}: ${statusLabel(s)}">${options}</select>`;
}
// Segnare "Fatto" completa una volta i discendenti ancora aperti; dopo,
// ognuno resta libero di tornare a "Da fare" o "In corso".
function completeDescendants(pg, kind, id){
  if(!pg) return;
  const lookup=buildConnectionLookup(pg);
  const mark=ent=>{ if(ent && !isObligationLevel(ent) && !isObligationBox(ent) && normalizeStatus(ent.status)!=='failed') ent.status='done'; };
  const markPart=part=>{
    if(!part || normalizeStatus(part.status)==='failed' || normalizeStatus(part.status)==='cancelled') return;
    setPartStatusWithPassThrough(pg, part, 'done', lookup);
  };
  const byTarget=lookup.byTarget;
  const completeBoxParts=boxId=>{ (byTarget.get(boxId)||[]).forEach(markPart); };
  if(kind==='phase'){
    const ph=(pg.phases||[]).find(p=>p.id===id);
    if(!ph) return;
    (ph.levels||[]).forEach(lv=>{ mark(lv); (lv.boxes||[]).forEach(b=>{ mark(b); completeBoxParts(b.id); }); });
  }else if(kind==='level'){
    let lv=null;
    (pg.phases||[]).forEach(ph=>{ const found=(ph.levels||[]).find(l=>l.id===id); if(found) lv=found; });
    if(!lv) return;
    (lv.boxes||[]).forEach(b=>{ mark(b); completeBoxParts(b.id); });
  }else if(kind==='box'){
    completeBoxParts(id);
  }
}
// Toglie delle parti e, a catena, tutte le parti che partivano fisicamente
// da esse. Riallinea anche srcSpaceIndex delle parti rimaste, così le strade
// non finiscono mai collegate alla parte sbagliata (per esempio attraverso
// un'obbligazione).
function removePartsWithLinks(pg, initialIds){
  if(!pg || !Array.isArray(pg.connections)) return false;
  const remove=new Set(initialIds||[]);
  if(!remove.size) return false;
  const lookup=buildConnectionLookup(pg);
  const childMap=new Map();
  (pg.connections||[]).forEach(c=>{
    const parts=lookup.sortedByTarget.get(c.srcBoxId)||[];
    if(!parts.length) return;
    const src=parts[(Number(c.srcSpaceIndex)||0)%parts.length];
    if(!src) return;
    let arr=childMap.get(src.id);
    if(!arr){ arr=[]; childMap.set(src.id,arr); }
    arr.push(c);
  });
  const queue=[...remove];
  while(queue.length){
    const id=queue.shift();
    (childMap.get(id)||[]).forEach(c=>{
      if(remove.has(c.id)) return;
      remove.add(c.id);
      queue.push(c.id);
    });
  }
  const newIndexByBox=new Map();
  lookup.sortedByTarget.forEach((parts,bid)=>{
    const map=new Map();
    let n=0;
    parts.forEach(p=>{ if(!remove.has(p.id)) map.set(p.id,n++); });
    newIndexByBox.set(bid,map);
  });
  let removedAny=false;
  const kept=[];
  (pg.connections||[]).forEach(c=>{
    if(remove.has(c.id)){ removedAny=true; return; }
    const oldParts=lookup.sortedByTarget.get(c.srcBoxId)||[];
    if(oldParts.length){
      const oldSrc=oldParts[(Number(c.srcSpaceIndex)||0)%oldParts.length];
      const nextIdx=oldSrc ? (newIndexByBox.get(c.srcBoxId)||new Map()).get(oldSrc.id) : undefined;
      if(nextIdx===undefined){ removedAny=true; return; }
      if(c.srcSpaceIndex!==nextIdx) c.srcSpaceIndex=nextIdx;
    }
    kept.push(c);
  });
  if(removedAny) pg.connections=kept;
  return removedAny;
}
// L'annullamento scende a valle: ogni parte collegata a una parte annullata
// diventa annullata, anche attraverso le obbligazioni.
function cascadeCancelledParts(pg){
  if(!pg || !Array.isArray(pg.connections)) return false;
  const lookup=buildConnectionLookup(pg);
  const children=new Map();
  const addChild=(key,c)=>{
    let arr=children.get(key);
    if(!arr){ arr=[]; children.set(key,arr); }
    if(!arr.includes(c)) arr.push(c);
  };
  (pg.connections||[]).forEach(c=>{
    if(c.disconnected) return;
    const src=sourcePartFromLookup(lookup,c);
    if(src && src.id!==c.id) addChild(src.id,c);
    // Anche il collegamento fisico diretto, utile per i passaggi fittizi
    // dentro le obbligazioni.
    const parts=lookup.sortedByTarget.get(c.srcBoxId)||[];
    if(parts.length){
      const physical=parts[(Number(c.srcSpaceIndex)||0)%parts.length];
      if(physical && physical.id!==c.id) addChild(physical.id,c);
    }
  });
  const queue=[];
  (pg.connections||[]).forEach(c=>{ if(normalizeStatus(c.status)==='cancelled') queue.push(c); });
  const visited=new Set();
  const removeIds=new Set();
  let changed=false;
  while(queue.length){
    const cur=queue.shift();
    if(!cur || visited.has(cur.id)) continue;
    visited.add(cur.id);
    (children.get(cur.id)||[]).forEach(c=>{
      if(removeIds.has(c.id) || visited.has(c.id)) return;
      const st=normalizeStatus(c.status);
      if(st==='cancelled') return;
      // Diventa annullata solo se era gia' In corso o Fatto: le altre parti
      // collegate a una parte annullata non vengono create.
      if(st==='in-progress' || st==='done'){
        c.status='cancelled';
        changed=true;
        queue.push(c);
      }else{
        removeIds.add(c.id);
      }
    });
  }
  if(removeIds.size && removePartsWithLinks(pg, removeIds)) changed=true;
  return changed;
}
// Il fallimento scende lungo la gerarchia: se il padre è fallito, tutte le
// parti sotto sono fallite. Le parti che erano Fatte (o già Annullate)
// diventano invece Annullate e restano nella catena delle strade. "Fatto"
// non blocca i discendenti.
function enforceStatusConstraints(pg){
  if(!pg||!Array.isArray(pg.phases)||!Array.isArray(pg.connections)) return false;
  let changed=false;
  const force=(ent,status)=>{
    if(!ent || isObligationLevel(ent) || isObligationBox(ent)) return;
    const current=normalizeStatus(ent.status);
    if(ent.status!==current){ ent.status=current; changed=true; }
    if(status && ent.status!==status){ ent.status=status; changed=true; }
  };
  // Un padre fallito fa fallire tutti i discendenti; "Fatto" non li forza.
  const forceFromParent=(ent,parentStatus)=>{
    if(ent && parentStatus==='failed') force(ent,'failed');
  };
  const forcePartFromParent=(c,parentStatus)=>{
    if(!c || parentStatus!=='failed') return;
    if(ghostNow.has(c.id)) return;
    const current=normalizeStatus(c.status);
    if(current==='done' || current==='cancelled') force(c,'cancelled');
    else force(c,'failed');
  };
  const lookup=buildConnectionLookup(pg);
  const byTarget=lookup.byTarget;
  // Le parti fantasma restano fantasma anche dentro una modifica fallita:
  // diventano fallite solo quando si attivano (la parte a monte si avvia).
  const ghostNow=ghostPartState(pg, lookup).ghost;
  pg.phases.forEach(ph=>{
    force(ph);
    (ph.levels||[]).forEach(lv=>{
      if(isObligationLevel(lv)){
        (lv.boxes||[]).forEach(b=>{ (byTarget.get(b.id)||[]).forEach(c=>force(c)); });
        return;
      }
      force(lv);
      forceFromParent(lv,ph.status);
      (lv.boxes||[]).forEach(b=>{
        force(b);
        forceFromParent(b,lv.status);
        (byTarget.get(b.id)||[]).forEach(c=>{
          force(c);
          forcePartFromParent(c,b.status);
        });
      });
    });
  });
  pg.connections.forEach(c=>force(c));
  if(cascadeCancelledParts(pg)) changed=true;
  return changed;
}
function sourcePartOf(pg, part, lookup, depth){
  if(!part) return null;
  if(lookup && lookup.sortedByTarget) return sourcePartFromLookup(lookup, part);
  const parts=boxSpaces(pg, part.srcBoxId);
  if(!parts.length) return null;
  const srcPart=parts[(Number(part.srcSpaceIndex)||0)%parts.length]||null;
  if(!srcPart) return null;
  const srcInfo=buildBoxIndex(pg).get(part.srcBoxId);
  if(srcInfo && isObligationBox(srcInfo.box)){
    if((depth||0)>=20) return null;
    return sourcePartOf(pg, srcPart, null, (depth||0)+1);
  }
  return srcPart;
}
// ===== PARTI FANTASMA =====
// Una parte e' fantasma quando la parte che la precede e' "Da fare".
// E' quasi trasparente e non ha priorita' ne' punteggio. Finche' resta
// fantasma non crea collegamenti ne' parti a destra: tutte le parti che
// derivano da essa sono nascoste e ricompaiono quando la parte fantasma
// si attiva (cioe' quando la parte a monte passa a "In corso" o "Fatto").
function ghostPartState(pg, lookup){
  const ghost=new Set(), hidden=new Set();
  if(!pg || !Array.isArray(pg.connections)) return {ghost,hidden};
  const lk=lookup||buildConnectionLookup(pg);
  const memo=new Map();
  const stateOf=c=>{
    if(!c) return 'normal';
    if(memo.has(c.id)) return memo.get(c.id);
    memo.set(c.id,'normal');
    let st='normal';
    // Una parte annullata resta visibile e continua la catena: non diventa
    // mai fantasma o nascosta.
    if(normalizeStatus(c.status)==='cancelled'){ memo.set(c.id,st); return st; }
    const srcInfo=lk.index?lk.index.get(c.srcBoxId):null;
    const src=sourcePartFromLookup(lk,c);
    const srcCancelled=!!(src && normalizeStatus(src.status)==='cancelled');
    if(srcInfo && !isObligationBox(srcInfo.box) && normalizeStatus(srcInfo.box.status)==='failed' && !srcCancelled){
      st='hidden';
    }else if(src && src.id!==c.id){
      const srcState=stateOf(src);
      if(srcState==='ghost' || srcState==='hidden') st='hidden';
      else if(normalizeStatus(src.status)==='failed') st='hidden';
      else if(normalizeStatus(src.status)==='todo') st='ghost';
    }
    memo.set(c.id,st);
    return st;
  };
  pg.connections.forEach(c=>{
    if(c.disconnected) return;
    const st=stateOf(c);
    if(st==='ghost') ghost.add(c.id);
    else if(st==='hidden') hidden.add(c.id);
  });
  return {ghost,hidden};
}
function ghostPartIds(pg, lookup){ return ghostPartState(pg, lookup).ghost; }
function inactivePartIds(pg, lookup){ const s=ghostPartState(pg, lookup); const out=new Set(); s.ghost.forEach(id=>out.add(id)); s.hidden.forEach(id=>out.add(id)); return out; }
// Una parte fallita non si collega piu alle parti delle zone successive
function applySpaceFailureCascade(pg, part){
  pruneAndRebuild(pg);
}
function deleteLevel(pid,lid){
  const pg=getCurrentPage();
  const p=pg.phases.find(x=>x.id===pid);
  const phaseIdx=pg.phases.indexOf(p);
  if(!p || phaseIdx===0){ alert('Fase 0 immutabile'); return; }
  if(phaseIdx < pg.phases.length-1){ alert('Puoi eliminare zone solo dall\'ultima fase'); return; }
  const lv=p.levels.find(x=>x.id===lid);
  if(lv) removeConnectionsForBoxes(pg,lv.boxes);
  p.levels=p.levels.filter(x=>x.id!==lid);
  p.levels.forEach((level,index)=>{ level.name='Zona '+(index+1); });
  saveAppState();
  renderDiagram();
}
function deletePhase(pid){
  const pg=getCurrentPage();
  const index=pg.phases.findIndex(x=>x.id===pid);
  if(index===0){ alert('Fase 0 non eliminabile'); return; }
  if(pg.phases.length<=1){ alert('Almeno una fase'); return; }
  const ph=pg.phases[index];
  if(ph) removeConnectionsForBoxes(pg,ph.levels.flatMap(l=>l.boxes||[]));
  pg.phases=pg.phases.filter(x=>x.id!==pid);
  saveAppState();
  renderDiagram();
}
function updatePhaseName(pid,val){ const pg=getCurrentPage(); const ph=pg.phases.find(x=>x.id===pid); const phaseIdx=pg.phases.indexOf(ph); if(ph&&phaseIdx===pg.phases.length-1){ ph.name=val; saveAppState({skipPrepare:true}); } }
function updatePhaseColor(pid,col){ const pg=getCurrentPage(); const ph=pg.phases.find(x=>x.id===pid); const phaseIdx=pg.phases.indexOf(ph); if(ph&&phaseIdx===pg.phases.length-1){ ph.color=col; saveAppState({skipPrepare:true}); renderDiagram(); } }
function togglePhaseStatus(pid){ const pg=getCurrentPage(); const ph=pg.phases.find(x=>x.id===pid); if(!ph) return; const wasDone=normalizeStatus(ph.status)==='done'; ph.status=nextStatus(ph.status); if(ph.status==='done' && !wasDone) completeDescendants(pg,'phase',ph.id); enforceStatusConstraints(pg); saveAppState(); renderDiagram(); }
function cycleLevelStatus(pid,lid){ const pg=getCurrentPage(); const ph=pg.phases.find(x=>x.id===pid); const lv=ph&&ph.levels.find(l=>l.id===lid); if(!lv) return; const wasDone=normalizeStatus(lv.status)==='done'; lv.status=nextStatus(lv.status); if(lv.status==='done' && !wasDone) completeDescendants(pg,'level',lv.id); enforceStatusConstraints(pg); saveAppState(); renderDiagram(); }
function cycleBoxStatus(bid){
  const pg=getCurrentPage();
  for(const ph of pg.phases) for(const lv of ph.levels){
    const b=lv.boxes.find(x=>x.id===bid);
    if(b){
      const wasDone=normalizeStatus(b.status)==='done';
      b.status=nextStatus(b.status);
      if(b.status==='done' && !wasDone) completeDescendants(pg,'box',b.id);
      enforceStatusConstraints(pg); saveAppState(); renderDiagram(); return;
    }
  }
}
function cyclePartStatus(cid){
  const pg=getCurrentPage(); const c=pg.connections.find(x=>x.id===cid);
  if(!c) return;
  const info=buildBoxIndex(pg).get(c.targetBoxId);
  const next=nextPartStatus(c.status);
  setPartStatusWithPassThrough(pg,c,next);
  if(next==='in-progress' && info && normalizeStatus(info.box.status)==='todo') info.box.status='in-progress';
  enforceStatusConstraints(pg); saveAppState(); renderDiagram();
}
function toggleColorMenu(pid){ document.getElementById('color-menu-'+pid)?.classList.toggle('hidden'); }
function spaceTableRowMarkup(cn,tv,idx){ return `<div class="space-table-row"><span class="space-table-name" title="${escapeHtml(tv.name)}">${escapeHtml(tv.name)}:</span><input type="text" class="space-table-value-input" value="${escapeHtml(tv.value)}" title="${escapeHtml(tv.value)}" oninput="updateTableFieldDirect('${cn.id}',${idx},'value',this.value)" onchange="flushTableFieldSave()" onclick="event.stopPropagation()"></div>`; }
function toggleSpaceTable(btn,id){
  const el=document.getElementById(id); if(!el||!btn) return;
  const nowHidden=el.classList.toggle('hidden');
  const card=btn.closest('.space-card');
  if(!nowHidden && !el.childElementCount){
    // Le righe oltre le prime due si creano solo quando servono: meno nodi
    // e layout piu' leggero per ogni parte del diagramma.
    const cid=card ? card.dataset.connId : '';
    const pg=getCurrentPage();
    const cn=cid && pg ? (pg.connections||[]).find(c=>c.id===cid) : null;
    if(cn && cn.tableValues && cn.tableValues.length>2){
      el.innerHTML=cn.tableValues.slice(2).map((tv,i)=>spaceTableRowMarkup(cn,tv,i+2)).join('');
    }
  }
  btn.textContent=nowHidden?'Mostra altro':'Nascondi';
  btn.classList.toggle('expanded',!nowHidden);
  // La scheda e' cambiata fuori dal render: la firma va riallineata.
  if(card) card.__renderSig=card.outerHTML;
}

// ===== MOTIVO FALLIMENTO =====
// Quando una modifica o una parte viene segnata come fallita si apre uno
// spazio dedicato per spiegarne il motivo. Il motivo resta salvato con la
// modifica/parte e viene mostrato sulla scheda del diagramma.
let failReasonTarget = null;

function findFailEntity(kind, id) {
  const pg = getCurrentPage();
  if (!pg) return null;
  if (kind === 'box') {
    for (const ph of pg.phases || []) for (const lv of ph.levels || []) {
      const b = (lv.boxes || []).find(x => x.id === id);
      if (b) return b;
    }
    return null;
  }
  return (pg.connections || []).find(c => c.id === id) || null;
}

function openFailReasonModal(kind, id) {
  const ent = findFailEntity(kind, id);
  if (!ent) return;
  failReasonTarget = { kind, id };
  const ctx = document.getElementById('failReasonContext');
  if (ctx) {
    ctx.textContent = kind === 'box'
      ? 'Modifica fallita: ' + (ent.title || 'senza titolo')
      : 'Parte fallita: ' + (ent.file || 'script.py') + ' → ' + findBoxTitle(ent.targetBoxId);
  }
  const txt = document.getElementById('failReasonText');
  if (txt) txt.value = ent.failReason || '';
  const m = document.getElementById('failReasonModal');
  if (!m) return;
  m.classList.remove('hidden');
  m.classList.add('open');
  if (txt) setTimeout(() => { try { txt.focus(); } catch (e) {} }, 80);
}

function closeFailReasonModal() {
  const m = document.getElementById('failReasonModal');
  if (!m) return;
  m.classList.remove('open');
  setTimeout(() => m.classList.add('hidden'), 200);
}

function cancelFailReason() {
  failReasonTarget = null;
  closeFailReasonModal();
}

function toggleFailReasonField(groupId, show) {
  const el = document.getElementById(groupId);
  if (el) el.classList.toggle('hidden', !show);
}

// Le parti della modifica fallita ereditano il motivo, se non ne hanno uno.
function propagateFailReasonToParts(pg, boxId, reason) {
  if (!pg || !reason) return;
  (pg.connections || []).forEach(c => {
    if (c.targetBoxId === boxId && normalizeStatus(c.status)==='failed' && !c.failReason) c.failReason = reason;
  });
}

function saveFailReason(e) {
  e.preventDefault();
  const target = failReasonTarget;
  failReasonTarget = null;
  if (target) {
    const ent = findFailEntity(target.kind, target.id);
    const txt = document.getElementById('failReasonText');
    if (ent && txt) {
      ent.failReason = txt.value.trim();
      if (target.kind === 'box') propagateFailReasonToParts(getCurrentPage(), target.id, ent.failReason);
    }
    saveAppState();
    renderDiagram();
  }
  closeFailReasonModal();
}

// ===== BOX DETAIL MODAL =====
function openBoxTitleModal(bid){
  const pg=getCurrentPage();
  const info=buildBoxIndex(pg).get(bid);
  if(!info) return;
  const box=info.box;
  const st=normalizeStatus(box.status);
  document.getElementById('editBoxId').value=bid;
  document.getElementById('editBoxTitle').value=box.title||'';
  document.getElementById('editBoxDesc').value=box.description||'';
  document.getElementById('editBoxPriority').value=st==='failed'?'Fallita · nessuna priorità':(box.priority!=null?'P'+box.priority:'—');
  document.getElementById('editBoxFailReason').value=box.failReason||'';
  const boxStatusSelect=document.getElementById('editBoxStatus');
  boxStatusSelect.value=st;
  toggleFailReasonField('editBoxFailReasonGroup',st==='failed');
  const m=document.getElementById('boxModal'); m.classList.remove('hidden'); m.classList.add('open');
}
function closeBoxModal(){ const m=document.getElementById('boxModal'); m.classList.remove('open'); setTimeout(()=>{ m.classList.add('hidden'); }, 200); }
function saveBoxTitle(e){
  e.preventDefault();
  const pg=getCurrentPage();
  const boxId=document.getElementById('editBoxId').value;
  const newTitle=document.getElementById('editBoxTitle').value;
  const newDescription=document.getElementById('editBoxDesc').value;
  const reasonEl=document.getElementById('editBoxFailReason');
  const failReason=reasonEl?reasonEl.value.trim():'';
  const statusEl=document.getElementById('editBoxStatus');
  const newStatus=normalizeStatus(statusEl?statusEl.value:'todo');
  let box=null, wasFailed=false;
  for(const ph of pg.phases){
    for(const lv of ph.levels){
      const candidate=lv.boxes.find(x=>x.id===boxId);
      if(!candidate) continue;
      wasFailed=normalizeStatus(candidate.status)==='failed';
      const wasDone=normalizeStatus(candidate.status)==='done';
      candidate.title=newTitle;
      candidate.description=newDescription;
      candidate.status=newStatus;
      candidate.failReason=failReason;
      box=candidate;
      if(newStatus==='done' && !wasDone) completeDescendants(pg,'box',box.id);
      break;
    }
    if(box) break;
  }
  enforceStatusConstraints(pg);
  closeBoxModal();
  saveAppState();
  renderDiagram();
  if(box && newStatus==='failed' && !wasFailed){
    propagateFailReasonToParts(pg,box.id,box.failReason);
    setTimeout(()=>openFailReasonModal('box',box.id),240);
  }
}

// ===== SPACE MODAL =====
function openSpaceModal(cid){
  const pg=getCurrentPage();
  const c=pg.connections.find(x=>x.id===cid);
  if(!c) return;
  const info=buildBoxIndex(pg).get(c.targetBoxId);
  const st=normalizeStatus(c.status);
  const ghost=ghostPartIds(pg).has(cid);
  document.getElementById('spaceConnId').value=cid;
  document.getElementById('spaceFile').value=c.file||'';
  updateSpaceFileUi(c);
  if(ghost){
    const hint=document.getElementById('spaceFileHint');
    if(hint) hint.textContent='Parte fantasma: si attiva quando la parte precedente passa a In corso o Fatto. Finché è fantasma non ha stato, priorità né punteggio.';
  }
  const spaceScoreInput=document.getElementById('spaceScore');
  const scoreLocked=st==='failed'||ghost;
  spaceScoreInput.value=scoreLocked?'':normalizePartScore(c.score);
  toggleSpaceScoreField(scoreLocked);
  document.getElementById('spaceNotes').value=c.notes||'';
  document.getElementById('spaceFailReason').value=c.failReason||'';
  const spaceStatusSelect=document.getElementById('spaceStatus');
  spaceStatusSelect.value=st;
  spaceStatusSelect.disabled=ghost;
  toggleFailReasonField('spaceFailReasonGroup',st==='failed');
  document.getElementById('spaceModalSrc').textContent=findBoxTitle(c.srcBoxId);
  document.getElementById('spaceModalTarget').textContent=findBoxTitle(c.targetBoxId);
  closeBaricentroViewer();
  switchSpaceModalTab('details');
  renderSpaceBaricentroInfo(c);
  baricentroSyncNow();
  // I nomi sono globali e possono essere aggiunti, rimossi o riordinati:
  // mostra sempre quelli correnti e conserva i valori per posizione.
  const globalNames=getGlobalNames();
  const previousValues=Array.isArray(c.tableValues)?c.tableValues:[];
  c.tableValues=globalNames.map((name,i)=>({name,value:previousValues[i]&&previousValues[i].value!=null?String(previousValues[i].value):''}));
  const cont=document.getElementById('tableInputs'); cont.innerHTML=''; c.tableValues.forEach((tv,i)=>{ cont.innerHTML+=`<div class="table-input-row"><span class="table-input-index">${i+1}</span><input type="text" value="${escapeHtml(tv.name)}" placeholder="Nome ${i+1}" onchange="updateTableField('${cid}',${i},'name',this.value)" class="input"><input type="text" value="${escapeHtml(tv.value)}" placeholder="Valore ${i+1}" onchange="updateTableField('${cid}',${i},'value',this.value)" class="input"></div>`; }); const m=document.getElementById('spaceModal'); m.classList.remove('hidden'); m.classList.add('open'); }
function updateSpaceFileUi(c){
  const manual=!!(c && c.fileManual===true);
  const pass=c ? isPassThroughPart(getCurrentPage(),c) : false;
  const hint=document.getElementById('spaceFileHint');
  if(hint) hint.textContent=pass
    ? (manual
      ? 'Parte di passaggio di una zona a modifica singola: nome scelto a mano; stato e priorità seguono la parte precedente.'
      : 'Parte di passaggio di una zona a modifica singola: nome, stato e priorità seguono automaticamente la parte precedente.')
    : (manual
      ? 'Nome scelto a mano: le parti create a valle partiranno da questo nome. Usa "Automatico" per ripristinare il nome derivato.'
      : 'Automatico: deriva dal nome file della parte precedente collegata e si blocca quando la parte passa a In corso, Fatto, Fallito o Annullato. Due parti non possono avere lo stesso nome.');
  const btn=document.getElementById('spaceFileAutoBtn');
  if(btn){ btn.disabled=!manual; btn.title=manual?'Riporta il nome a quello automatico':'Il nome è già automatico'; }
}
// Torna dal nome scelto a mano a quello calcolato dalla parte a monte.
function resetPartFileNameToAuto(cid){
  const pg=getCurrentPage();
  const id=cid || (document.getElementById('spaceConnId')||{}).value;
  const c=(pg.connections||[]).find(x=>x.id===id);
  if(!c) return;
  if(c.fileManual!==true && c.manualFile==null){
    showToast('Il nome è già automatico','info');
    return;
  }
  c.fileManual=false;
  delete c.manualFile;
  // Il nome torna a seguire la parte a monte, anche se prima era bloccato.
  c.fileLocked=false;
  delete c.lockedFile;
  c.file='';
  ensurePartFileNames();
  saveAppState();
  renderDiagram();
  const fileEl=document.getElementById('spaceFile');
  if(fileEl) fileEl.value=c.file||'';
  updateSpaceFileUi(c);
  showToast('Nome automatico: '+(c.file||'—'),'success');
}
function toggleSpaceScoreField(locked){
  const el=document.getElementById('spaceScore');
  if(!el) return;
  el.disabled=!!locked;
  if(locked) el.value='';
  el.title=locked?'Le parti fallite non hanno punteggio':'Punteggio da 0 a 100';
}
// Punteggio modificabile direttamente dalla scheda della parte: si clicca
// sul valore, si scrive e si conferma con Invio (Esc annulla).
function editPartScore(el,cid){
  const pg=getCurrentPage();
  const c=pg&&(pg.connections||[]).find(x=>x.id===cid);
  if(!c||!el||el.dataset.editing==='1') return;
  if(normalizeStatus(c.status)==='failed'){
    showToast('Le parti fallite non hanno punteggio','info');
    return;
  }
  if(ghostPartIds(pg).has(cid)){
    showToast('Le parti fantasma non hanno punteggio','info');
    return;
  }
  el.dataset.editing='1';
  const input=document.createElement('input');
  input.type='number';
  input.min='0';
  input.max=String(PRIORITY_SCORE_MAX);
  input.step='1';
  input.inputMode='numeric';
  input.className='space-score-input';
  input.value=String(normalizePartScore(c.score));
  input.title='Punteggio da 0 a 100 · Invio per salvare, Esc per annullare';
  input.setAttribute('aria-label','Punteggio della parte');
  let cancelled=false;
  input.addEventListener('click',e=>e.stopPropagation());
  input.addEventListener('pointerdown',e=>e.stopPropagation());
  input.addEventListener('keydown',e=>{
    e.stopPropagation();
    if(e.key==='Enter'){ e.preventDefault(); input.blur(); }
    else if(e.key==='Escape'){ cancelled=true; input.blur(); }
  });
  input.addEventListener('blur',()=>{
    if(cancelled){ renderDiagram(); return; }
    const raw=String(input.value).trim();
    if(raw===''){
      c.score=0;
    } else {
      const n=Number(raw);
      if(!Number.isFinite(n)||n<0||n>PRIORITY_SCORE_MAX){
        showToast('Il punteggio deve essere un numero tra 0 e 100','error');
        renderDiagram();
        return;
      }
      c.score=normalizePartScore(n);
    }
    saveAppState();
    renderDiagram();
  });
  // La scheda viene modificata a mano (input al posto del punteggio):
  // la firma va invalidata, così il prossimo render la rimette a posto.
  const scoreCard=el.closest('.space-card');
  if(scoreCard) scoreCard.__renderSig=undefined;
  el.replaceWith(input);
  input.focus();
  input.select();
}
function closeSpaceModal(){ closeBaricentroViewer(); const m=document.getElementById('spaceModal'); m.classList.remove('open'); setTimeout(()=>{ m.classList.add('hidden'); }, 200); }
function updateTableField(cid,i,field,val){
  const c=getCurrentPage().connections.find(x=>x.id===cid);
  if(!c||!c.tableValues[i]) return;
  if(field==='name'){
    // Il nome del parametro e' globale: rinominalo subito in tutte le parti.
    renameParamEverywhere(i,val);
    const rows=document.querySelectorAll('#tableInputs .table-input-row');
    if(rows[i]){
      const input=rows[i].querySelector('input');
      if(input) input.value=appState.tableParamNames[i];
    }
    return;
  }
  c.tableValues[i][field]=val;
}
let tableFieldSaveTimer=null;
function saveTableFieldNow(){
  try{ editHistoryActionOverride='updateTableFieldDirect'; saveAppState({skipPrepare:true}); }
  finally{ editHistoryActionOverride=null; }
}
function flushTableFieldSave(){
  if(tableFieldSaveTimer){ clearTimeout(tableFieldSaveTimer); tableFieldSaveTimer=null; }
  saveTableFieldNow();
  flushLocalPersist();
}
function updateTableFieldDirect(cid,i,field,val){
  const c=getCurrentPage().connections.find(x=>x.id===cid);
  if(!c||!c.tableValues[i]) return;
  c.tableValues[i][field]=val;
  if(tableFieldSaveTimer) clearTimeout(tableFieldSaveTimer);
  tableFieldSaveTimer=setTimeout(()=>{
    tableFieldSaveTimer=null;
    saveTableFieldNow();
    flushLocalPersist();
  },300);
}
function saveSpaceForm(e){
  e.preventDefault();
  const cid=document.getElementById('spaceConnId').value;
  const pg=getCurrentPage();
  const c=pg.connections.find(x=>x.id===cid);
  if(!c) return;
  const wasFailed=normalizeStatus(c.status)==='failed';
  const ghost=ghostPartIds(pg).has(c.id);
  const spaceStatusEl=document.getElementById('spaceStatus');
  const nextStatus=ghost?normalizeStatus(c.status):(spaceStatusEl?normalizeStatus(spaceStatusEl.value):normalizeStatus(c.status));
  const spaceScoreEl=document.getElementById('spaceScore');
  let nextScore=ghost?c.score:null;
  if(!ghost && nextStatus!=='failed'){
    const raw=spaceScoreEl?String(spaceScoreEl.value).trim():'';
    const n=Number(raw);
    if(raw!=='' && (!Number.isFinite(n)||n<0||n>PRIORITY_SCORE_MAX)){
      showToast('Il punteggio deve essere un numero tra 0 e 100','error');
      if(spaceScoreEl) spaceScoreEl.focus();
      return;
    }
    nextScore=normalizePartScore(n);
  }
  const spaceReasonEl=document.getElementById('spaceFailReason');
  if(spaceReasonEl) c.failReason=spaceReasonEl.value.trim();
  // Nome file: se è diverso da quello attuale diventa un nome scelto a mano
  // (un campo vuoto riporta al nome automatico).
  const spaceFileEl=document.getElementById('spaceFile');
  const nextFile=cleanPartFileName(spaceFileEl?spaceFileEl.value:'');
  if(!nextFile){
    if(c.fileManual===true){ c.fileManual=false; delete c.manualFile; }
  } else if(nextFile!==cleanPartFileName(c.file)){
    const clash=(pg.connections||[]).some(o=>o.id!==c.id && cleanPartFileName(o.file).toLowerCase()===nextFile.toLowerCase() && !samePartNameAllowed(pg,o,c));
    if(clash){
      showToast('Nome file già usato da un\'altra parte','error');
      if(spaceFileEl) spaceFileEl.focus();
      return;
    }
    c.fileManual=true;
    c.manualFile=nextFile;
    c.file=nextFile;
    c.fileLocked=false;
    delete c.lockedFile;
  }
  if(spaceStatusEl && !ghost) setPartStatusWithPassThrough(pg,c,nextStatus);
  if(!ghost) c.score=nextScore;
  c.notes=document.getElementById('spaceNotes').value;
  enforceStatusConstraints(pg);
  if(wasFailed!==(c.status==='failed')) applySpaceFailureCascade(pg, c);
  closeSpaceModal(); saveAppState(); renderDiagram();
  if(!wasFailed && c.status==='failed'){ setTimeout(()=>openFailReasonModal('part', c.id), 240); }
}
function toggleConnectionState(cid){ const c=getCurrentPage().connections.find(x=>x.id===cid); if(c){ c.disconnected=!c.disconnected; saveAppState(); renderDiagram(); } }
function cycleBoxPriority(bid){ const pg=getCurrentPage(); for(const ph of pg.phases) for(const lv of ph.levels){ const b=lv.boxes.find(x=>x.id===bid); if(b){ const ord=['p1','p2','p3','p4','failed']; let i=ord.indexOf(b.priority||'p1'); i=(i+1)%5; b.priority=ord[i]; saveAppState(); renderDiagram(); if(ord[i]==='failed') setTimeout(()=>openFailReasonModal('box', bid), 120); return; } } }
function toggleConnFailed(cid){ const pg=getCurrentPage(); const c=pg.connections.find(x=>x.id===cid); if(c){ c.failed=!c.failed; const nowFailed=!!c.failed; saveAppState(); const el=document.getElementById('space-'+cid); if(el){ el.classList.add('failed-part'); setTimeout(()=>el.classList.remove('failed-part'),600); } renderDiagram(); if(nowFailed) setTimeout(()=>openFailReasonModal('part', cid), 120); } }
let prioMenuAnchor = null;
function getPriorityLayer(){
  let layer=document.getElementById('prioMenuLayer');
  if(!layer){
    layer=document.createElement('div');
    layer.id='prioMenuLayer';
    layer.className='prio-menu-floating hidden';
    layer.setAttribute('role','menu');
    document.body.appendChild(layer);
  }
  return layer;
}
function closeAllPriorityMenus(){
  const layer=document.getElementById('prioMenuLayer');
  // Nessun menu aperto: niente scansioni di tutto il documento a ogni gesto.
  if(!prioMenuAnchor && (!layer || layer.classList.contains('hidden'))) return;
  if(layer){ layer.classList.add('hidden'); layer.innerHTML=''; }
  prioMenuAnchor=null;
  document.querySelectorAll('.prio-menu.open').forEach(m=>m.classList.remove('open','drop-up'));
  document.querySelectorAll('.menu-open').forEach(el=>el.classList.remove('menu-open'));
}
// Il menu viene mostrato in un layer fissato al body: non eredita l'opacita
// delle schede e non puo' finire dietro altri componenti, quindi resta
// sempre opaco e cliccabile.
function positionPriorityMenu(btn, layer){
  layer.style.left='0px';
  layer.style.top='0px';
  const r=btn.getBoundingClientRect();
  const w=layer.offsetWidth, h=layer.offsetHeight;
  let left=r.right-w;
  if(left<8) left=8;
  if(left+w>window.innerWidth-8) left=Math.max(8,window.innerWidth-w-8);
  let top=r.bottom+6;
  if(top+h>window.innerHeight-8) top=Math.max(8,r.top-h-6);
  layer.style.left=Math.round(left)+'px';
  layer.style.top=Math.round(top)+'px';
}
function openPriorityMenu(btn){
  const source=btn && btn.nextElementSibling;
  if(!source) return;
  const layer=getPriorityLayer();
  layer.innerHTML=source.innerHTML;
  layer.classList.remove('hidden');
  layer.style.visibility='hidden';
  prioMenuAnchor=btn;
  const card=btn.closest('.box-card, .space-card');
  if(card) card.classList.add('menu-open');
  positionPriorityMenu(btn, layer);
  layer.style.visibility='';
}
document.addEventListener('click', (ev)=>{
  if(ev.target.closest('#prioMenuLayer')) return;
  if(ev.target.closest('.prio-btn') || ev.target.closest('.prio-btn-small')) return;
  closeAllPriorityMenus();
});
document.addEventListener('keydown', (ev)=>{ if(ev.key==='Escape') closeAllPriorityMenus(); });
document.addEventListener('click', (ev)=>{ const d=document.getElementById('toolbarMore'); if(d && d.open && !d.contains(ev.target)) d.open=false; });
document.addEventListener('keydown', (ev)=>{ if(ev.key==='Escape'){ const d=document.getElementById('toolbarMore'); if(d) d.open=false; } });
window.addEventListener('resize', closeAllPriorityMenus);
function setBoxPriority(bid,p){
  const pg=getCurrentPage();
  for(const ph of pg.phases) for(const lv of ph.levels){
    const b=lv.boxes.find(x=>x.id===bid);
    if(b){
      b.priority=p;
      if(p==='failed'){
        setTimeout(()=>openFailReasonModal('box', bid), 120);
        pg.connections.forEach(c=>{
          if((c.srcBoxId===bid||c.targetBoxId===bid) && !c.failed){
            c.failed=true; c.priority='failed';
          }
        });
      }
      // CASCATA: le parti a valle senza una strada valida in ingresso non esistono
      pruneAndRebuild(pg);
      saveAppState();
      renderDiagram();
      closeAllPriorityMenus();
      return;
    }
  }
}
function setPartPriority(cid,p){
  const pg=getCurrentPage();
  const c=pg.connections.find(x=>x.id===cid);
  if(c){
    const wasFailed=c.failed;
    if(p==='failed'){ c.failed=true; c.priority='failed'; setTimeout(()=>openFailReasonModal('part', cid), 120); }
    else { c.failed=false; c.priority=p; }
    // CASCATA: una parte che resta senza una strada che arriva da sinistra
    // (perche' la parte a monte e' fallita) non deve esistere.
    if(wasFailed!==!!c.failed) applySpaceFailureCascade(pg, c);
    saveAppState();
    const el=document.getElementById('space-'+cid);
    if(el && p==='failed' && !wasFailed){ el.classList.add('failed-part'); setTimeout(()=>el.classList.remove('failed-part'),600); }
    renderDiagram();
  }
  closeAllPriorityMenus();
}

// ===== MANAGE CONNECTIONS MODAL =====
let activeBoxForConn=null;
function openManageConnModal(bid){
  activeBoxForConn=bid;
  const pg=getCurrentPage();
  const cont=document.getElementById('manageConnList'); cont.innerHTML='';
  const openModal=()=>{ const m=document.getElementById('manageConnModal'); m.classList.remove('hidden'); m.classList.add('open'); };
  let targetPhase=null, targetLevelIdx=-1;
  for(const ph of pg.phases){
    for(let i=0;i<ph.levels.length;i++){
      if(ph.levels[i].boxes.some(b=>b.id===bid)){ targetPhase=ph; targetLevelIdx=i; break; }
    }
    if(targetPhase) break;
  }
  if(!targetPhase){ cont.innerHTML='<p class="conn-message">Nessun zona trovato.</p>'; openModal(); return; }
  const targetPhaseIdx=pg.phases.findIndex(p=>p.id===targetPhase.id);
  const possibleSources=[];
  if(targetLevelIdx>0){
    (targetPhase.levels[targetLevelIdx-1].boxes||[]).forEach(pb=>possibleSources.push(pb));
  } else if(targetPhaseIdx>0){
    const prevPhase=pg.phases[targetPhaseIdx-1];
    if(prevPhase.levels && prevPhase.levels.length){
      (prevPhase.levels[prevPhase.levels.length-1].boxes||[]).forEach(pb=>possibleSources.push(pb));
    }
  }
  if(possibleSources.length===0){
    cont.innerHTML='<p class="conn-message">Nessun modifica nella zona precedente.</p>';
    openModal(); return;
  }
  possibleSources.forEach(pb=>{
    const outlets=boxOutletCount(pg, pb.id);
    const roads=pg.connections.filter(c=>c.srcBoxId===pb.id && c.targetBoxId===bid);
    const active=roads.filter(c=>!c.disconnected).length;
    const full=active>=outlets;
    const div=document.createElement('div');
    div.className='conn-source-item';
    div.innerHTML=`<div class="conn-indicator ${full?'active':''}"></div><div class="conn-source-main"><span class="conn-title">${escapeHtml(pb.title)}</span><span class="conn-meta">${active}/${outlets} parti collegate</span></div><button onclick="toggleConnectionFromManager('${pb.id}','${bid}')" class="conn-toggle ${full?'disconnect':'connect'}">${full?'Scollega':'Collega'}</button>`;
    cont.appendChild(div);
  });
  openModal();
}
function closeManageConnModal(){ const m=document.getElementById('manageConnModal'); m.classList.remove('open'); setTimeout(()=>{ m.classList.add('hidden'); }, 200); }
function toggleConnectionFromManager(sid,tid){
  const pg=getCurrentPage();
  const srcBox=pg.phases.flatMap(p=>p.levels).flatMap(l=>l.boxes).find(b=>b.id===sid);
  const tgtBox=pg.phases.flatMap(p=>p.levels).flatMap(l=>l.boxes).find(b=>b.id===tid);
  if(!srcBox || !tgtBox){ alert('Modifiche non trovati'); return; }

  // Posizioni di sorgente e destinazione
  let srcPhaseIdx=-1, srcLevelIdx=-1, tgtPhaseIdx=-1, tgtLevelIdx=-1;
  for(let pi=0; pi<pg.phases.length; pi++){
    const ph=pg.phases[pi];
    for(let li=0; li<ph.levels.length; li++){
      if(ph.levels[li].boxes.some(b=>b.id===sid)){ srcPhaseIdx=pi; srcLevelIdx=li; }
      if(ph.levels[li].boxes.some(b=>b.id===tid)){ tgtPhaseIdx=pi; tgtLevelIdx=li; }
    }
  }

  if(tgtPhaseIdx===0){ alert('Non puoi collegare alla Fase 0'); return; }
  if(srcPhaseIdx===tgtPhaseIdx){
    if(tgtLevelIdx!==srcLevelIdx+1){
      alert('Le strade possono andare solo dalla zona N alla zona N+1: non si possono saltare zone');
      return;
    }
  } else {
    const srcLevelsCount=pg.phases[srcPhaseIdx].levels.length;
    if(srcPhaseIdx!==tgtPhaseIdx-1 || srcLevelIdx!==srcLevelsCount-1 || tgtLevelIdx!==0){
      alert('Le strade non possono saltare fasi o zone: solo dall\'ultimo zona della fase precedente al primo zona della fase successiva');
      return;
    }
  }

  // Collega o scollega TUTTI le parti (uscite) della modifica sorgente
  const outlets=boxOutletCount(pg, sid);
  const roads=pg.connections.filter(c=>c.srcBoxId===sid && c.targetBoxId===tid);
  const active=roads.filter(c=>!c.disconnected).length;
  if(active>=outlets){
    roads.forEach(c=>{ c.disconnected=true; });
  } else {
    for(let outlet=0; outlet<outlets; outlet++){
      const road=roads.find(c=>(c.srcSpaceIndex||0)===outlet);
      if(road){ road.disconnected=false; }
      else {
        pg.connections.push({
          id:uid('conn'), srcBoxId:sid, srcSpaceIndex:outlet, targetBoxId:tid,
          file:autoRoadFileName(srcBox,tgtBox), 
          score:0, notes:'', disconnected:false, status:'todo',
          tableValues:createDefaultTableValues(),
          _multiIndex:boxSpaceCount(pg,tid)
        });
      }
    }
  }
  saveAppState(); renderDiagram(); openManageConnModal(tid);
}

// ===== SETTINGS MODAL =====
function cleanAccessUserName(value){
  return String(value==null?'':value).trim().replace(/\s+/g,' ');
}
function adminAccessGuard(){
  if(isCurrentUserAdmin()) return true;
  showToast('Solo l\'amministratore può gestire gli utenti','error');
  return false;
}
function renderAccessUsersSettings(){
  const section=document.getElementById('accessUsersSettings');
  const list=document.getElementById('accessUsersList');
  if(!section||!list) return;
  const admin=isCurrentUserAdmin();
  section.classList.toggle('hidden',!admin);
  const prioritySection=document.getElementById('prioritySettings');
  if(prioritySection) prioritySection.classList.toggle('hidden',!admin);
  if(!admin){ list.innerHTML=''; return; }
  const users=getAccessUsers();
  list.innerHTML=users.map((user,index)=>`<div class="access-user-row">
    <span class="access-user-index">${index+1}</span>
    <input type="text" class="input" value="${escapeHtml(user.name)}" maxlength="40" autocomplete="off" aria-label="Nome utente ${index+1}" onchange="renameAccessUser('${user.id}',this.value)" onblur="renameAccessUser('${user.id}',this.value)" onkeydown="if(event.key==='Enter'){event.preventDefault();renameAccessUser('${user.id}',this.value);}">
    ${user.admin?'<span class="access-admin-badge" title="Amministratore">Admin</span>':''}
    <div class="access-user-actions">
      <button type="button" class="access-order-btn" onclick="moveAccessUser('${user.id}',-1)" ${index===0?'disabled':''} aria-label="Sposta su" title="Sposta su">↑</button>
      <button type="button" class="access-order-btn" onclick="moveAccessUser('${user.id}',1)" ${index===users.length-1?'disabled':''} aria-label="Sposta giù" title="Sposta giù">↓</button>
      <button type="button" class="access-remove-btn" onclick="removeAccessUser('${user.id}')" ${user.admin?'disabled':''} aria-label="Rimuovi utente" title="${user.admin?'L\'amministratore non può essere rimosso':'Rimuovi utente'}">✕</button>
    </div>
  </div>`).join('');
}
function addAccessUser(){
  if(!adminAccessGuard()) return;
  const input=document.getElementById('newAccessUserName');
  const name=cleanAccessUserName(input?input.value:'');
  if(!name){
    showToast('Inserisci il nome del nuovo utente','error');
    if(input) input.focus();
    return;
  }
  if(name.length>40){
    showToast('Il nome utente è troppo lungo (massimo 40 caratteri)','error');
    if(input) input.select();
    return;
  }
  const users=getAccessUsers();
  if(users.some(user=>user.name.toLowerCase()===name.toLowerCase())){
    showToast('Esiste già un utente con questo nome','error');
    if(input) input.select();
    return;
  }
  users.push({id:newAccessUserId(),name,admin:false});
  appState.accessUsers=users;
  saveAppState();
  if(input) input.value='';
  renderAccessUsersSettings();
  showToast('Utente aggiunto','success');
}
function renameAccessUser(id,name){
  if(!adminAccessGuard()){ renderAccessUsersSettings(); return; }
  const users=getAccessUsers();
  const user=users.find(item=>item.id===id);
  if(!user){ renderAccessUsersSettings(); return; }
  const nextName=cleanAccessUserName(name);
  if(!nextName || nextName.length>40){
    showToast('Il nome utente deve avere tra 1 e 40 caratteri','error');
    renderAccessUsersSettings();
    return;
  }
  if(users.some(item=>item.id!==id&&item.name.toLowerCase()===nextName.toLowerCase())){
    showToast('Esiste già un utente con questo nome','error');
    renderAccessUsersSettings();
    return;
  }
  if(user.name===nextName) return;
  user.name=nextName;
  if(getCurrentAccessUser()&&getCurrentAccessUser().id===user.id) updateCurrentUserStorage(user);
  saveAppState();
  if(supabaseClient) touchPresence();
  showToast('Utente aggiornato','success');
}
function moveAccessUser(id,delta){
  if(!adminAccessGuard()) return;
  const users=getAccessUsers();
  const index=users.findIndex(user=>user.id===id);
  const nextIndex=index+Number(delta);
  if(index<0 || nextIndex<0 || nextIndex>=users.length) return;
  const moved=users.splice(index,1)[0];
  users.splice(nextIndex,0,moved);
  appState.accessUsers=users;
  saveAppState();
  renderAccessUsersSettings();
}
function removeAccessUser(id){
  if(!adminAccessGuard()) return;
  const users=getAccessUsers();
  const user=users.find(item=>item.id===id);
  if(!user) return;
  if(user.admin){
    showToast('L\'amministratore non può essere rimosso','error');
    renderAccessUsersSettings();
    return;
  }
  if(!confirm('Rimuovere "'+user.name+'" dagli utenti autorizzati?')) return;
  appState.accessUsers=users.filter(item=>item.id!==id);
  saveAppState();
  renderAccessUsersSettings();
  showToast('Utente rimosso','success');
}
// Parametri globali: solo l'amministratore può aggiungerli, rimuoverli e
// riordinarli. Nomi e valori restano allineati in tutte le parti e vengono
// salvati subito (localStorage + Cloud).
function paramAdminGuard(){
  if(isCurrentUserAdmin()) return true;
  showToast('Solo l\'amministratore può gestire i parametri','error');
  return false;
}
function applyParamLayout(order,names){
  appState.tableParamNames=names;
  appState.pages.forEach(pg=>{
    if(!pg||!Array.isArray(pg.connections)) return;
    pg.connections.forEach(c=>{
      const old=Array.isArray(c.tableValues)?c.tableValues:[];
      c.tableValues=names.map((name,j)=>{
        const oldIndex=order[j];
        const src=oldIndex==null?null:old[oldIndex];
        return {name,value:src&&src.value!=null?String(src.value):''};
      });
    });
  });
  persistParamNamesToStorage(names);
  saveAppState();
  renderParamSettings();
  renderDiagram();
}
function addTableParam(){
  if(!paramAdminGuard()) return;
  const names=normalizeTableParamNames(appState.tableParamNames).slice();
  const index=names.length;
  const name=DEFAULT_TABLE_PARAM_NAMES[index] || ('Parametro ' + (index + 1));
  applyParamLayout(names.map((_,i)=>i).concat([null]),names.concat([name]));
  showToast('Parametro aggiunto: '+name,'success');
}
function removeTableParam(index){
  if(!paramAdminGuard()) return;
  const names=normalizeTableParamNames(appState.tableParamNames);
  if(index<0||index>=names.length) return;
  if(names.length<=1){ showToast('Deve restare almeno un parametro','error'); return; }
  if(!confirm('Rimuovere il parametro "'+names[index]+'" da tutte le parti? I valori salvati andranno persi.')) return;
  const order=names.map((_,i)=>i).filter(i=>i!==index);
  applyParamLayout(order,order.map(i=>names[i]));
  showToast('Parametro rimosso','success');
}
function moveTableParam(index,delta){
  if(!paramAdminGuard()) return;
  const names=normalizeTableParamNames(appState.tableParamNames);
  const next=index+Number(delta);
  if(index<0||index>=names.length||next<0||next>=names.length) return;
  const order=names.map((_,i)=>i);
  order.splice(next,0,order.splice(index,1)[0]);
  applyParamLayout(order,order.map(i=>names[i]));
}
function renderParamSettings(){
  const cont=document.getElementById('settingsParamInputs');
  if(!cont) return;
  const names=normalizeTableParamNames(appState.tableParamNames);
  appState.tableParamNames=names;
  const admin=isCurrentUserAdmin();
  cont.innerHTML=names.map((name,i)=>`<div class="settings-param-row${admin?' has-actions':''}"><span class="settings-param-index">${i+1}</span><input type="text" value="${escapeHtml(name)}" placeholder="Nome parametro ${i+1}" aria-label="Parametro ${i+1}" oninput="updateGlobalParamNameLive(${i},this.value)" onchange="updateGlobalParamName(${i},this.value)" class="input">${admin?`<div class="access-user-actions"><button type="button" class="access-order-btn" onclick="moveTableParam(${i},-1)" ${i===0?'disabled':''} aria-label="Sposta su" title="Sposta su">↑</button><button type="button" class="access-order-btn" onclick="moveTableParam(${i},1)" ${i===names.length-1?'disabled':''} aria-label="Sposta giù" title="Sposta giù">↓</button><button type="button" class="access-remove-btn" onclick="removeTableParam(${i})" ${names.length<=1?'disabled':''} aria-label="Rimuovi parametro" title="Rimuovi parametro">✕</button></div>`:''}</div>`).join('');
  if(admin) cont.insertAdjacentHTML('beforeend','<button type="button" class="btn btn-secondary btn-sm settings-param-add" onclick="addTableParam()">+ Aggiungi parametro</button>');
}
function openSettingsModal(){ ensureAccessUsers(); renderParamSettings(); renderAccessUsersSettings(); syncTestModeInputs(); const divInput=document.getElementById('priorityScoreDivisor'); if(divInput) divInput.value=getPriorityScoreDivisor(); const modal=document.getElementById('settingsModal'); modal.classList.remove('hidden'); modal.classList.add('open'); }
function closeSettingsModal(){ const modal=document.getElementById('settingsModal'); modal.classList.remove('open'); setTimeout(()=>{ modal.classList.add('hidden'); }, 200); }
function syncTestModeInputs(){
  const modeEl=document.getElementById('testModeToggle');
  const cloudEl=document.getElementById('testCloudToggle');
  const hint=document.getElementById('testModeHint');
  const local=isLocalHostOrigin();
  const mode=isTestModeEnabled();
  if(modeEl){ modeEl.checked=mode; modeEl.disabled=local; }
  if(cloudEl){ cloudEl.checked=isTestCloudSyncEnabled(); cloudEl.disabled=!mode; }
  if(hint){
    hint.textContent = local
      ? 'Su localhost o da file la modalità test è sempre attiva: il Cloud condiviso non viene mai contattato.'
      : (mode ? (isTestCloudSyncEnabled() ? 'Sincronizzazione attiva solo sulla riga di prova.' : 'Cloud disattivato: il diagramma resta solo su questo browser.') : 'Cloud condiviso attivo.');
  }
}
function restartCloudConnection(){
  teardownCloud();
  cloudGeneration++;
  if(supabaseClient){ try { supabaseClient.removeAllChannels(); } catch(e){} }
  supabaseClient=null; supabaseConfig=null;
  // Cambiando riga cloud si riparte dal documento di destinazione, senza
  // trascinare modifiche fatte su un'altra riga.
  localDocWasBlank=true;
  localCloudDirty=false;
  if(initSupabase()) connectCloud(true);
  else { setSyncStatus('local', isTestModeEnabled()?'Modalità test · Locale':'Locale'); updateCloudSaveNotice(); }
}
function updateGlobalParamName(i,v){ renameParamEverywhere(i,v); }
// Anteprima mentre si scrive: aggiorna subito tutti i nomi in memoria,
// il salvataggio avviene al blur/conferma.
function updateGlobalParamNameLive(i,v){
  // Mentre si scrive si conserva il testo esatto (spazi compresi): i nomi
  // vengono aggiornati subito in tutte le parti e salvati poco dopo.
  const names=normalizeTableParamNames(appState.tableParamNames).slice();
  if(i<0||i>=names.length) return;
  names[i]=v==null?'':String(v);
  appState.tableParamNames=names;
  appState.pages.forEach(pg=>{
    if(!pg||!Array.isArray(pg.connections)) return;
    pg.connections.forEach(c=>{
      const old=Array.isArray(c.tableValues)?c.tableValues:[];
      c.tableValues=names.map((name,idx)=>({
        name,
        value:old[idx]&&old[idx].value!=null?String(old[idx].value):''
      }));
    });
  });
  if(paramNameLiveTimer) clearTimeout(paramNameLiveTimer);
  paramNameLiveTimer=setTimeout(()=>{
    paramNameLiveTimer=null;
    try{
      persistParamNamesToStorage(appState.tableParamNames);
      editHistoryActionOverride='updateGlobalParamNameLive';
      try{ saveAppState({skipPrepare:true}); } finally{ editHistoryActionOverride=null; }
    }catch(e){}
  },350);
}
function saveSettings(e){
  e.preventDefault();
  const prevTarget=cloudDiagramId();
  const modeEl=document.getElementById('testModeToggle');
  const cloudEl=document.getElementById('testCloudToggle');
  try{
    if(modeEl && !modeEl.disabled){ if(modeEl.checked) localStorage.setItem(TEST_MODE_KEY,'1'); else localStorage.removeItem(TEST_MODE_KEY); }
    if(cloudEl){ if(cloudEl.checked && isTestModeEnabled()) localStorage.setItem(TEST_CLOUD_KEY,'1'); else localStorage.removeItem(TEST_CLOUD_KEY); }
  }catch(err){}
  const divInput=document.getElementById('priorityScoreDivisor');
  if(divInput && isCurrentUserAdmin()){
    const raw=String(divInput.value).trim();
    const div=Number(raw);
    if(raw==='' || !Number.isFinite(div) || div<1 || div>1000 || Math.round(div)!==div){
      showToast('Il divisore del punteggio deve essere un numero intero tra 1 e 1000','error');
      divInput.focus();
      return;
    }
    appState.priorityScoreDivisor=div;
  }
  alignParamNamesAcrossParts(appState);
  // Il divisore vale per tutte le pagine: ricalcola ogni priorità del diagramma.
  appState.pages.forEach(pg=>recalculatePriorities(pg));
  saveAppState();
  closeSettingsModal();
  renderDiagram();
  if(prevTarget!==cloudDiagramId()) restartCloudConnection();
  showToast('Impostazioni salvate: priorità ricalcolate in tutto il diagramma','success');
}
function resetSettingsToDefault(){
  if(isCurrentUserAdmin()){
    appState.priorityScoreDivisor=DEFAULT_PRIORITY_SCORE_DIVISOR;
    const divInput=document.getElementById('priorityScoreDivisor');
    if(divInput) divInput.value=DEFAULT_PRIORITY_SCORE_DIVISOR;
    appState.pages.forEach(pg=>recalculatePriorities(pg));
  }
  appState.tableParamNames=DEFAULT_TABLE_PARAM_NAMES.slice();
  alignParamNamesAcrossParts(appState);
  renderParamSettings();
  saveAppState();
  renderDiagram();
  showToast(isCurrentUserAdmin()?'Impostazioni ripristinate: nomi e priorità aggiornati':'Nomi parametri ripristinati in tutte le parti','info');
}

// ===== FUSION 360 BRIDGE =====
// Un solo file contiene diagramma e coordinate del cloud: l'add-in
// Cascade Bridge lo apre e puo' leggere/scrivere direttamente il documento.
function openFusionModal(){
  const m=document.getElementById('fusionModal');
  if(!m) return;
  const info=document.getElementById('fusionBridgeInfo');
  if(info){
    const parts=appState.pages.reduce((n,pg)=>n+((pg.connections||[]).filter(c=>!c.disconnected).length),0);
    const linked=appState.pages.reduce((n,pg)=>n+((pg.connections||[]).filter(c=>!c.disconnected && isPartFusionLinked(c)).length),0);
    info.textContent=appState.pages.length+' pagine · '+parts+' parti · '+getGlobalNames().length+' parametri globali · '+linked+' collegate a Fusion';
  }
  m.classList.remove('hidden'); m.classList.add('open');
}
function closeFusionModal(){
  const m=document.getElementById('fusionModal');
  if(!m) return;
  m.classList.remove('open');
  setTimeout(()=>m.classList.add('hidden'),200);
}
function exportFusionBridge(){
  const aligned=alignParamNamesAcrossParts(appState);
  if(aligned) saveAppState();
  const builtIn=getBuiltInSupabaseConfig();
  const storedUrl=(localStorage.getItem('supabase_url')||'').trim().replace(/\/+$/,'');
  const storedKey=(localStorage.getItem('supabase_key')||'').trim();
  const cfg=(builtIn.url&&builtIn.key)?builtIn:{url:builtIn.url||storedUrl,key:builtIn.key||storedKey};
  // Fusion vede solo il diagramma reale: le anteprime restano fuori dal ponte.
  const exportState=diagramForExport(appState);
  (exportState.pages||[]).forEach(pg=>{ if(pg) delete pg.previewPhases; });
  const payload={
    format:'cascade-fusion-bridge',
    version:1,
    app:'Diagramma Cascata',
    exportedAt:new Date().toISOString(),
    diagramId:CLOUD_DIAGRAM_ID,
    supabase:{url:cfg.url||'',anonKey:cfg.key||''},
    state:exportState
  };
  const data=JSON.stringify(payload,null,2);
  const a=document.createElement('a');
  a.href='data:application/json;charset=utf-8,'+encodeURIComponent(data);
  a.download='cascade_fusion_bridge.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast('Ponte Fusion 360 scaricato','success');
}

// ===== FUSION 360: DATI DELLE PARTI COLLEGATE =====
// L'add-in Cascade Bridge salva sulla parte il nome del documento Fusion,
// il suo identificativo, l'ora di aggiornamento e i dati letti dal modello
// (parametri, corpi, dimensioni, volume, massa). Il nome della parte e quello
// del file Fusion restano sincronizzati dall'add-in.
function parsePartFusionData(c){
  const raw=c && c.fusionData;
  if(!raw) return null;
  if(typeof raw==='object') return raw;
  try{ const d=JSON.parse(String(raw)); return d && typeof d==='object' ? d : null; }catch(e){ return null; }
}
function isPartFusionLinked(c){
  return !!(c && (c.fusionDocId || c.fusionName || c.fusionData));
}
// Due collegamenti puntano allo stesso file Fusion (per ID o, se vecchi, per nome).
function sameFusionLink(a,b){
  if(!a || !b) return false;
  const ad=String(a.fusionDocId||'').trim();
  const bd=String(b.fusionDocId||'').trim();
  if(ad && bd) return ad===bd;
  const an=String(a.fusionName||'').trim().toLowerCase();
  const bn=String(b.fusionName||'').trim().toLowerCase();
  return Boolean(an && bn && an===bn);
}
// Il dato Baricentro vale per questa parte solo se è stato pubblicato per lei.
function isBaricentroDataValid(c){
  const data=parseBaricentroData(c);
  if(!data) return false;
  const pid=String(c.baricentroPartId||'').trim();
  return !pid || pid===String(c.id||'').trim();
}
// Mappa delle copie di passaggio (zona a modifica singola): connId -> id sorgente.
function baricentroPassThroughSourceMap(pg){
  const map=new Map();
  if(!pg || !Array.isArray(pg.connections)) return map;
  const ctx=buildPartNameContext(pg, buildConnectionLookup(pg));
  pg.connections.forEach(c=>{
    if(!c || c.disconnected) return;
    if(!isPassThroughPart(pg,c,ctx)) return;
    const src=sourcePartFromPartsByBox(ctx.sourceByBox,c,ctx.boxIndex);
    if(src && src.id && src.id!==c.id) map.set(c.id,src.id);
  });
  return map;
}
function baricentroDataForConn(c, pg){
  const data=parseBaricentroData(c);
  if(!data) return null;
  const pid=String(c.baricentroPartId||'').trim();
  if(pid && pid!==String(c.id||'').trim()) return null;
  if(pg && Array.isArray(pg.connections)){
    let ptMap=null;
    try{ ptMap=baricentroPassThroughSourceMap(pg); }catch(e){ ptMap=null; }
    if(ptMap && ptMap.size){
      for(const pt of pg.connections){
        if(!pt || pt.id===c.id || ptMap.get(pt.id)!==c.id) continue;
        if(!parseBaricentroData(pt)) continue;
        const sameRow=pt.baricentroRowId && c.baricentroRowId && String(pt.baricentroRowId)===String(c.baricentroRowId);
        const sameUpd=pt.baricentroUpdatedAt && c.baricentroUpdatedAt && String(pt.baricentroUpdatedAt)===String(c.baricentroUpdatedAt);
        if(sameRow || sameUpd) return null;
      }
    }
  }
  return data;
}
function formatFusionMaybe(value,digits){
  const n=Number(value);
  if(!Number.isFinite(n)) return '';
  const d=digits==null?2:digits;
  if(d<=0) return String(Math.round(n));
  return String(Number(n.toFixed(d)));
}
function renderSpaceFusionInfo(c){
  const section=document.getElementById('spaceFusionSection');
  const box=document.getElementById('spaceFusionInfo');
  if(!box) return;
  const linked=isPartFusionLinked(c);
  if(section) section.classList.toggle('hidden',!linked);
  if(!linked){ box.innerHTML=''; return; }
  const d=parsePartFusionData(c)||{};
  const name=c.fusionName || d.document || '—';
  const updated=c.fusionUpdatedAt || d.updatedAt || '';
  const rows=[];
  rows.push(`<div class="fusion-part-row"><span>File Fusion</span><b>${escapeHtml(name)}</b></div>`);
  if(updated) rows.push(`<div class="fusion-part-row"><span>Ultimo aggiornamento</span><b>${escapeHtml(String(updated).replace('T',' ').replace('Z','').slice(0,19))}</b></div>`);
  if(d.bodies!=null || d.components!=null){
    const bits=[];
    if(d.bodies!=null) bits.push(escapeHtml(String(d.bodies))+' corpi');
    if(d.components!=null) bits.push(escapeHtml(String(d.components))+' componenti');
    rows.push(`<div class="fusion-part-row"><span>Contenuto</span><b>${bits.join(' · ')}</b></div>`);
  }
  if(d.bbox && typeof d.bbox==='object'){
    const dims=[d.bbox.x,d.bbox.y,d.bbox.z].map(v=>formatFusionMaybe(v,2));
    if(dims.every(v=>v!=='')) rows.push(`<div class="fusion-part-row"><span>Dimensioni</span><b>${escapeHtml(dims.join(' × '))} mm</b></div>`);
  }
  const phys=[];
  if(d.volume!=null) phys.push('volume '+formatFusionMaybe(d.volume,2)+' cm³');
  if(d.mass!=null) phys.push('massa '+formatFusionMaybe(d.mass,3)+' kg');
  if(d.area!=null) phys.push('area '+formatFusionMaybe(d.area,2)+' cm²');
  if(phys.length) rows.push(`<div class="fusion-part-row"><span>Proprietà</span><b>${escapeHtml(phys.join(' · '))}</b></div>`);
  if(Array.isArray(d.materials) && d.materials.length) rows.push(`<div class="fusion-part-row"><span>Materiali</span><b>${escapeHtml(d.materials.join(', '))}</b></div>`);
  const params=Array.isArray(d.parameters)?d.parameters:[];
  let paramsHtml='';
  if(params.length){
    paramsHtml='<div class="fusion-part-params"><div class="fusion-part-sub">Parametri Fusion</div>'+params.map(p=>{
      const val=[p.value,p.unit].filter(Boolean).join(' ');
      return `<div class="fusion-part-param"><span>${escapeHtml(p.name||'')}</span><b>${escapeHtml(val||'—')}</b></div>`;
    }).join('')+'</div>';
  }
  box.innerHTML=rows.join('')+paramsHtml+'<p class="form-section-text" style="margin:.4rem 0 0">Nome e dati sono sincronizzati dall\'add-in Cascade Bridge in Fusion 360.</p>';
}
function fusionDataCsvCell(value){
  const text=String(value==null?'':value);
  return /[";\r\n]/.test(text) ? '"'+text.replace(/"/g,'""')+'"' : text;
}
function exportFusionDataCsv(){
  const rows=[['Pagina','Fase','Zona','Modifica','Parte','File Fusion','Aggiornato','Corpi','Componenti','Volume (cm3)','Massa (kg)','Area (cm2)','X (mm)','Y (mm)','Z (mm)','Materiali','Parametri Fusion']];
  let linkedCount=0;
  (appState.pages||[]).forEach(pg=>{
    const index=buildBoxIndex(pg);
    (pg.connections||[]).forEach(c=>{
      if(c.disconnected || !isPartFusionLinked(c)) return;
      linkedCount++;
      const d=parsePartFusionData(c)||{};
      const t=index.get(c.targetBoxId)||{};
      const params=(Array.isArray(d.parameters)?d.parameters:[]).map(p=>{
        const val=[p.value,p.unit].filter(Boolean).join(' ');
        return (p.name||'')+(val?'='+val:'');
      }).join(' | ');
      rows.push([
        pg.name||'',
        (t.phase && t.phase.name) || '',
        (t.level && t.level.name) || '',
        (t.box && t.box.title) || '',
        c.file||'',
        c.fusionName || d.document || '',
        c.fusionUpdatedAt || d.updatedAt || '',
        d.bodies!=null?d.bodies:'',
        d.components!=null?d.components:'',
        d.volume!=null?formatFusionMaybe(d.volume,3):'',
        d.mass!=null?formatFusionMaybe(d.mass,4):'',
        d.area!=null?formatFusionMaybe(d.area,3):'',
        (d.bbox && d.bbox.x!=null)?formatFusionMaybe(d.bbox.x,2):'',
        (d.bbox && d.bbox.y!=null)?formatFusionMaybe(d.bbox.y,2):'',
        (d.bbox && d.bbox.z!=null)?formatFusionMaybe(d.bbox.z,2):'',
        Array.isArray(d.materials)?d.materials.join(', '):'',
        params
      ]);
    });
  });
  if(linkedCount===0){ showToast('Nessuna parte collegata a Fusion 360','info'); return; }
  const csv='\uFEFF'+rows.map(row=>row.map(fusionDataCsvCell).join(';')).join('\r\n');
  const a=document.createElement('a');
  a.href='data:text/csv;charset=utf-8,'+encodeURIComponent(csv);
  a.download='dati_fusion_'+new Date().toISOString().slice(0,10)+'.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast('Esportati i dati Fusion di '+linkedCount+' '+(linkedCount===1?'parte':'parti'),'success');
}

// ===== FILE SYSTEM ACCESS API =====
async function saveFile(){ alignParamNamesAcrossParts(appState); const data=JSON.stringify(diagramForExport(appState),null,2); try{ if(!fileHandle){ fileHandle=await window.showSaveFilePicker({suggestedName:'diagramma_cascata_'+new Date().toISOString().slice(0,10)+'.json',types:[{description:'Diagramma Cascata JSON',accept:{'application/json':['.json']}}]}); } const w=await fileHandle.createWritable(); await w.write(data); await w.close(); saveAppState(); showToast('Salvato su file!','success'); } catch(err){ if(err.name!=='AbortError'){ console.error(err); fallbackDownload(data); } } }
function fallbackDownload(data){ const a=document.createElement('a'); a.href='data:text/json;charset=utf-8,'+encodeURIComponent(data); a.download='diagramma_cascata_'+new Date().toISOString().slice(0,10)+'.json'; document.body.appendChild(a); a.click(); a.remove(); }
async function loadFile(ev){ if(ev&&ev.target&&ev.target.files){ const f=ev.target.files[0]; if(!f) return; tryLoad(await f.text()); return } try{ const [h]=await window.showOpenFilePicker({types:[{description:'Diagramma Cascata JSON',accept:{'application/json':['.json']}}]}); fileHandle=h; tryLoad(await (await h.getFile()).text()); } catch(err){ if(err.name!=='AbortError') alert('Errore caricamento. Usa pulsante Carica classico.'); } }
function tryLoad(txt){
  try{
    let imp=JSON.parse(txt);
    if(imp && imp.format==='cascade-fusion-bridge' && imp.state) imp=imp.state;
    if(imp&&Array.isArray(imp.pages)){
      const lockedIds=new Set((appState&&Array.isArray(appState.pages)?appState.pages:[]).filter(p=>p&&p.protected===true).map(p=>p.id));
      if(lockedIds.size){
        const importedIds=new Set(imp.pages.filter(p=>p&&p.id).map(p=>p.id));
        if([...lockedIds].some(id=>!importedIds.has(id))){ alert('Caricamento bloccato: il file non contiene la pagina protetta.'); return; }
        imp.pages.forEach(p=>{ if(p&&lockedIds.has(p.id)) p.protected=true; });
      }
      appState=imp;
      alignParamNamesAcrossParts(appState);
      ensureAccessUsers();
      saveAppState();
      renderTabs();
      renderDiagram();
      showToast('Diagramma caricato!','success');
    } else alert('JSON non valido');
  } catch(err){ alert('Errore: '+err.message); }
}
function clearAll(){ const pg=getCurrentPage(); if(pg&&pg.protected===true){ alert('La pagina "'+pg.name+'" è protetta: il reset è disabilitato.'); return; } if(confirm('Reset pagina corrente?')){ const cur=getCurrentPage(); appState.pages[appState.activePageIndex]=createDefaultPage(cur.name); saveAppState(); renderDiagram(); } }

// ===== SEARCH =====
// Cerca in modifiche, zone (nome e descrizione), file delle parti, note e parametri.
// Evidenzia i risultati, attenua il resto e con Invio salta al risultato successivo.
let searchQuery='';
let searchJump=0;
function setSearchCount(n,q){
  const el=document.getElementById('searchCount');
  if(!el) return;
  el.textContent=q?String(n):'';
  el.classList.toggle('no-results', !!q && n===0);
}
// Indice di ricerca: i testi vengono messi in minuscolo una sola volta per
// render, cosi' ogni tasto digitato non rilegge e riconverte tutto il diagramma.
function buildSearchIndex(pg){
  const low=v=>String(v||'').toLowerCase();
  const levelText=new Map(), boxText=new Map(), boxLevel=new Map(), partText=new Map();
  ((pg&&pg.phases)||[]).forEach(ph=>{
    const pl=low(ph.name);
    (ph.levels||[]).forEach(lv=>{
      levelText.set(lv.id, pl+'\u001f'+low(lv.name)+'\u001f'+low(lv.description));
      (lv.boxes||[]).forEach(b=>{
        boxText.set(b.id, low(b.title)+'\u001f'+low(b.description));
        boxLevel.set(b.id, lv.id);
      });
    });
  });
  ((pg&&pg.connections)||[]).forEach(c=>{
    let t=low(c.file)+'\u001f'+low(c.notes);
    if(c.tableValues) c.tableValues.forEach(tv=>{ t+='\u001f'+low(tv.name)+'\u001f'+low(tv.value); });
    partText.set(c.id, {text:t, boxId:c.targetBoxId});
  });
  return {levelText, boxText, boxLevel, partText};
}
function getSearchIndex(pg){
  const cache=renderCache && renderCache.pg===pg ? renderCache : null;
  if(cache && cache.searchIndex) return cache.searchIndex;
  const idx=buildSearchIndex(pg);
  if(cache) cache.searchIndex=idx;
  return idx;
}
function getSearchDom(pg){
  const cache=renderCache && renderCache.pg===pg ? renderCache : null;
  if(cache && cache.searchDom) return cache.searchDom;
  // Le schede vengono raccolte una sola volta per render: digitare non
  // ripete piu' la ricerca nel DOM ne' rilegge gli stessi nodi.
  const dom={
    boxEls:Array.from(document.querySelectorAll('.box-card:not(.preview-box-card)')),
    partEls:Array.from(document.querySelectorAll('.space-card[data-conn-id]')),
    levelEls:Array.from(document.querySelectorAll('.level-block:not(.preview-level-block)'))
  };
  if(cache) cache.searchDom=dom;
  return dom;
}
function applySearch(){
  const q=(searchQuery||'').trim().toLowerCase();
  const pg=getCurrentPage();
  const cache=renderCache && renderCache.pg===pg ? renderCache : null;
  const dom=getSearchDom(pg);
  const prev=cache ? cache.searchState : null;
  if(!q){
    if(prev){
      dom.boxEls.forEach(el=>{ const id=el.dataset.boxId; if(prev.boxHit.has(id)||prev.boxMiss.has(id)) el.classList.remove('search-miss','search-hit'); });
      dom.partEls.forEach(el=>{ if(prev.partHit.has(el.dataset.connId)) el.classList.remove('search-hit'); });
      dom.levelEls.forEach(el=>{ if(prev.levelHit.has(el.dataset.levelId)) el.classList.remove('search-hit'); });
    } else {
      dom.boxEls.forEach(el=>el.classList.remove('search-miss','search-hit'));
      dom.partEls.forEach(el=>el.classList.remove('search-hit'));
      dom.levelEls.forEach(el=>el.classList.remove('search-hit'));
    }
    if(cache) cache.searchState=null;
    setSearchCount(0,'');
    return;
  }
  if(!pg) return;
  const idx=getSearchIndex(pg);
  const levelHit=new Set(), boxHit=new Set(), partHit=new Set();
  idx.levelText.forEach((hay,id)=>{ if(hay.includes(q)) levelHit.add(id); });
  idx.boxText.forEach((hay,id)=>{ if(hay.includes(q)) boxHit.add(id); });
  idx.partText.forEach((info,id)=>{
    if(info.text.includes(q)){ partHit.add(id); boxHit.add(info.boxId); }
  });
  const boxMiss=new Set();
  idx.boxLevel.forEach((lvId,boxId)=>{ if(!boxHit.has(boxId) && !levelHit.has(lvId)) boxMiss.add(boxId); });
  if(prev){
    // Si toccano solo le schede il cui esito e' cambiato dall'ultimo tasto.
    dom.boxEls.forEach(el=>{
      const id=el.dataset.boxId;
      if(prev.boxHit.has(id)!==boxHit.has(id)) el.classList.toggle('search-hit', boxHit.has(id));
      if(prev.boxMiss.has(id)!==boxMiss.has(id)) el.classList.toggle('search-miss', boxMiss.has(id));
    });
    dom.partEls.forEach(el=>{ const id=el.dataset.connId; if(prev.partHit.has(id)!==partHit.has(id)) el.classList.toggle('search-hit', partHit.has(id)); });
    dom.levelEls.forEach(el=>{ const id=el.dataset.levelId; if(prev.levelHit.has(id)!==levelHit.has(id)) el.classList.toggle('search-hit', levelHit.has(id)); });
  } else {
    dom.boxEls.forEach(el=>{
      const id=el.dataset.boxId;
      el.classList.toggle('search-hit', boxHit.has(id));
      el.classList.toggle('search-miss', boxMiss.has(id));
    });
    dom.partEls.forEach(el=>el.classList.toggle('search-hit', partHit.has(el.dataset.connId)));
    dom.levelEls.forEach(el=>el.classList.toggle('search-hit', levelHit.has(el.dataset.levelId)));
  }
  if(cache) cache.searchState={boxHit, boxMiss, partHit, levelHit};
  setSearchCount(boxHit.size+levelHit.size, q);
}
let searchFrame=0;
function handleSearch(q){
  searchQuery=q||'';
  searchJump=0;
  document.getElementById('searchClear').style.display=searchQuery.trim()?'block':'none';
  // Una sola evidenziazione per frame anche digitando veloce su diagrammi grandi.
  if(searchFrame) return;
  searchFrame=requestAnimationFrame(()=>{ searchFrame=0; applySearch(); });
}
function clearSearch(){ const el=document.getElementById('searchInput'); if(el) el.value=''; searchQuery=''; document.getElementById('searchClear').style.display='none'; applySearch(); }
function searchKeydown(e){
  if(e.key==='Enter'){ e.preventDefault(); focusNextSearchMatch(); }
  else if(e.key==='Escape'){ e.preventDefault(); clearSearch(); }
}
function focusNextSearchMatch(){
  const hits=[...document.querySelectorAll('.box-card.search-hit')];
  const zones=[...document.querySelectorAll('.level-block.search-hit')];
  const all=hits.concat(zones);
  if(!all.length) return;
  const el=all[searchJump % all.length];
  searchJump++;
  centerOnElement(el);
}
// Centra l'elemento nel viewport (pan personalizzato, niente scroll nativo)
function centerOnElement(el){
  const vp=document.getElementById('viewport');
  if(!vp||!el) return;
  const vr=vp.getBoundingClientRect(), r=el.getBoundingClientRect();
  panX+=(vr.left+vr.width/2)-(r.left+r.width/2);
  panY+=(vr.top+vr.height/2)-(r.top+r.height/2);
  updateTransform();
}

// ===== RIORDINO MODIFICHE NELLA ZONA =====
let reorderState=null;
function findReorderLevel(){
  if(!reorderState) return null;
  const pg=getCurrentPage();
  const ph=pg.phases.find(p=>p.id===reorderState.pid);
  return ph ? ph.levels.find(l=>l.id===reorderState.lid) : null;
}
function openReorderModal(pid,lid){
  const pg=getCurrentPage();
  const ph=pg.phases.find(p=>p.id===pid);
  const lv=ph && ph.levels.find(l=>l.id===lid);
  if(!lv) return;
  closeAllPriorityMenus();
  reorderState={
    pid,lid,
    normal:lv.boxes.filter(b=>normalizeStatus(b.status)!=='failed'),
    failed:lv.boxes.filter(b=>normalizeStatus(b.status)==='failed'),
    draggedId:null
  };
  const nameEl=document.getElementById('reorderZoneName');
  if(nameEl) nameEl.textContent=ph.name+' · '+lv.name;
  renderReorderList();
  const m=document.getElementById('reorderModal');
  m.classList.remove('hidden'); m.classList.add('open');
}
function closeReorderModal(){
  const m=document.getElementById('reorderModal');
  m.classList.remove('open');
  setTimeout(()=>m.classList.add('hidden'),200);
  reorderState=null;
}
function reorderBadge(rank){
  const n=Number(rank);
  return `<span class="reorder-prio" style="color:${priorityColorForRank(n)};border-color:${priorityBorderForRank(n)};background:${prioritySoftForRank(n)}">P${n}</span>`;
}
function renderReorderList(){
  const list=document.getElementById('reorderList');
  if(!list) return;
  if(!reorderState){ list.innerHTML=''; return; }
  const item=(b,failed,idx)=>`<div class="reorder-item${failed?' failed':''}" data-reorder-id="${b.id}" draggable="true" ondragstart="startReorderDrag(event,'${b.id}')" ondragover="allowReorderDrop(event,'${b.id}')" ondrop="dropReorderItem(event,'${b.id}')" ondragleave="leaveReorderItem(event)" ondragend="endReorderDrag(event)">
      <span class="reorder-handle">⋮⋮</span>
      <span class="reorder-title">${escapeHtml(b.title||'Senza titolo')}</span>
      ${failed?'<span class="reorder-prio" style="color:#f87171;border-color:rgba(239,68,68,.35);background:rgba(239,68,68,.12)">FALLITA</span>':reorderBadge(idx+1)}
      ${failed?'<span class="reorder-lock">In fondo · senza priorità</span>':''}
    </div>`;
  const normal=reorderState.normal.map((b,i)=>item(b,false,i)).join('');
  const failed=reorderState.failed.map((b,i)=>item(b,true,i)).join('');
  const empty=reorderState.normal.length===0?'<div class="reorder-empty">'+(reorderState.failed.length?'Nessuna modifica attiva: puoi riordinare le fallite tra loro.':'Nessuna modifica da riordinare.')+'</div>':'';
  const dropzone=reorderState.normal.length>0?`<div class="reorder-dropzone" ondragover="allowReorderEndDrop(event)" ondragleave="clearReorderDrop(event)" ondrop="dropReorderAtEnd(event)">Rilascia qui per l'ultima posizione attiva</div>`:'';
  list.innerHTML=normal+empty+dropzone+failed;
}
function reorderGroupOf(id){
  if(!reorderState) return null;
  if(reorderState.normal.some(b=>b.id===id)) return 'normal';
  if(reorderState.failed.some(b=>b.id===id)) return 'failed';
  return null;
}
function startReorderDrag(ev,id){
  if(!reorderGroupOf(id)){ ev.preventDefault(); return; }
  reorderState.draggedId=id;
  ev.dataTransfer.effectAllowed='move';
  try{ ev.dataTransfer.setData('text/plain',id); }catch(err){}
  const el=ev.currentTarget;
  setTimeout(()=>{ if(el) el.classList.add('dragging'); },0);
}
function allowReorderDrop(ev,id){
  if(!reorderState || !reorderState.draggedId) return;
  const group=reorderGroupOf(id);
  if(!group || group!==reorderGroupOf(reorderState.draggedId)) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect='move';
  document.querySelectorAll('.reorder-item.drag-over').forEach(el=>el.classList.remove('drag-over'));
  if(ev.currentTarget) ev.currentTarget.classList.add('drag-over');
}
function leaveReorderItem(ev){
  if(ev.currentTarget && !ev.currentTarget.contains(ev.relatedTarget)) ev.currentTarget.classList.remove('drag-over');
}
function dropReorderItem(ev,targetId){
  ev.preventDefault();
  if(!reorderState || !reorderState.draggedId) return;
  const group=reorderGroupOf(targetId);
  if(!group || group!==reorderGroupOf(reorderState.draggedId)){ endReorderDrag(ev); return; }
  const arr=group==='normal'?reorderState.normal:reorderState.failed;
  const from=arr.findIndex(b=>b.id===reorderState.draggedId);
  const target=arr.findIndex(b=>b.id===targetId);
  if(from<0 || target<0 || from===target){ endReorderDrag(ev); return; }
  const el=ev.currentTarget;
  let after=false;
  if(el){ const r=el.getBoundingClientRect(); after=ev.clientY > r.top + r.height/2; }
  const [moved]=arr.splice(from,1);
  let insert=target;
  if(from<target) insert--;
  if(after) insert++;
  arr.splice(Math.max(0,Math.min(arr.length,insert)),0,moved);
  reorderState.draggedId=null;
  applyReorder(reorderState.normal, reorderState.failed);
  endReorderDrag(ev);
}
function endReorderDrag(ev){
  if(reorderState) reorderState.draggedId=null;
  document.querySelectorAll('.reorder-item.dragging,.reorder-item.drag-over,.reorder-dropzone.drag-over').forEach(el=>el.classList.remove('dragging','drag-over'));
}
function allowReorderEndDrop(ev){
  if(!reorderState || !reorderState.draggedId) return;
  if(reorderGroupOf(reorderState.draggedId)!=='normal') return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect='move';
  document.querySelectorAll('.reorder-dropzone.drag-over').forEach(el=>el.classList.remove('drag-over'));
  if(ev.currentTarget) ev.currentTarget.classList.add('drag-over');
}
function clearReorderDrop(ev){
  if(ev.currentTarget) ev.currentTarget.classList.remove('drag-over');
}
function dropReorderAtEnd(ev){
  ev.preventDefault();
  if(!reorderState || !reorderState.draggedId) return;
  if(reorderGroupOf(reorderState.draggedId)!=='normal') return;
  const normal=reorderState.normal;
  const from=normal.findIndex(b=>b.id===reorderState.draggedId);
  if(from<0) return;
  const [moved]=normal.splice(from,1);
  normal.push(moved);
  reorderState.draggedId=null;
  applyReorder(normal, reorderState.failed);
  endReorderDrag(ev);
}
function applyReorder(normal, failed){
  const lv=findReorderLevel();
  if(!lv) return;
  lv.boxes=[...normal, ...failed];
  recalculatePriorities(getCurrentPage());
  saveAppState();
  renderDiagram();
  renderReorderList();
}

// ===== FOCUS: DOVE STO LAVORANDO ORA =====
// Il focus e' personale (resta su questo browser) e indica il punto esatto
// della gerarchia su cui si sta lavorando: fase > zona > modifica > parte.
const MOBILE_PAGER_MQ = window.matchMedia('(max-width: 760px)');
function isMobilePager(){ return MOBILE_PAGER_MQ.matches; }
if(MOBILE_PAGER_MQ.addEventListener) MOBILE_PAGER_MQ.addEventListener('change', ()=>{ updateMobileChrome(); updateProgressBar(getCurrentPage()); });
const FOCUS_KINDS = ['phase','level','box','conn'];
const FOCUS_HISTORY_KEY = 'cascade_focus_history';
const FOCUS_HISTORY_MAX = 20;
let focusState = null;
let focusHistory = [];
let focusHistoryOpen = false;
let roadmapOpen = false;
try {
  const savedFocus = JSON.parse(localStorage.getItem('cascade_focus') || 'null');
  if (savedFocus && FOCUS_KINDS.includes(savedFocus.kind) && savedFocus.id) focusState = { kind: savedFocus.kind, id: savedFocus.id };
} catch (e) { focusState = null; }
try {
  const savedHistory = JSON.parse(localStorage.getItem(FOCUS_HISTORY_KEY) || '[]');
  if (Array.isArray(savedHistory)) focusHistory = savedHistory.filter(e => e && FOCUS_KINDS.includes(e.kind) && e.id).slice(0, FOCUS_HISTORY_MAX);
} catch (e) { focusHistory = []; }

function persistFocus() {
  try {
    if (focusState) localStorage.setItem('cascade_focus', JSON.stringify(focusState));
    else localStorage.removeItem('cascade_focus');
  } catch (e) {}
}
function persistFocusHistory() {
  try { localStorage.setItem(FOCUS_HISTORY_KEY, JSON.stringify(focusHistory)); } catch (e) {}
}

// Risolve il focus nello stato corrente; se l'elemento non esiste piu', null.
function resolveFocus(pg, lookup) {
  if (!focusState || !pg || !Array.isArray(pg.phases)) return null;
  const id = focusState.id;
  if (focusState.kind === 'phase') {
    const ph = pg.phases.find(p => p.id === id);
    return ph ? { kind: 'phase', phase: ph } : null;
  }
  if (focusState.kind === 'conn') {
    const c = (pg.connections || []).find(x => x.id === id);
    if (!c) return null;
    const info = (lookup ? lookup.index : buildBoxIndex(pg)).get(c.targetBoxId);
    return info ? { kind: 'conn', phase: info.phase, level: info.level, box: info.box, conn: c } : null;
  }
  for (const ph of pg.phases) {
    for (const lv of ph.levels || []) {
      if (focusState.kind === 'level' && lv.id === id) return { kind: 'level', phase: ph, level: lv };
      for (const bx of lv.boxes || []) {
        if (focusState.kind === 'box' && bx.id === id) return { kind: 'box', phase: ph, level: lv, box: bx };
      }
    }
  }
  return null;
}

function isFocused(kind, id) {
  return !!(focusState && focusState.kind === kind && focusState.id === id);
}

function setFocus(kind, id) {
  if (!FOCUS_KINDS.includes(kind) || !id) return;
  if (isFocused(kind, id)) { clearFocus(); return; }
  focusOn(kind, id);
}

function focusOn(kind, id, opts) {
  if (!FOCUS_KINDS.includes(kind) || !id) return;
  focusState = { kind, id };
  persistFocus();
  recordFocusHistory();
  if (opts && opts.closePanel && window.innerWidth < 900) closeRoadmap();
  renderDiagram();
  setTimeout(() => goToFocus(true, true), 60);
}

function clearFocus() {
  focusState = null;
  focusHistoryOpen = false;
  persistFocus();
  renderDiagram();
}

// ===== CRONOLOGIA DELLE CONCENTRAZIONI =====
function focusPathLabel(f) {
  if (!f) return '';
  return [f.phase && f.phase.name, f.level && f.level.name, f.box && f.box.title, f.conn && (f.conn.file || 'Parte')]
    .filter(Boolean).join(' › ');
}

function recordFocusHistory() {
  const pg = getCurrentPage();
  const f = resolveFocus(pg);
  if (!pg || !f || !focusState) return;
  const entry = {
    kind: focusState.kind,
    id: focusState.id,
    label: focusPathLabel(f),
    pageId: pg.id || '',
    at: Date.now()
  };
  focusHistory = focusHistory.filter(e => !(e.kind === entry.kind && e.id === entry.id));
  focusHistory.unshift(entry);
  if (focusHistory.length > FOCUS_HISTORY_MAX) focusHistory.length = FOCUS_HISTORY_MAX;
  persistFocusHistory();
}

function focusFromHistory(index) {
  const entry = focusHistory[Number(index)];
  if (!entry) return;
  if (entry.pageId && Array.isArray(appState.pages)) {
    const pi = appState.pages.findIndex(p => p.id === entry.pageId);
    if (pi >= 0 && pi !== appState.activePageIndex) {
      appState.activePageIndex = pi;
      renderTabs();
    }
  }
  const pg = getCurrentPage();
  focusState = { kind: entry.kind, id: entry.id };
  const f = resolveFocus(pg);
  focusHistoryOpen = false;
  if (!f) {
    focusState = null;
    persistFocus();
    renderDiagram();
    showToast('La parte non esiste più nel diagramma', 'error');
    return;
  }
  persistFocus();
  recordFocusHistory();
  renderDiagram();
  setTimeout(() => goToFocus(true, true), 60);
}

function toggleFocusHistory() {
  focusHistoryOpen = !focusHistoryOpen;
  renderFocusBar();
}

function focusHistoryMarkup() {
  if (!focusHistory.length) return '';
  return focusHistory.map((e, i) => {
    const bits = String(e.label || 'Elemento').split(' › ');
    const last = bits[bits.length - 1];
    const parent = bits.slice(0, -1).join(' › ');
    return `<button type="button" class="focus-history-item" onclick="focusFromHistory(${i})" title="${escapeHtml(e.label || '')}"><span class="focus-history-name">${escapeHtml(last)}</span>${parent ? `<span class="focus-history-path">${escapeHtml(parent)}</span>` : ''}</button>`;
  }).join('');
}

// ===== CATENA DEL FOCUS =====
// Solo le modifiche e le parti che fanno parte della strada concentrata,
// a sinistra (le parti che la precedono) e a destra (le parti che derivano
// da essa). Gli altri rami, anche se condividono un antenato, restano
// attenuati.
function focusChain(pg, f, sharedLookup) {
  const boxes = new Set();
  const conns = new Set();
  if (!pg || !f) return { boxes, conns };
  const lookup = sharedLookup || buildConnectionLookup(pg);
  const allConns = (pg.connections || []).filter(c => !c.disconnected);
  const childrenBySource = new Map();
  allConns.forEach(next => {
    const source = sourcePartFromLookup(lookup, next);
    if (source) {
      let arr = childrenBySource.get(source.id);
      if (!arr) { arr = []; childrenBySource.set(source.id, arr); }
      arr.push(next);
      return;
    }
    // Dopo un'obbligazione tutte le strade entranti proseguono insieme.
    const srcInfo = lookup.index ? lookup.index.get(next.srcBoxId) : null;
    if (srcInfo && isObligationBox(srcInfo.box)) {
      (lookup.byTarget.get(next.srcBoxId) || []).forEach(inConn => {
        if (inConn.disconnected) return;
        let arr = childrenBySource.get(inConn.id);
        if (!arr) { arr = []; childrenBySource.set(inConn.id, arr); }
        arr.push(next);
      });
    }
  });
  const addPart = c => {
    if (!c || c.disconnected) return;
    conns.add(c.id);
    boxes.add(c.targetBoxId);
    boxes.add(c.srcBoxId);
  };
  // Strada a sinistra: solo la parte precedente della catena, senza i rami
  // sorelle degli antenati.
  const addBack = c => {
    if (!c || c.disconnected || conns.has(c.id)) return;
    addPart(c);
    const source = sourcePartFromLookup(lookup, c);
    if (source && source.id !== c.id) addBack(source);
  };
  // Strada a destra: tutte le parti che derivano direttamente dalla parte
  // indicata e, a catena, le successive.
  const expandForward = c => {
    (childrenBySource.get(c.id) || []).forEach(next => {
      if (next.id === c.id || conns.has(next.id)) return;
      addPart(next);
      expandForward(next);
    });
  };
  const addRoad = c => {
    if (!c || c.disconnected) return;
    addBack(c);
    expandForward(c);
  };
  if (f.kind === 'conn') {
    addRoad(f.conn);
  } else if (f.kind === 'box') {
    boxes.add(f.box.id);
    // Le parti dentro la modifica e quelle che partono da essa.
    const related = new Set();
    (lookup.byTarget.get(f.box.id) || []).forEach(c => related.add(c));
    (lookup.bySrc.get(f.box.id) || []).forEach(c => related.add(c));
    related.forEach(c => { if (!c.disconnected) addRoad(c); });
  } else {
    const seedBoxes = [];
    if (f.kind === 'phase') (f.phase.levels || []).forEach(lv => (lv.boxes || []).forEach(b => seedBoxes.push(b)));
    else (f.level.boxes || []).forEach(b => seedBoxes.push(b));
    seedBoxes.forEach(b => boxes.add(b.id));
    const related = new Set();
    seedBoxes.forEach(b => {
      (lookup.bySrc.get(b.id) || []).forEach(c => related.add(c));
      (lookup.byTarget.get(b.id) || []).forEach(c => related.add(c));
    });
    related.forEach(c => { if (!c.disconnected) addRoad(c); });
  }
  return { boxes, conns };
}

function focusButtonMarkup(kind, id) {
  const active = isFocused(kind, id);
  const label = active ? 'Togli il focus' : 'Segna dove stai lavorando';
  return `<button type="button" class="focus-btn${active ? ' active' : ''}" onclick="event.stopPropagation();setFocus('${kind}','${id}')" title="${label}" aria-label="${label}" aria-pressed="${active}"><svg class="ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-focus"></use></svg></button>`;
}

function focusPhaseClass(f, ph, chain) {
  if (!f) return '';
  if (f.kind === 'phase' && f.phase.id === ph.id) return ' focus-target';
  if (f.phase.id === ph.id) return ' focus-ancestor';
  const hasChain = (ph.levels || []).some(lv => (lv.boxes || []).some(b => chain.boxes.has(b.id)));
  return hasChain ? ' focus-ancestor' : ' focus-dim';
}
function focusLevelClass(f, ph, lv, chain) {
  if (!f) return '';
  if (f.kind === 'level' && f.level.id === lv.id) return ' focus-target';
  if (f.kind === 'phase' && f.phase.id === ph.id) return ' focus-ancestor';
  if ((lv.boxes || []).some(b => chain.boxes.has(b.id))) return ' focus-ancestor';
  if (f.level && f.level.id === lv.id) return ' focus-ancestor';
  return ' focus-dim';
}
function focusBoxClass(f, ph, lv, bx, chain) {
  if (!f) return '';
  if (f.kind === 'box' && f.box.id === bx.id) return ' focus-target';
  if (chain.boxes.has(bx.id)) return ' focus-ancestor';
  return ' focus-dim';
}
function focusConnClass(f, ph, lv, bx, cn, chain) {
  if (!f) return '';
  if (f.kind === 'conn' && f.conn.id === cn.id) return ' focus-target';
  if (chain.conns.has(cn.id)) return ' focus-ancestor';
  return ' focus-dim';
}

function focusCrumb(kind, id, label, status) {
  const s = normalizeStatus(status);
  return `<button type="button" class="focus-crumb${isFocused(kind, id) ? ' active' : ''}" onclick="setFocus('${kind}','${id}')" title="Porta il focus su questo livello"><span class="focus-crumb-dot sdot sdot-${s}"></span>${escapeHtml(label)}</button>`;
}

function renderFocusBar(pg) {
  viewportRectCache=null;
  const bar = document.getElementById('focusBar');
  if (!bar) return;
  const f = resolveFocus(pg || getCurrentPage());
  const hasHistory = focusHistory.length > 0;
  const historyBtn = hasHistory
    ? `<button type="button" class="btn btn-secondary btn-sm" onclick="toggleFocusHistory()" aria-expanded="${focusHistoryOpen}" title="Cronologia delle concentrazioni">Cronologia${focusHistoryOpen ? ' ▾' : ' ▸'}</button>`
    : '';
  const historyPanel = (hasHistory && focusHistoryOpen)
    ? `<div class="focus-history-menu" role="menu" aria-label="Cronologia delle concentrazioni">${focusHistoryMarkup()}</div>`
    : '';
  if (!f) {
        if(!hasHistory) {
      bar.classList.add('hidden');
      bar.classList.remove('has-focus');
      bar.innerHTML = '<span class="focus-empty"><svg class="ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-focus"></use></svg>Nessun focus: clicca il mirino su una fase, zona, modifica o parte per segnare dove stai lavorando.</span>';
      if(mobileMenuOpen) updateMobileMenuContent();
      return;
    }
    bar.classList.remove('hidden');
    bar.classList.remove('has-focus');
    bar.innerHTML = `<span class="focus-empty"><svg class="ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-focus"></use></svg>Nessun focus attivo: scegli una concentrazione dalla cronologia o clicca il mirino.</span><div class="focus-actions">${historyBtn}</div>${historyPanel}`;
    if(mobileMenuOpen) updateMobileMenuContent();
    return;
  }
  bar.classList.remove('hidden');
  bar.classList.add('has-focus');
  const crumbs = [focusCrumb('phase', f.phase.id, f.phase.name, f.phase.status)];
  if (f.level) crumbs.push(focusCrumb('level', f.level.id, f.level.name, f.level.status));
  if (f.box) crumbs.push(focusCrumb('box', f.box.id, f.box.title, f.box.status));
  if (f.conn) crumbs.push(focusCrumb('conn', f.conn.id, f.conn.file || 'Parte', f.conn.status));
  const current = f.conn || f.box || f.level || f.phase;
  if(mobileMenuOpen) updateMobileMenuContent();
  bar.innerHTML = `<span class="focus-tag"><svg class="ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-focus"></use></svg>Concentrato</span><div class="focus-path">${crumbs.join('<span class="focus-sep">›</span>')}</div><span class="focus-now status-${normalizeStatus(current.status)}">${statusLabel(current.status)}</span><div class="focus-actions"><button type="button" class="btn btn-secondary btn-sm" onclick="openRoadmap()" title="Apri la tabella di marcia">Percorso</button><button type="button" class="btn btn-secondary btn-sm" onclick="goToFocus()">Vai al focus</button>${historyBtn}<button type="button" class="btn btn-ghost btn-sm" onclick="clearFocus()" title="Rimuovi il focus">Rimuovi</button></div>${historyPanel}`;
}

function focusTargetElement(f) {
  if (!f) return null;
  if (f.kind === 'phase') return document.querySelector(`.phase-block[data-phase-id="${f.phase.id}"]`);
  if (f.kind === 'level') return document.querySelector(`.level-block[data-level-id="${f.level.id}"]`);
  if (f.kind === 'box') return document.getElementById('card-' + f.box.id);
  return document.getElementById('space-' + f.conn.id);
}

function scrollMobilePage(page, smooth){
  const vp = document.getElementById('viewport');
  if (!vp || !page) return;
  const vr = vp.getBoundingClientRect();
  const pr = page.getBoundingClientRect();
  const left = vp.scrollLeft + pr.left - vr.left;
  vp.scrollTo({ left: Math.max(0, left), behavior: smooth ? 'smooth' : 'auto' });
}
function scrollMobileToPhase(phaseId){
  requestAnimationFrame(()=>{
    const ph = document.querySelector(`.phase-block[data-phase-id="${phaseId}"]`);
    if (!ph) return;
    const page = ph.querySelector('.level-block[data-level-id], .mobile-empty-level') || ph;
    scrollMobilePage(page, false);
  });
}
function goToFocus(silent, accountRoadmap) {
  const f = resolveFocus(getCurrentPage());
  if (!f) { if (!silent) showToast('Nessun focus impostato', 'info'); return; }
  if (accountRoadmap !== false && roadmapOpen && window.innerWidth < 900) closeRoadmap();
  const el = focusTargetElement(f);
  if (!el) return;
  if (isMobilePager()) {
    const phaseFocus = el.classList.contains('phase-block');
    const page = el.closest('.level-block') || (phaseFocus ? el.querySelector('.level-block[data-level-id], .mobile-empty-level') : null);
    if (page) scrollMobilePage(page, false);
    const target = phaseFocus ? page : el;
    if (target) setTimeout(()=>target.scrollIntoView({ behavior:'smooth', block: phaseFocus || f.kind === 'level' ? 'start' : 'center', inline:'nearest' }), 120);
    el.classList.add('focus-pulse');
    setTimeout(() => el.classList.remove('focus-pulse'), 900);
    return;
  }
  const vp = document.getElementById('viewport');
  const vr = vp.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  let cx = vr.left + vr.width / 2;
  if (accountRoadmap !== false && roadmapOpen) {
    const panel = document.getElementById('roadmapPanel');
    const pw = panel ? panel.getBoundingClientRect().width : 0;
    if (pw > 0) cx = vr.left + Math.max(280, (vr.width - pw) / 2);
  }
  panX += Math.round(cx - (r.left + r.width / 2));
  panY += Math.round((vr.top + vr.height / 2) - (r.top + r.height / 2));
  updateTransform();
  el.classList.add('focus-pulse');
  setTimeout(() => el.classList.remove('focus-pulse'), 900);
}

// ===== TABELLA DI MARCIA =====
function roadmapShort(text, max){
  const s=String(text||'').replace(/\s+/g,' ').trim();
  if(!s) return '';
  const n=max||210;
  return s.length>n ? s.slice(0,n-1).trimEnd()+'…' : s;
}
function roadmapPriorityChip(value, kind){
  const n=Number(value);
  if(value===null||value===undefined||value===''||!Number.isFinite(n)||n<=0) return '';
  return `<span class="rm-prio" style="color:${priorityColorForRank(n)};background:${prioritySoftForRank(n)};border-color:${priorityBorderForRank(n)}">${kind==='box'?'P'+n:n}</span>`;
}
function roadmapItems(pg){
  const items=[];
  const boxOrder=new Map();
  (pg.phases||[]).forEach((ph,pi)=>(ph.levels||[]).forEach((lv,li)=>{
    if(isObligationLevel(lv)) return;
    (lv.boxes||[]).forEach((bx,bi)=>{
      if(isObligationBox(bx)) return;
      boxOrder.set(bx.id,[pi,li,bi]);
      items.push({
        kind:'box', id:bx.id, title:bx.title||'Senza titolo',
        desc:bx.description||'', status:normalizeStatus(bx.status),
        priority:normalizeStatus(bx.status)==='failed'?null:(Number(bx.priority)||null), phase:ph, level:lv, box:bx,
        sub:'Modifica · '+ph.name+' › '+lv.name,
        order:[pi,li,bi,0]
      });
    });
  }));
  const index=buildBoxIndex(pg);
  const inactiveIds=inactivePartIds(pg);
  (pg.connections||[]).forEach((cn,ci)=>{
    if(cn.disconnected || inactiveIds.has(cn.id)) return;
    const info=index.get(cn.targetBoxId);
    if(!info || isObligationBox(info.box)) return;
    const base=boxOrder.get(cn.targetBoxId)||[info.phaseIdx,info.levelIdx,0];
    const src=index.get(cn.srcBoxId);
    items.push({
      kind:'conn', id:cn.id, title:cn.file||'Parte',
      desc:cn.notes||'', status:normalizeStatus(cn.status),
      priority:normalizeStatus(cn.status)==='failed'?null:(Number(cn.priority)||null), phase:info.phase, level:info.level, box:info.box, conn:cn,
      sub:info.phase.name+' › '+info.level.name+(src?' · da '+src.box.title:''),
      order:[...base,ci]
    });
  });
  return items;
}
function roadmapSortItems(a,b){
  const av=a.priority==null?Number.POSITIVE_INFINITY:a.priority;
  const bv=b.priority==null?Number.POSITIVE_INFINITY:b.priority;
  const d=av-bv;
  if(d) return d;
  const len=Math.max(a.order.length,b.order.length);
  for(let i=0;i<len;i++){
    const x=a.order[i]||0, y=b.order[i]||0;
    if(x!==y) return x-y;
  }
  return 0;
}
function roadmapBoxParts(parts, boxId){
  return (parts||[]).filter(i=>i.kind==='conn' && i.conn && i.conn.targetBoxId===boxId);
}
function roadmapStatusBuckets(items){
  const active=[], todo=[], done=[], failed=[];
  (items||[]).forEach(it=>{
    if(it.status==='in-progress') active.push(it);
    else if(it.status==='done') done.push(it);
    else if(it.status==='failed') failed.push(it);
    else todo.push(it);
  });
  active.sort(roadmapSortItems);
  todo.sort(roadmapSortItems);
  failed.sort(roadmapSortItems);
  return {active,todo,done,failed,total:(items||[]).length};
}
function roadmapWorkStats(boxes, parts){
  const mods=roadmapStatusBuckets(boxes);
  const prts=roadmapStatusBuckets(parts);
  // Anche le parti fallite sono lavoro concluso: contano nei progressi.
  const completed=prts.done.length+prts.failed.length;
  const pct=prts.total?Math.round(completed/prts.total*100):0;
  return {mods,parts:prts,pct};
}
function roadmapCurrentModification(pg, boxes, parts){
  const focus=resolveFocus(pg);
  if(focus && focus.box){
    const focused=(boxes||[]).find(i=>i.id===focus.box.id);
    if(focused && focused.status!=='failed') return focused;
  }
  const open=(boxes||[]).filter(i=>i.status!=='done'&&i.status!=='failed');
  let pool=open;
  if(focus && (focus.level || focus.phase)){
    const scoped=open.filter(i=>focus.level ? i.level.id===focus.level.id : i.phase.id===focus.phase.id);
    if(scoped.length) pool=scoped;
  }
  const withActiveParts=pool.filter(i=>roadmapBoxParts(parts,i.id).some(p=>p.status==='in-progress')).sort(roadmapSortItems);
  if(withActiveParts.length) return withActiveParts[0];
  const active=pool.filter(i=>i.status==='in-progress').sort(roadmapSortItems);
  if(active.length) return active[0];
  const todo=pool.filter(i=>i.status==='todo').sort(roadmapSortItems);
  return todo[0] || null;
}
function roadmapCrumb(c){
  return `<button type="button" class="rm-crumb" onclick="roadmapGo('${c.kind}','${c.id}')" title="Porta il focus su ${escapeHtml(c.label)}"><span class="sdot sdot-${normalizeStatus(c.status)}"></span>${escapeHtml(c.label)}</button>`;
}
function roadmapItemMarkup(it){
  const focused=!!(focusState && focusState.kind===it.kind && focusState.id===it.id);
  const desc=roadmapShort(it.desc,220);
  const kindLabel=it.kind==='conn'?'Parte':it.kind==='box'?'Modifica':'';
  const parentDone=it.kind==='conn'
    ? parentHierarchyDone(it.phase,it.level,it.box)
    : (it.kind==='box' ? parentHierarchyDone(it.phase,it.level) : false);
  return `<article class="rm-item rm-part-card rm-status-${it.status}${focused?' is-focus':''}">
  <div class="rm-item-head">
    ${roadmapPriorityChip(it.priority,it.kind)}
    <div class="rm-item-main">
      ${kindLabel?`<div class="rm-item-kicker">${kindLabel}</div>`:''}
      <button type="button" class="rm-item-title" onclick="roadmapGo('${it.kind}','${it.id}')">${escapeHtml(it.title)}</button>
      <div class="rm-item-sub">${escapeHtml(it.sub)}</div>
    </div>
    ${statusSelectMarkup(it.status,it.kind,it.id,'Cambia stato',parentDone)}
  </div>
  ${desc?`<p class="rm-item-desc" title="${escapeHtml(it.desc)}">${escapeHtml(desc)}</p>`:''}
  <div class="rm-item-actions">
    ${it.status==='todo'?`<button type="button" class="rm-btn rm-btn-start" onclick="roadmapStart('${it.kind}','${it.id}')">Inizia</button>`:''}
    ${it.status!=='done'?`<button type="button" class="rm-btn rm-btn-done" onclick="roadmapComplete('${it.kind}','${it.id}')">✓ Fatto</button>`:''}
    <button type="button" class="rm-btn" onclick="roadmapGo('${it.kind}','${it.id}')">Vai</button>
    <button type="button" class="rm-btn rm-btn-ghost" onclick="roadmapEdit('${it.kind}','${it.id}')">Dettagli</button>
  </div>
</article>`;
}
function roadmapCurrentModificationMarkup(it, parts){
  if(!it){
    return `<section class="rm-now rm-now-empty">
      <div class="rm-now-head"><span class="rm-kicker">Modifiche</span></div>
      <p class="rm-empty-text">Nessuna modifica attiva: sono tutte fatte o fallite.</p>
    </section>`;
  }
  const status=normalizeStatus(it.status);
  const ps=roadmapStatusBuckets(roadmapBoxParts(parts,it.id));
  const completedParts=ps.done.length+ps.failed.length;
  const pct=ps.total?Math.round(completedParts/ps.total*100):0;
  const kicker=status==='done'?'Modifica completata':status==='failed'?'Modifica fallita':'Modifica da fare ora';
  const crumbs=[
    {kind:'phase',id:it.phase.id,label:it.phase.name,status:it.phase.status},
    {kind:'level',id:it.level.id,label:it.level.name,status:it.level.status}
  ];
  const desc=roadmapShort(it.desc,260);
  return `<section class="rm-now rm-mod-now rm-status-${status}">
    <div class="rm-now-head"><span class="rm-kicker">${kicker}</span>${roadmapPriorityChip(it.priority,'box')}${statusSelectMarkup(status,'box',it.id,'Cambia stato',parentHierarchyDone(it.phase,it.level))}</div>
    <div class="rm-now-title">${escapeHtml(it.title)}</div>
    <div class="rm-now-path">${crumbs.map(roadmapCrumb).join('<span class="rm-sep">›</span>')}</div>
    ${ps.total?`<div class="rm-mod-progress"><span><b>${completedParts}/${ps.total}</b> parti fatte</span><span>${ps.active.length} in corso</span></div><div class="rm-mod-meter"><span style="width:${pct}%"></span></div>`:`<p class="rm-now-desc rm-muted">Nessuna parte collegata a questa modifica.</p>`}
    ${desc?`<p class="rm-now-desc">${escapeHtml(desc)}</p>`:'<p class="rm-now-desc rm-muted">Nessuna descrizione.</p>'}
    <div class="rm-now-actions">
      <button type="button" class="rm-btn rm-btn-primary" onclick="roadmapGo('box','${it.id}')">Vai</button>
      ${status==='todo'?`<button type="button" class="rm-btn rm-btn-start" onclick="roadmapStart('box','${it.id}')">Inizia</button>`:''}
      ${status!=='done'?`<button type="button" class="rm-btn rm-btn-done" onclick="roadmapComplete('box','${it.id}')">✓ Fatto</button>`:''}
      <button type="button" class="rm-btn" onclick="roadmapNext()">Prossima modifica</button>
      <button type="button" class="rm-btn rm-btn-ghost" onclick="roadmapEdit('box','${it.id}')">Dettagli</button>
    </div>
  </section>`;
}
function roadmapModificationRowMarkup(it, parts){
  const ps=roadmapStatusBuckets(roadmapBoxParts(parts,it.id));
  const completedParts=ps.done.length+ps.failed.length;
  return `<div class="rm-mod-row rm-status-${it.status}">
    ${roadmapPriorityChip(it.priority,'box')}
    <button type="button" class="rm-mod-row-main" onclick="roadmapGo('box','${it.id}')">
      <span class="rm-mod-row-title">${escapeHtml(it.title)}</span>
      <span class="rm-mod-row-sub">${escapeHtml(it.phase.name)} › ${escapeHtml(it.level.name)} · ${ps.total?`${completedParts}/${ps.total} parti fatte`:'nessuna parte'}</span>
    </button>
    ${statusSelectMarkup(it.status,'box',it.id,'Cambia stato',parentHierarchyDone(it.phase,it.level))}
  </div>`;
}
function roadmapSectionMarkup(title,count,items,emptyText,hint){
  return `<section class="rm-section">
    <div class="rm-section-head"><h3>${title}</h3><span class="rm-count">${count}</span>${hint?`<span class="rm-sort">${hint}</span>`:''}</div>
    ${items.length?items.map(roadmapItemMarkup).join(''):`<div class="rm-empty">${emptyText}</div>`}
  </section>`;
}
function renderRoadmap(){
  if(!roadmapOpen) return;
  const body=document.getElementById('roadmapBody');
  if(!body) return;
  const pg=getCurrentPage();
  if(!pg){ body.innerHTML='<div class="rm-empty">Nessun diagramma aperto.</div>'; return; }
  const items=roadmapItems(pg);
  const boxes=items.filter(i=>i.kind==='box');
  const parts=items.filter(i=>i.kind==='conn');
  const stats=roadmapWorkStats(boxes,parts);
  const current=roadmapCurrentModification(pg,boxes,parts);
  const currentParts=current?roadmapBoxParts(parts,current.id):[];
  const partStats=roadmapStatusBuckets(currentParts);
  const others=boxes.filter(i=>!current||i.id!==current.id);
  // Anche nella tabella di marcia l'ordine è quello delle priorità: 1 in alto,
  // fallite in fondo senza priorità.
  others.sort(roadmapSortItems);
  body.innerHTML=`
    <div class="rm-summary">
      <div class="rm-summary-top"><span>Avanzamento parti</span><b>${stats.pct}%</b></div>
      <div class="rm-progress"><span style="width:${stats.pct}%"></span></div>
      <div class="rm-kind-row">
        <span class="rm-kind-label mod">Modifiche</span>
        <div class="rm-stats">
          <span><i class="rm-stat-dot doing"></i><b>${stats.mods.active.length}</b> in corso</span>
          <span><i class="rm-stat-dot todo"></i><b>${stats.mods.todo.length}</b> da fare</span>
          <span><i class="rm-stat-dot done"></i><b>${stats.mods.done.length}</b> fatte</span>
          <span><i class="rm-stat-dot failed"></i><b>${stats.mods.failed.length}</b> fallite</span>
        </div>
      </div>
      <div class="rm-kind-row">
        <span class="rm-kind-label part">Parti</span>
        <div class="rm-stats">
          <span><i class="rm-stat-dot doing"></i><b>${stats.parts.active.length}</b> in corso</span>
          <span><i class="rm-stat-dot todo"></i><b>${stats.parts.todo.length}</b> da fare</span>
          <span><i class="rm-stat-dot done"></i><b>${stats.parts.done.length}</b> fatte</span>
          <span><i class="rm-stat-dot failed"></i><b>${stats.parts.failed.length}</b> fallite</span>
        </div>
      </div>
    </div>
    ${roadmapCurrentModificationMarkup(current,parts)}
    ${current?`
      ${roadmapSectionMarkup('Parti in corso in questa modifica',partStats.active.length,partStats.active,'Nessuna parte in corso in questa modifica.','')}
      ${roadmapSectionMarkup('Parti da fare in questa modifica',partStats.todo.length,partStats.todo,'Nessuna parte da fare in questa modifica.','')}
      ${partStats.failed.length?roadmapSectionMarkup('Parti fallite in questa modifica',partStats.failed.length,partStats.failed,'Nessuna parte fallita in questa modifica.',''):''}
    `:''}
    <section class="rm-section">
      <div class="rm-section-head"><h3>Altre modifiche</h3><span class="rm-count">${others.length}</span><span class="rm-sort">stato e priorità</span></div>
      ${others.length?`<div class="rm-other-list">${others.map(i=>roadmapModificationRowMarkup(i,parts)).join('')}</div>`:'<div class="rm-empty">Nessun\'altra modifica.</div>'}
    </section>
    <p class="rm-footnote">Le parti sono il lavoro effettivo da fare; le modifiche le raggruppano. “Inizia” avvia una parte; “Fatto” aggiorna subito il diagramma. Le parti fallite contano come fatte nei progressi.</p>`;
}
function openRoadmap(){
  roadmapOpen=true;
  const panel=document.getElementById('roadmapPanel');
  const btn=document.getElementById('roadmapBtn');
  if(panel){ panel.classList.remove('hidden'); panel.setAttribute('aria-hidden','false'); }
  if(btn){ btn.classList.add('is-open'); btn.setAttribute('aria-expanded','true'); }
  renderRoadmap();
  if(focusState && window.innerWidth >= 900) setTimeout(() => goToFocus(true, true), 80);
}
function closeRoadmap(){
  roadmapOpen=false;
  const panel=document.getElementById('roadmapPanel');
  const btn=document.getElementById('roadmapBtn');
  if(panel){ panel.classList.add('hidden'); panel.setAttribute('aria-hidden','true'); }
  if(btn){ btn.classList.remove('is-open'); btn.setAttribute('aria-expanded','false'); }
}
function toggleRoadmap(){ roadmapOpen?closeRoadmap():openRoadmap(); }
function roadmapGo(kind,id){
  if(!FOCUS_KINDS.includes(kind)||!id) return;
  focusOn(kind,id,{closePanel:true});
}
function roadmapSelectModification(id){
  if(!id) return;
  focusState={kind:'box',id};
  persistFocus();
  recordFocusHistory();
  renderDiagram();
  renderRoadmap();
}
function roadmapNext(){
  const pg=getCurrentPage();
  if(!pg) return;
  const items=roadmapItems(pg);
  const boxes=items.filter(i=>i.kind==='box');
  const parts=items.filter(i=>i.kind==='conn');
  const current=roadmapCurrentModification(pg,boxes,parts);
  const open=boxes.filter(i=>i.status!=='done'&&i.status!=='failed'&&(!current||i.id!==current.id));
  const rank=s=>s==='in-progress'?0:s==='todo'?1:s==='done'?2:3;
  open.sort((a,b)=>(rank(a.status)-rank(b.status))||roadmapSortItems(a,b));
  if(!open.length){ showToast('Nessun\'altra modifica da fare: hai completato tutto','success'); return; }
  roadmapSelectModification(open[0].id);
}
function setWorkStatus(kind,id,status){
  const pg=getCurrentPage();
  if(!pg) return false;
  if(kind==='conn' && ghostPartIds(pg).has(id)) return false;
  let target=null, parentBox=null;
  if(kind==='box'){ const info=buildBoxIndex(pg).get(id); target=info&&info.box; }
  else if(kind==='conn'){
    target=(pg.connections||[]).find(c=>c.id===id);
    if(target){ const info=buildBoxIndex(pg).get(target.targetBoxId); parentBox=info&&info.box; }
  }
  else if(kind==='level'){ for(const ph of pg.phases||[]){ const lv=(ph.levels||[]).find(l=>l.id===id); if(lv){target=lv;break;} } }
  else if(kind==='phase'){ target=(pg.phases||[]).find(p=>p.id===id); }
  if(!target) return false;
  const wasFailed=normalizeStatus(target.status)==='failed';
  const wasDone=normalizeStatus(target.status)==='done';
  if(kind==='conn') setPartStatusWithPassThrough(pg, target, status);
  else target.status=normalizeStatus(status);
  if(kind==='conn' && target.status==='in-progress' && parentBox && normalizeStatus(parentBox.status)==='todo'){
    parentBox.status='in-progress';
  }
  if(target.status==='done' && !wasDone) completeDescendants(pg,kind,id);
  enforceStatusConstraints(pg);
  saveAppState();
  renderDiagram();
  if(target.status==='failed' && !wasFailed && (kind==='box'||kind==='conn')){
    setTimeout(()=>openFailReasonModal(kind,id), 140);
  }
  return true;
}
function setStatusFromSelect(kind,id,status){
  setWorkStatus(kind,id,status);
}
function roadmapStart(kind,id){
  if(setWorkStatus(kind,id,'in-progress')) focusOn(kind,id,{closePanel:true});
}
function roadmapComplete(kind,id){
  const item=roadmapItems(getCurrentPage()).find(i=>i.kind===kind&&i.id===id);
  if(!setWorkStatus(kind,id,'done')) return;
  showToast('Fatto: '+(item?item.title:'lavoro completato'),'success');
}
function roadmapEdit(kind,id){
  if(kind==='box'){ openBoxTitleModal(id); return; }
  if(kind==='conn'){ openSpaceModal(id); return; }
  if(kind==='level'){
    for(const ph of getCurrentPage().phases||[]){
      const lv=(ph.levels||[]).find(l=>l.id===id);
      if(lv){ openLevelModal(ph.id,lv.id); return; }
    }
  }
}
document.addEventListener('keydown',(ev)=>{
  if(ev.key==='Escape' && compareModalOpen){ closeCompareModal(); return; }
  if(ev.key==='Escape' && mobileMenuOpen){ closeMobileMenu(); return; }
  if(ev.key==='Escape' && roadmapOpen && !document.querySelector('.modal-overlay.open')) closeRoadmap();
});

// ===== ANTEPRIMA (CATENA SCOLLEGATA) =====
// Le fasi di anteprima vivono in pg.previewPhases, fuori da pg.phases e
// pg.connections: finche' restano qui non generano parti, nomi file,
// priorita' o stati reali. L'ordine dell'array e' l'ordine della catena.
const PREVIEW_PHASE_COLORS = ['#38bdf8','#a78bfa','#f472b6','#fbbf24','#34d399','#fb7185'];
const PREVIEW_TRASH_SVG = iconSvg('trash', 14, 'icon-svg');

function normalizePreviewPhases(pg){
  if(!pg) return [];
  if(!Array.isArray(pg.previewPhases)) pg.previewPhases=[];
  pg.previewPhases.forEach((ph,pi)=>{
    if(!ph || typeof ph!=='object'){
      pg.previewPhases[pi]={id:uid('preview_phase'),name:'Anteprima '+(pi+1),color:PREVIEW_PHASE_COLORS[pi%PREVIEW_PHASE_COLORS.length],levels:[]};
      return;
    }
    if(!ph.id) ph.id=uid('preview_phase');
    if(!ph.name) ph.name='Anteprima '+(pi+1);
    if(!ph.color) ph.color=PREVIEW_PHASE_COLORS[pi%PREVIEW_PHASE_COLORS.length];
    if(!Array.isArray(ph.levels)) ph.levels=[];
    ph.levels.forEach((lv,li)=>{
      if(!lv || typeof lv!=='object'){
        ph.levels[li]={id:uid('preview_level'),name:'Zona '+(li+1),boxes:[]};
        return;
      }
      if(!lv.id) lv.id=uid('preview_level');
      if(!lv.name) lv.name='Zona '+(li+1);
      if(typeof lv.description!=='string') lv.description='';
      if(!Array.isArray(lv.boxes)) lv.boxes=[];
      lv.boxes.forEach((bx,bi)=>{
        if(!bx || typeof bx!=='object'){
          lv.boxes[bi]={id:uid('preview_box'),title:'Modifica '+(bi+1),description:''};
          return;
        }
        if(!bx.id) bx.id=uid('preview_box');
        if(!bx.title) bx.title='Modifica '+(bi+1);
        if(typeof bx.description!=='string') bx.description='';
      });
    });
  });
  return pg.previewPhases;
}

function panToPreviewPhase(id){
  if(isMobilePager()){
    requestAnimationFrame(()=>{ const el=document.querySelector(`[data-preview-phase-id="${id}"]`); if(el) scrollMobilePage(el,false); });
    return;
  }
  requestAnimationFrame(()=>{
    const el=document.querySelector(`[data-preview-phase-id="${id}"]`);
    if(!el) return;
    const vp=document.getElementById('viewport').getBoundingClientRect();
    const r=el.getBoundingClientRect();
    const pad=24;
    const dx=r.width<=vp.width-pad*2
      ? Math.round(vp.left+vp.width/2-(r.left+r.width/2))
      : Math.round(vp.left+pad-r.left);
    panX += dx;
    updateTransform();
  });
}

function addPreviewPhase(){
  const pg=getCurrentPage();
  const list=normalizePreviewPhases(pg);
  const id=uid('preview_phase');
  list.push({id,name:'Anteprima '+(list.length+1),color:PREVIEW_PHASE_COLORS[list.length%PREVIEW_PHASE_COLORS.length],levels:[]});
  saveAppState();
  renderDiagram();
  panToPreviewPhase(id);
}

function addPreviewLevel(pid){
  const pg=getCurrentPage();
  const ph=normalizePreviewPhases(pg).find(p=>p.id===pid);
  if(!ph) return;
  ph.levels.push({id:uid('preview_level'),name:'Zona '+(ph.levels.length+1),boxes:[]});
  saveAppState();
  renderDiagram();
}

function addPreviewBox(pid,lid){
  const ph=normalizePreviewPhases(getCurrentPage()).find(p=>p.id===pid);
  const lv=ph&&ph.levels.find(l=>l.id===lid);
  if(!lv) return;
  lv.boxes.push({id:uid('preview_box'),title:'Modifica '+(lv.boxes.length+1),description:''});
  saveAppState();
  renderDiagram();
}

function renamePreviewPhase(pid,value,el){
  const ph=normalizePreviewPhases(getCurrentPage()).find(p=>p.id===pid);
  if(!ph) return;
  const name=String(value||'').trim();
  if(!name){ if(el) el.value=ph.name||''; return; }
  if(name===ph.name) return;
  ph.name=name;
  saveAppState();
}

function openPreviewLevelModal(pid,lid){
  const ph=normalizePreviewPhases(getCurrentPage()).find(p=>p.id===pid);
  const lv=ph&&ph.levels.find(l=>l.id===lid);
  if(!lv) return;
  document.getElementById('previewLevelPhaseId').value=pid;
  document.getElementById('previewLevelId').value=lid;
  document.getElementById('previewLevelName').value=lv.name||'';
  document.getElementById('previewLevelDesc').value=lv.description||'';
  const m=document.getElementById('previewLevelModal');
  if(m){ m.classList.remove('hidden'); m.classList.add('open'); }
}

function closePreviewLevelModal(){
  const m=document.getElementById('previewLevelModal');
  if(!m) return;
  m.classList.remove('open');
  setTimeout(()=>{ m.classList.add('hidden'); },200);
}

function savePreviewLevel(e){
  if(e) e.preventDefault();
  const pg=getCurrentPage();
  const ph=normalizePreviewPhases(pg).find(p=>p.id===document.getElementById('previewLevelPhaseId').value);
  const lv=ph&&ph.levels.find(l=>l.id===document.getElementById('previewLevelId').value);
  if(!lv){ closePreviewLevelModal(); return; }
  const name=String(document.getElementById('previewLevelName').value||'').trim();
  if(name) lv.name=name;
  lv.description=String(document.getElementById('previewLevelDesc').value||'');
  closePreviewLevelModal();
  saveAppState();
  renderDiagram();
  showToast('Zona di anteprima aggiornata','success');
}

function deletePreviewPhase(pid){
  const pg=getCurrentPage();
  const list=normalizePreviewPhases(pg);
  const ph=list.find(p=>p.id===pid);
  if(!ph) return;
  if(!confirm('Eliminare la fase di anteprima "'+(ph.name||'')+'"? Il diagramma reale non verrà toccato.')) return;
  pg.previewPhases=list.filter(p=>p.id!==pid);
  saveAppState();
  renderDiagram();
}

function deletePreviewLevel(pid,lid){
  const pg=getCurrentPage();
  const ph=normalizePreviewPhases(pg).find(p=>p.id===pid);
  if(!ph) return;
  ph.levels=ph.levels.filter(l=>l.id!==lid);
  saveAppState();
  renderDiagram();
}

function deletePreviewBox(pid,lid,bid){
  const pg=getCurrentPage();
  const ph=normalizePreviewPhases(pg).find(p=>p.id===pid);
  const lv=ph&&ph.levels.find(l=>l.id===lid);
  if(!lv) return;
  lv.boxes=lv.boxes.filter(b=>b.id!==bid);
  saveAppState();
  renderDiagram();
}

function openPreviewBoxModal(pid,lid,bid){
  const ph=normalizePreviewPhases(getCurrentPage()).find(p=>p.id===pid);
  const lv=ph&&ph.levels.find(l=>l.id===lid);
  const bx=lv&&lv.boxes.find(b=>b.id===bid);
  if(!bx) return;
  document.getElementById('previewBoxPhaseId').value=pid;
  document.getElementById('previewBoxLevelId').value=lid;
  document.getElementById('previewBoxId').value=bid;
  document.getElementById('previewBoxTitleInput').value=bx.title||'';
  document.getElementById('previewBoxDesc').value=bx.description||'';
  const m=document.getElementById('previewBoxModal');
  if(m){ m.classList.remove('hidden'); m.classList.add('open'); }
}

function closePreviewBoxModal(){
  const m=document.getElementById('previewBoxModal');
  if(!m) return;
  m.classList.remove('open');
  setTimeout(()=>{ m.classList.add('hidden'); },200);
}

function savePreviewBox(e){
  if(e) e.preventDefault();
  const pg=getCurrentPage();
  const ph=normalizePreviewPhases(pg).find(p=>p.id===document.getElementById('previewBoxPhaseId').value);
  const lv=ph&&ph.levels.find(l=>l.id===document.getElementById('previewBoxLevelId').value);
  const bx=lv&&lv.boxes.find(b=>b.id===document.getElementById('previewBoxId').value);
  if(!bx){ closePreviewBoxModal(); return; }
  const title=String(document.getElementById('previewBoxTitleInput').value||'').trim();
  bx.title=title||bx.title||'Modifica';
  bx.description=String(document.getElementById('previewBoxDesc').value||'');
  closePreviewBoxModal();
  saveAppState();
  renderDiagram();
  showToast('Bozza di anteprima aggiornata','success');
}

function previewActivationBlockers(pg,req){
  const list=normalizePreviewPhases(pg);
  const mode=(req&&req.mode)||'all';
  const destination=(req&&req.destination==='last')?'last':'new';
  const blockers=[];
  let moved=[], zones=[];
  if(mode==='all'){
    moved=list.slice();
    if(!moved.length) blockers.push('Non ci sono fasi di anteprima da attivare.');
  } else if(mode==='zone'){
    if(!list.length){
      blockers.push('Non ci sono zone di anteprima da attivare.');
    } else {
      const ph=list[0];
      const lv=ph.levels[0];
      if(!lv){
        blockers.push('La fase «'+ph.name+'» non ha zone.');
      } else if(ph.id!==req.phaseId || lv.id!==req.levelId){
        blockers.push('Si attiva per prima la zona «'+lv.name+'» della fase «'+ph.name+'»: le zone successive restano in anteprima.');
      } else {
        zones=[{phase:ph,level:lv}];
      }
    }
  } else {
    if(!list.length) blockers.push('Non ci sono fasi di anteprima da attivare.');
    else if(list[0].id!==req.phaseId) blockers.push('Solo la prima fase di anteprima può essere attivata. Attiva prima «'+list[0].name+'».');
    else moved=[list[0]];
  }
  const realPhases=Array.isArray(pg.phases)?pg.phases:[];
  const anchor=realPhases[realPhases.length-1]||null;
  if(!anchor){
    blockers.push('Il diagramma reale non ha fasi.');
  } else {
    const anchorLevel=anchor.levels&&anchor.levels.length?anchor.levels[anchor.levels.length-1]:null;
    const active=anchorLevel?(anchorLevel.boxes||[]).filter(b=>normalizeStatus(b.status)!=='failed').length:0;
    if(!anchorLevel) blockers.push('L\'ultima fase reale «'+anchor.name+'» non ha zone.');
    else if(active===0) blockers.push('L\'ultima zona reale «'+anchorLevel.name+'» non ha modifiche attive: l\'anteprima non avrebbe parti da cui partire.');
  }
  moved.forEach(ph=>{
    if(!ph.levels.length) blockers.push('La fase «'+ph.name+'» non ha zone.');
    ph.levels.forEach(lv=>{
      if(!lv.boxes.length) blockers.push('La zona «'+lv.name+'» della fase «'+ph.name+'» non ha modifiche: le parti non potrebbero proseguire.');
    });
  });
  if(mode==='zone'){
    zones.forEach(z=>{
      if(!(z.level.boxes||[]).length) blockers.push('La zona «'+z.level.name+'» non ha modifiche: le parti non potrebbero proseguire.');
    });
    if(destination==='last' && realPhases.length<2){
      blockers.push('La fase 0 non può ricevere altre zone: scegli «In una nuova fase del diagramma».');
    }
  }
  return {blockers,moved,zones,anchor,destination,anchorName:anchor?anchor.name:''};
}

function simulatePreviewActivation(req){
  const pg=getCurrentPage();
  const base=previewActivationBlockers(pg,req);
  const mode=(req&&req.mode)||'all';
  const destination=base.destination;
  if(base.blockers.length) return {blockers:base.blockers,mode,destination,anchorName:base.anchorName};
  const pages=appState.pages;
  let clones=null;
  try{ clones=JSON.parse(JSON.stringify(pages)); }catch(e){ return {blockers:['Simulazione non disponibile: stato non serializzabile.']}; }
  const idx=pages.indexOf(pg);
  if(idx<0||!clones[idx]) return {blockers:['Simulazione non disponibile per questa pagina.']};
  const cpg=clones[idx];
  const movedLevels=[];
  let targetPhase=null, sourceZoneName='';
  if(mode==='zone'){
    const src=base.zones[0];
    const ph=cpg.previewPhases.find(p=>p.id===src.phase.id);
    const lv=ph&&ph.levels.find(l=>l.id===src.level.id);
    if(!ph||!lv) return {blockers:['Zona di anteprima non trovata.']};
    sourceZoneName=lv.name||'';
    const phaseColor=ph.color||PREVIEW_PHASE_COLORS[0];
    ph.levels=ph.levels.filter(l=>l.id!==lv.id);
    if(!ph.levels.length) cpg.previewPhases=cpg.previewPhases.filter(p=>p.id!==ph.id);
    movedLevels.push(lv);
    if(destination==='last'){
      targetPhase=cpg.phases[cpg.phases.length-1];
      targetPhase.levels.push(lv);
    } else {
      targetPhase={id:'sim_phase',name:'Fase '+cpg.phases.length,color:phaseColor,status:'todo',levels:[lv]};
      cpg.phases.push(targetPhase);
    }
  } else {
    const moved=mode==='all'?cpg.previewPhases.splice(0):[cpg.previewPhases.shift()];
    moved.forEach(ph=>{
      if(previewAutoPhaseName(ph)) ph.name='Fase '+cpg.phases.length;
      cpg.phases.push(ph);
      (ph.levels||[]).forEach(lv=>movedLevels.push(lv));
    });
    targetPhase=moved[0]||null;
  }
  const movedBoxIds=new Set();
  movedLevels.forEach(lv=>(lv.boxes||[]).forEach(b=>movedBoxIds.add(b.id)));
  suppressAutoSave=true;
  appState.pages=clones;
  try{
    ensureAutomaticCombinations();
    ensurePartFileNames();
    recalculatePriorities(cpg);
  }catch(err){
    console.error(err);
  }finally{
    suppressAutoSave=false;
    appState.pages=pages;
  }
  const levelByBox=new Map();
  movedLevels.forEach(lv=>(lv.boxes||[]).forEach(b=>levelByBox.set(b.id,lv.id)));
  const newParts=(cpg.connections||[]).filter(c=>!c.disconnected&&levelByBox.has(c.targetBoxId));
  const zones=new Set(newParts.map(c=>levelByBox.get(c.targetBoxId)));
  const names=[...new Set(newParts.map(c=>String(c.file||'').trim()).filter(Boolean))].slice(0,5);
  return {
    blockers:[],
    mode,
    destination,
    newParts:newParts.length,
    zoneCount:zones.size,
    names,
    remaining:cpg.previewPhases.length,
    anchorName:base.anchorName,
    sourceZoneName,
    targetPhaseName:targetPhase?targetPhase.name:''
  };
}

function previewAutoPhaseName(ph){
  return /^\s*anteprima\s+\d+\s*$/i.test(String(ph&&ph.name||''));
}

let pendingPreviewAttach=null;

function renderPreviewAttachConfirm(info,req){
  const mode=(req&&req.mode)||'all';
  const destination=(info&&info.destination)||((req&&req.destination==='last')?'last':'new');
  const title=document.getElementById('previewAttachTitle');
  const intro=document.getElementById('previewAttachIntro');
  const details=document.getElementById('previewAttachDetails');
  const btn=document.getElementById('previewAttachConfirmBtn');
  const destWrap=document.getElementById('previewAttachDestinationWrap');
  const destSelect=document.getElementById('previewAttachDestination');
  const destHint=document.getElementById('previewAttachDestinationHint');
  const blocked=!info||(info.blockers&&info.blockers.length>0);
  if(title) title.textContent=blocked?'Anteprima non attivabile':(mode==='all'?'Attivare tutta la catena di anteprima?':(mode==='zone'?'Attivare questa zona di anteprima?':'Attivare questa fase di anteprima?'));
  if(destWrap) destWrap.classList.toggle('hidden',mode!=='zone'||blocked);
  if(destSelect&&mode==='zone'){
    destSelect.value=destination;
    if(destSelect.options[1]) destSelect.options[1].textContent='Dentro l\'ultima fase'+(info&&info.anchorName?' «'+info.anchorName+'»':'');
  }
  if(destHint){
    if(mode==='zone'&&!blocked){
      destHint.textContent=destination==='last'
        ? 'La zona si aggiunge in fondo alla fase «'+((info&&info.anchorName)||'')+'», come ultima zona.'
        : 'La zona diventa una nuova fase in fondo al diagramma.';
    } else {
      destHint.textContent='';
    }
  }
  if(intro){
    if(blocked){
      intro.innerHTML='Prima di attivare, sistema i punti qui sotto. Il diagramma reale non è stato modificato.';
    } else if(mode==='all'){
      intro.innerHTML='La catena di anteprima verrà agganciata dopo <b>'+escapeHtml(info.anchorName)+'</b>. Le parti verranno create come in una fase normale.';
    } else if(mode==='zone'){
      intro.innerHTML=destination==='last'
        ? 'La zona <b>'+escapeHtml(info.sourceZoneName||'')+'</b> verrà staccata dall\'anteprima e aggiunta in fondo alla fase <b>'+escapeHtml(info.anchorName)+'</b>.'
        : 'La zona <b>'+escapeHtml(info.sourceZoneName||'')+'</b> verrà staccata dall\'anteprima e diventerà una nuova fase dopo <b>'+escapeHtml(info.anchorName)+'</b>.';
    } else {
      intro.innerHTML='La prima fase di anteprima verrà agganciata dopo <b>'+escapeHtml(info.anchorName)+'</b>. Le fasi successive resteranno in anteprima.';
    }
  }
  let html='';
  if(blocked){
    html='<ul class="preview-blockers">'+(info?info.blockers:['Simulazione non disponibile.']).slice(0,8).map(t=>'<li>'+escapeHtml(t)+'</li>').join('')+'</ul>';
  } else {
    html+='<p class="form-section-text"><b>'+info.newParts+' '+(info.newParts===1?'parte verrà creata':'parti verranno create')+'</b> in <b>'+info.zoneCount+' '+(info.zoneCount===1?'zona':'zone')+'</b>.</p>';
    if(info.names.length){
      html+='<ul class="single-zone-changes">'+info.names.map(n=>'<li><span>Nuova parte</span> → <b>'+escapeHtml(n)+'</b></li>').join('')+'</ul>';
      if(info.newParts>info.names.length) html+='<p class="form-section-text">… e altre '+(info.newParts-info.names.length)+' parti.</p>';
    } else {
      html+='<p class="form-section-text">Nessuna nuova parte: verifica che la zona reale precedente abbia modifiche attive.</p>';
    }
    html+='<p class="form-section-text">'+(info.remaining
      ? 'Restano in anteprima <b>'+info.remaining+' '+(info.remaining===1?'fase':'fasi')+'</b>: continueranno al 50% di trasparenza e non genereranno parti finché non le attivi.'
      : 'Non restano fasi in anteprima: la catena è stata agganciata per intero.')+'</p>';
  }
  if(details) details.innerHTML=html;
  if(btn){
    btn.disabled=!!blocked;
    btn.textContent=mode==='all'?'Attiva tutto':(mode==='zone'?'Attiva zona':'Attiva fase');
  }
}

function openPreviewAttachModal(mode,phaseId,levelId){
  const normalized=mode==='zone'?'zone':(mode==='all'?'all':'one');
  const req={mode:normalized,phaseId:phaseId||null,levelId:levelId||null,destination:'new'};
  const info=simulatePreviewActivation(req);
  pendingPreviewAttach=req;
  pendingPreviewAttach.info=info;
  renderPreviewAttachConfirm(info,req);
  const m=document.getElementById('previewAttachModal');
  if(m){ m.classList.remove('hidden'); m.classList.add('open'); }
}

function setPreviewAttachDestination(destination){
  if(!pendingPreviewAttach||pendingPreviewAttach.mode!=='zone') return;
  pendingPreviewAttach.destination=destination==='last'?'last':'new';
  const info=simulatePreviewActivation(pendingPreviewAttach);
  pendingPreviewAttach.info=info;
  renderPreviewAttachConfirm(info,pendingPreviewAttach);
}

function closePreviewAttachModal(){
  const m=document.getElementById('previewAttachModal');
  if(m){ m.classList.remove('open'); setTimeout(()=>{ m.classList.add('hidden'); },200); }
  pendingPreviewAttach=null;
}

function confirmPreviewAttach(){
  const pending=pendingPreviewAttach;
  if(!pending) return;
  const pg=getCurrentPage();
  const check=previewActivationBlockers(pg,pending);
  if(check.blockers.length){
    pending.info={blockers:check.blockers,destination:check.destination};
    renderPreviewAttachConfirm(pending.info,pending);
    return;
  }
  const mode=pending.mode;
  const destination=check.destination;
  const movedBoxIds=new Set();
  let targetPhase=null;
  if(mode==='zone'){
    const src=check.zones[0];
    const ph=normalizePreviewPhases(pg).find(p=>p.id===src.phase.id);
    const lv=ph&&ph.levels.find(l=>l.id===src.level.id);
    if(!ph||!lv){ pendingPreviewAttach=null; closePreviewAttachModal(); return; }
    const phaseColor=ph.color||PREVIEW_PHASE_COLORS[0];
    ph.levels=ph.levels.filter(l=>l.id!==lv.id);
    if(!ph.levels.length) pg.previewPhases=pg.previewPhases.filter(p=>p.id!==ph.id);
    (lv.boxes||[]).forEach(b=>movedBoxIds.add(b.id));
    if(!lv.status) lv.status='todo';
    if(destination==='last'){
      targetPhase=pg.phases[pg.phases.length-1];
      targetPhase.levels.push(lv);
    } else {
      targetPhase={id:uid('phase'),name:'Fase '+pg.phases.length,color:phaseColor,status:'todo',levels:[lv]};
      pg.phases.push(targetPhase);
    }
  } else {
    const list=normalizePreviewPhases(pg);
    const moved=mode==='all'?list.splice(0,list.length):list.splice(0,1);
    moved.forEach(ph=>{
      if(previewAutoPhaseName(ph)) ph.name='Fase '+pg.phases.length;
      pg.phases.push(ph);
      if(!ph.status) ph.status='todo';
      (ph.levels||[]).forEach(lv=>{
        if(!lv.status) lv.status='todo';
        (lv.boxes||[]).forEach(b=>movedBoxIds.add(b.id));
      });
    });
    targetPhase=moved[0]||null;
  }
  pendingPreviewAttach=null;
  saveAppState();
  renderTabs();
  renderDiagram();
  closePreviewAttachModal();
  const created=pg.connections.filter(c=>!c.disconnected&&movedBoxIds.has(c.targetBoxId)).length;
  const label=mode==='zone'?'Zona attivata':(mode==='all'?'Catena attivata':'Fase attivata');
  showToast(label+': '+created+' nuove parti','success',3200);
  if(targetPhase) panToPhase(targetPhase.id);
}

let previewSectionCache=null;
function renderPreviewSection(container,pg){
  const list=normalizePreviewPhases(pg);
  let zoneCount=0, boxCount=0;
  // Firma leggera dell'anteprima: se nulla e' cambiato si riusa il nodo
  // gia' pronto invece di ricostruire e riparsare l'HTML a ogni render.
  let sig='';
  list.forEach(ph=>{
    sig+='P'+ph.id+'\u001f'+(ph.name||'')+'\u001f'+(ph.color||'')+'\u001e';
    (ph.levels||[]).forEach(lv=>{
      zoneCount++; boxCount+=(lv.boxes||[]).length;
      sig+='L'+lv.id+'\u001f'+(lv.name||'')+'\u001f'+(lv.description||'')+'\u001e';
      (lv.boxes||[]).forEach(b=>{ sig+='B'+b.id+'\u001f'+(b.title||'')+'\u001f'+(b.description||'')+'\u001e'; });
    });
  });
  sig+='\u001d'+((pg.phases||[]).map(p=>p.id).join(','));
  if(previewSectionCache && previewSectionCache.sig===sig){
    container.appendChild(previewSectionCache.el);
    return;
  }
  const section=document.createElement('section');
  section.className='preview-section';
  section.setAttribute('aria-label','Anteprima scollegata dal diagramma');
  const parts=[];
  parts.push(`<div class="preview-section-header">
    <div class="preview-section-heading">
      <span class="preview-eyebrow">ANTEPRIMA</span>
      <div class="preview-section-copy">
        <h3>Anteprima · scollegata dal diagramma</h3>
        <p>Fasi, zone e modifiche che non generano parti. Restano al 50% di trasparenza finché non le attivi: puoi attivare tutta la catena, una fase o una sola zona.</p>
      </div>
    </div>
    <div class="preview-section-actions">
      <span class="preview-counts">${list.length} fasi · ${zoneCount} zone · ${boxCount} modifiche · 0 parti</span>
      <button type="button" class="btn btn-secondary btn-sm" onclick="addPreviewPhase()">＋ Fase di anteprima</button>
      ${list.length?`<button type="button" class="btn btn-primary btn-sm" onclick="openPreviewAttachModal('all')">Attiva tutto</button>`:''}
    </div>
  </div>`);
  parts.push('<div class="preview-phases">');
  if(!list.length){
    parts.push('<div class="preview-empty"><b>Nessuna fase di anteprima.</b><span>Crea una fase, poi aggiungi zone e modifiche: resteranno collegate tra loro ma staccate dal diagramma reale.</span></div>');
  } else {
    list.forEach((ph,idx)=>{
      const phBoxes=(ph.levels||[]).reduce((n,lv)=>n+(lv.boxes||[]).length,0);
      const color=ph.color||PREVIEW_PHASE_COLORS[idx%PREVIEW_PHASE_COLORS.length];
      parts.push(`<div class="phase-block preview-phase-block" data-preview-phase-id="${ph.id}" style="--phase-color:${color}">
        <div class="phase-header">
          <div class="phase-header-top">
            <div class="flex items-center gap-2">
              <span class="phase-color-dot" style="background:${color}"></span>
              <input type="text" class="phase-name-input" value="${escapeHtml(ph.name||'')}" onchange="renamePreviewPhase('${ph.id}',this.value,this)" aria-label="Nome fase di anteprima">
              <span class="preview-phase-badge">ANTEPRIMA</span>
              <span class="phase-meta" title="Zone e modifiche in anteprima">0/${ph.levels.length} zone · 0/${phBoxes} mod.</span>
            </div>
            <div class="phase-actions preview-phase-actions">
              ${idx===0?`<button type="button" class="btn btn-primary btn-sm" onclick="openPreviewAttachModal('one','${ph.id}')">Attiva fase</button>`:'<span class="preview-waiting" title="Si attiva dopo la fase precedente">In attesa</span>'}
              <button type="button" class="btn btn-secondary btn-sm" onclick="addPreviewLevel('${ph.id}')"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-plus"></use></svg> Zona</button>
              <button type="button" class="icon-btn preview-delete" onclick="deletePreviewPhase('${ph.id}')" title="Elimina fase di anteprima" aria-label="Elimina fase di anteprima">${PREVIEW_TRASH_SVG}</button>
            </div>
          </div>
        </div>
        <div class="levels-container">`);
      if(!ph.levels.length){
        parts.push('<div class="preview-empty preview-level-empty">Nessuna zona. Aggiungine una per costruire la catena.</div>');
      } else {
        ph.levels.forEach((lv,lvIdx)=>{
          const lvBoxes=(lv.boxes||[]).length;
          parts.push(`<div class="level-block preview-level-block" data-preview-level-id="${lv.id}">
            <div class="level-header">
              <div class="level-head-left">
                <button type="button" class="level-title" onclick="openPreviewLevelModal('${ph.id}','${lv.id}')" title="Dettagli zona di anteprima"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-zone"></use></svg> ${escapeHtml(lv.name||'')}</button>
              </div>
              <div class="flex items-center gap-1">
                ${idx===0&&lvIdx===0?`<button type="button" class="btn btn-primary btn-sm" onclick="openPreviewAttachModal('zone','${ph.id}','${lv.id}')">Attiva zona</button>`:''}
                <button type="button" class="btn btn-secondary btn-sm" onclick="addPreviewBox('${ph.id}','${lv.id}')"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-plus"></use></svg> Modifica</button>
                <button type="button" class="btn btn-ghost btn-sm" onclick="deletePreviewLevel('${ph.id}','${lv.id}')" title="Elimina zona di anteprima" aria-label="Elimina zona di anteprima"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-trash"></use></svg></button>
              </div>
            </div>
            <div class="level-meta">${lvBoxes} ${lvBoxes===1?'modifica':'modifiche'} · 0 parti</div>
            ${lv.description?`<div class="level-desc">${escapeHtml(lv.description)}</div>`:''}
            <div class="boxes-container">`);
          if(!lv.boxes.length){
            parts.push('<div class="conn-message">Nessuna modifica in questa zona</div>');
          }
          lv.boxes.forEach(bx=>{
            parts.push(`<div class="box-card preview-box-card" role="button" tabindex="0" data-preview-box-id="${bx.id}" title="Modifica bozza di anteprima" onclick="openPreviewBoxModal('${ph.id}','${lv.id}','${bx.id}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openPreviewBoxModal('${ph.id}','${lv.id}','${bx.id}')}">
              <div class="box-header">
                <div class="box-title-row">
                  <span class="box-title">${escapeHtml(bx.title||'Modifica')}</span>
                  <div class="box-prio-wrap"><span class="prio-btn prio-readonly preview-prio" title="Anteprima: nessuna priorità né parti">—</span></div>
                </div>
                <div class="box-actions">
                  <button type="button" class="icon-btn icon-btn-danger" onclick="event.stopPropagation();deletePreviewBox('${ph.id}','${lv.id}','${bx.id}')" title="Elimina modifica di anteprima" aria-label="Elimina modifica di anteprima">${PREVIEW_TRASH_SVG}</button>
                </div>
              </div>
              ${bx.description?`<div class="box-desc">${escapeHtml(bx.description)}</div>`:''}
            </div>`);
          });
          parts.push('</div></div>');
        });
      }
      parts.push('</div></div>');
    });
  }
  parts.push('</div>');
  section.innerHTML=parts.join('');
  container.appendChild(section);
  previewSectionCache={sig, el:section};
}

const PREVIEW_ARROW_DEF='<marker id="preview-arrow" viewBox="0 0 7 7" refX="6" refY="3.5" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto"><path d="M0,0 L7,3.5 L0,7 Z" fill="#94a3b8"/></marker>';
const svgEscape=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
// Costruisce solo il markup delle connessioni di anteprima, senza toccare il
// DOM: le misure vengono lette prima di riscrivere lo SVG (un solo reflow).
function buildPreviewConnectionsMarkup(contRect,sc,pg){
  const list=(pg&&Array.isArray(pg.previewPhases))?pg.previewPhases:[];
  if(!list.length) return '';
  const localRect=el=>{
    const r=el.getBoundingClientRect();
    return {left:(r.left-contRect.left)/sc, top:(r.top-contRect.top)/sc, right:(r.right-contRect.left)/sc, bottom:(r.bottom-contRect.top)/sc, width:r.width/sc, height:r.height/sc};
  };
  const parts=[];
  const addLink=(x1,y1,x2,y2,label,vertical)=>{
    const d=vertical
      ? `M ${x1} ${y1} C ${x1} ${y1+Math.max(28,Math.abs(y2-y1)*.45)}, ${x2} ${y2-Math.max(28,Math.abs(y2-y1)*.45)}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${x1+Math.max(40,Math.abs(x2-x1)*.45)} ${y1}, ${x2-Math.max(40,Math.abs(x2-x1)*.45)} ${y2}, ${x2} ${y2}`;
    parts.push(`<path d="${d}" class="preview-connection-line" marker-end="url(#preview-arrow)"/>`);
    if(label){
      parts.push(`<text x="${Math.round((x1+x2)/2)}" y="${Math.round((y1+y2)/2-6)}" text-anchor="middle" class="preview-connection-label">${svgEscape(label)}</text>`);
    }
  };
  const realPhases=pg.phases||[];
  const lastReal=realPhases[realPhases.length-1];
  const root=document.getElementById('diagramContainer')||document;
  const firstEl=list[0]?root.querySelector(`[data-preview-phase-id="${list[0].id}"]`):null;
  if(lastReal&&firstEl){
    const realEl=root.querySelector(`.phase-block[data-phase-id="${lastReal.id}"]`);
    if(realEl){
      const a=localRect(realEl), b=localRect(firstEl);
      addLink(a.right,a.top+a.height/2,b.left,b.top+Math.min(40,b.height/2),'staccata',false);
    }
  }
  for(let i=0;i<list.length-1;i++){
    const aEl=root.querySelector(`[data-preview-phase-id="${list[i].id}"]`);
    const bEl=root.querySelector(`[data-preview-phase-id="${list[i+1].id}"]`);
    if(!aEl||!bEl) continue;
    const a=localRect(aEl), b=localRect(bEl);
    addLink(a.right,a.top+a.height/2,b.left,b.top+b.height/2,'collegata in anteprima',false);
  }
  if(!parts.length) return '';
  return '<g class="preview-connections">'+parts.join('')+'</g>';
}

// ===== RENDER DIAGRAM (HORIZONTAL) =====
function phaseProgressMeta(ph){
  const levels=(ph.levels||[]).filter(lv=>!isObligationLevel(lv));
  const doneLevels=levels.filter(x=>normalizeStatus(x.status)==='done').length;
  const doneBoxes=levels.reduce((n,x)=>n+(x.boxes||[]).filter(b=>normalizeStatus(b.status)==='done').length,0);
  const totalBoxes=levels.reduce((n,x)=>n+(x.boxes||[]).length,0);
  return `${doneLevels}/${levels.length} zone · ${doneBoxes}/${totalBoxes} mod.`;
}
function renderObligationLevel(container, pg, ph, lv, li){
  const obBox=obligationBoxOfLevel(lv);
  const canLeft=!!obligationMoveTarget(pg,lv.id,-1);
  const canRight=!!obligationMoveTarget(pg,lv.id,1);
  const lvBlock=document.createElement('div');
  lvBlock.className='level-block obligation-block';
  lvBlock.dataset.levelId=lv.id; lvBlock.dataset.phaseId=ph.id;
  lvBlock.innerHTML=`<div class="level-header obligation-header"><div class="level-head-left"><span class="obligation-badge" title="Modifica di obbligazione: tutte le strade passano di qui">◆ OBBLIGAZIONE</span></div><div class="flex items-center gap-1"><button type="button" class="btn btn-ghost btn-sm level-move-btn" onclick="moveObligationLevel('${ph.id}','${lv.id}',-1)" ${canLeft?'':'disabled'} title="Sposta l'obbligazione a sinistra" aria-label="Sposta obbligazione a sinistra">←</button><button type="button" class="btn btn-ghost btn-sm level-move-btn" onclick="moveObligationLevel('${ph.id}','${lv.id}',1)" ${canRight?'':'disabled'} title="Sposta l'obbligazione a destra" aria-label="Sposta obbligazione a destra">→</button><button type="button" class="btn btn-ghost btn-sm" onclick="deleteObligationLevel('${ph.id}','${lv.id}')" title="Elimina obbligazione" aria-label="Elimina obbligazione"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-trash"></use></svg></button></div></div>`;
  const boxesDiv=document.createElement('div'); boxesDiv.className='boxes-container';
  if(obBox){
    const boxDiv=document.createElement('div');
    boxDiv.className='box-card obligation-card'; boxDiv.id='card-'+obBox.id; boxDiv.dataset.boxId=obBox.id;
    boxDiv.innerHTML=`<div class="box-header obligation-card-header"><div class="box-title-row" onclick="openObligationModal('${obBox.id}')" title="Apri titolo e descrizione"><span class="box-title">${escapeHtml(obBox.title||'Obbligazione')}</span></div></div>${obBox.description?`<div class="box-desc">${escapeHtml(obBox.description)}</div>`:''}<div class="obligation-part" id="obligation-part-${obBox.id}"><span class="connector-dot connector-in" id="dot-in-obl-${obBox.id}" title="Ingresso di tutte le strade"></span><span class="connector-dot connector-out" id="dot-out-obl-${obBox.id}" title="Uscita di tutte le strade"></span><span class="obligation-part-label">Passaggio obbligatorio</span><span class="obligation-part-sub">tutte le strade passano di qui</span></div>`;
    boxesDiv.appendChild(boxDiv);
  }
  lvBlock.appendChild(boxesDiv);
  container.appendChild(lvBlock);
}
// ===== CONFRONTO PARTI (SEGNO MENO) =====
// Il segno "−" sulle parti Fatte le aggiunge o le toglie dal confronto.
// Si confrontano solo parti Fatte della stessa zona: la barra in basso apre
// un riquadro con il mini diagramma delle strade, il punto di separazione,
// le modifiche diverse e la tabella di tutti i parametri.
let compareSelection=[];
let compareModalOpen=false;
const COMPARE_MAX=8;
const COMPARE_LANE_COLORS=['#38bdf8','#f472b6','#facc15','#a78bfa','#34d399','#fb923c','#22d3ee','#e879f9'];
function compareClip(text,max){
  const s=String(text==null?'':text);
  return s.length>max ? s.slice(0,max-1)+'…' : s;
}
function pruneCompareSelection(pg){
  if(!compareSelection.length) return false;
  const conns=(pg && Array.isArray(pg.connections))?pg.connections:[];
  const byId=new Map(conns.map(c=>[c.id,c]));
  const index=buildBoxIndex(pg);
  let zoneId=null;
  const kept=[];
  compareSelection.forEach(id=>{
    const c=byId.get(id);
    if(!c || normalizeStatus(c.status)!=='done') return;
    const info=index.get(c.targetBoxId);
    if(!info || !info.level) return;
    if(zoneId==null) zoneId=info.level.id;
    if(info.level.id!==zoneId) return;
    kept.push(id);
  });
  const changed=kept.length!==compareSelection.length;
  compareSelection=kept;
  return changed;
}
function comparePartButtonMarkup(cn){
  if(normalizeStatus(cn && cn.status)!=='done') return '';
  const active=compareSelection.includes(cn.id);
  const label=active?'Togli dal confronto':'Aggiungi al confronto (segno meno)';
  return `<button type="button" class="compare-btn${active?' active':''}" onclick="event.stopPropagation();toggleComparePart('${cn.id}')" title="${label}" aria-label="${label}" aria-pressed="${active}">−</button>`;
}
function syncCompareCard(cid){
  const el=document.getElementById('space-'+cid);
  if(!el) return;
  const active=compareSelection.includes(cid);
  el.classList.toggle('compare-selected',active);
  const btn=el.querySelector('.compare-btn');
  if(btn){
    btn.classList.toggle('active',active);
    btn.setAttribute('aria-pressed',active?'true':'false');
    const label=active?'Togli dal confronto':'Aggiungi al confronto (segno meno)';
    btn.title=label; btn.setAttribute('aria-label',label);
  }
  // La firma deve restare allineata al DOM toccato a mano, altrimenti un
  // aggiornamento incrementale successivo potrebbe saltare questa scheda.
  el.__renderSig=el.outerHTML;
}
function toggleComparePart(cid){
  const pg=getCurrentPage();
  const conns=(pg && Array.isArray(pg.connections))?pg.connections:[];
  const c=conns.find(x=>x.id===cid);
  if(!c || normalizeStatus(c.status)!=='done'){ showToast('Puoi confrontare solo parti Fatte','info'); return; }
  const index=buildBoxIndex(pg);
  const info=index.get(c.targetBoxId);
  if(!info || !info.level) return;
  const pos=compareSelection.indexOf(cid);
  if(pos>=0){
    compareSelection.splice(pos,1);
  }else{
    if(compareSelection.length>=COMPARE_MAX){
      showToast('Puoi confrontare al massimo '+COMPARE_MAX+' parti alla volta','info');
      return;
    }
    if(compareSelection.length){
      const first=conns.find(x=>x.id===compareSelection[0]);
      const firstInfo=first?index.get(first.targetBoxId):null;
      if(firstInfo && firstInfo.level.id!==info.level.id){
        showToast('Scegli parti Fatte della stessa zona: '+firstInfo.level.name,'error');
        return;
      }
    }
    compareSelection.push(cid);
  }
  syncCompareCard(cid);
  updateCompareBar();
  if(compareModalOpen) renderCompareModal();
}
function clearCompareSelection(){
  if(!compareSelection.length) return;
  const ids=compareSelection.slice();
  compareSelection=[];
  ids.forEach(syncCompareCard);
  updateCompareBar();
  if(compareModalOpen) closeCompareModal();
}
function updateCompareBar(){
  const bar=document.getElementById('compareBar');
  if(!bar) return;
  const n=compareSelection.length;
  bar.classList.toggle('hidden', n===0);
  const count=document.getElementById('compareCount');
  if(count) count.textContent=String(n);
  const hint=document.getElementById('compareHint');
  if(hint){
    let zoneName='';
    if(n>0){
      const pg=getCurrentPage();
      const first=((pg && pg.connections)||[]).find(x=>x.id===compareSelection[0]);
      const info=first?buildBoxIndex(pg).get(first.targetBoxId):null;
      zoneName=info&&info.level?info.level.name:'';
    }
    hint.textContent = n===0 ? '' : (' · '+(zoneName?zoneName+' · ':'')+(n===1?'scegli almeno un\'altra parte Fatta':'pronte da confrontare'));
  }
  const openBtn=document.getElementById('compareOpenBtn');
  if(openBtn) openBtn.disabled=n<2;
}
function openCompareModal(){
  pruneCompareSelection(getCurrentPage());
  updateCompareBar();
  if(compareSelection.length<2){ showToast('Seleziona almeno due parti Fatte della stessa zona con il segno −','info'); return; }
  const m=document.getElementById('compareModal');
  if(!m) return;
  closeAllPriorityMenus();
  compareModalOpen=true;
  renderCompareModal();
  m.classList.remove('hidden');
  m.classList.add('open');
}
function closeCompareModal(){
  compareModalOpen=false;
  const m=document.getElementById('compareModal');
  if(!m) return;
  m.classList.remove('open');
  setTimeout(()=>{ if(!compareModalOpen) m.classList.add('hidden'); }, 220);
}
// Catena della parte dalla radice fino alla parte scelta, senza le soste
// obbligatorie (che sono uguali per tutte le strade e sporcherebbero il disegno).
function compareChainFor(pg, cid, lookup){
  if(!lookup.connById) lookup.connById=new Map((pg.connections||[]).map(c=>[c.id,c]));
  const connById=lookup.connById;
  const raw=tracePathToRoot(cid,pg,lookup,connById).slice().reverse();
  const nodes=[];
  raw.forEach(id=>{
    const c=connById.get(id);
    if(!c) return;
    const info=lookup.index.get(c.targetBoxId)||null;
    if(info && (isObligationBox(info.box) || isObligationLevel(info.level))) return;
    nodes.push({id, conn:c, info, box:info?info.box:null, level:info?info.level:null, phase:info?info.phase:null, file:c.file||'script.py', status:normalizeStatus(c.status)});
  });
  if(!nodes.length){
    const c=connById.get(cid);
    if(c){
      const info=lookup.index.get(c.targetBoxId)||null;
      nodes.push({id:cid, conn:c, info, box:info?info.box:null, level:info?info.level:null, phase:info?info.phase:null, file:c.file||'script.py', status:normalizeStatus(c.status)});
    }
  }
  return nodes;
}
// Nel mini diagramma una parte è riconosciuta dal nome della modifica, ma le
// zone restano distinte: due passi con lo stesso nome in zone diverse sono
// parti diverse e vanno in colonne diverse. Il nome del file non conta per
// l'identità: resta come informazione.
function compareStepZone(n){
  const ph=n&&n.phase?n.phase:null;
  const lv=n&&n.level?n.level:null;
  const phaseName=ph&&ph.name?String(ph.name):'';
  const zoneName=lv&&lv.name?String(lv.name):'';
  const phaseKey=ph&&ph.id?String(ph.id):('p:'+phaseName);
  const zonePart=lv&&lv.id?String(lv.id):('l:'+zoneName);
  return {key:phaseKey+'|'+zonePart, phase:phaseName, zone:zoneName};
}
function compareStepKey(n){
  if(!n) return '';
  const title=(n.box && n.box.title!=null) ? String(n.box.title).trim() : '';
  if(!title) return 'conn:'+n.id;
  return 'mod:'+title+'|z:'+compareStepZone(n).key;
}
// Passi consecutivi con lo stesso nome di modifica nella stessa zona
// diventano un passo solo.
function compareCollapseSteps(nodes){
  const out=[];
  (nodes||[]).forEach(n=>{
    const key=compareStepKey(n);
    const last=out[out.length-1];
    if(last && last.key===key){ last.nodes.push(n); return; }
    const title=(n.box && n.box.title!=null) ? String(n.box.title) : '—';
    const zi=compareStepZone(n);
    out.push({key, title, zoneKey:zi.key, nodes:[n]});
  });
  return out;
}
// Allinea le strade per nome di modifica e zona: lo stesso nome nella stessa
// zona finisce nella stessa colonna anche se le strade hanno passi in più o in
// meno. Ogni colonna contiene una sola zona: se due strade hanno zone diverse
// nello stesso punto, la colonna si divide in due.
function compareAlignSteps(laneSteps){
  if(!laneSteps.length) return [];
  const zoneOrder=new Map();
  laneSteps.forEach(seq=>seq.forEach(s=>{ if(s.zoneKey && !zoneOrder.has(s.zoneKey)) zoneOrder.set(s.zoneKey,zoneOrder.size); }));
  const copyCol=col=>({cells:new Map(col.cells),keys:new Set(col.keys),zoneKey:col.zoneKey||''});
  const colFromStep=(step,li)=>({cells:new Map([[li,step]]),keys:new Set([step.key]),zoneKey:step.zoneKey||''});
  let columns=laneSteps[0].map(s=>colFromStep(s,0));
  for(let li=1; li<laneSteps.length; li++){
    const seq=laneSteps[li];
    const n=seq.length, m=columns.length;
    const dp=Array.from({length:n+1},()=>new Array(m+1).fill(0));
    for(let i=n-1;i>=0;i--){
      for(let j=m-1;j>=0;j--){
        if(columns[j].keys.has(seq[i].key)) dp[i][j]=dp[i+1][j+1]+1;
        else dp[i][j]=Math.max(dp[i+1][j],dp[i][j+1]);
      }
    }
    const anchors=[];
    let i=0, j=0;
    while(i<n && j<m){
      if(columns[j].keys.has(seq[i].key)){ anchors.push([i,j]); i++; j++; }
      else if(dp[i+1][j]>=dp[i][j+1]) i++;
      else j++;
    }
    const merged=[];
    let pi=-1, pj=-1;
    const addGap=(a0,b0,a1,b1)=>{
      const len0=b0-a0, len1=b1-a1, cnt=Math.max(len0,len1);
      for(let k=0;k<cnt;k++){
        const step=k<len0?seq[a0+k]:null;
        const col=k<len1?columns[a1+k]:null;
        if(col){
          const copy=copyCol(col);
          if(step){ copy.cells.set(li,step); copy.keys.add(step.key); }
          merged.push(copy);
        }else{
          merged.push(colFromStep(step,li));
        }
      }
    };
    anchors.forEach(([ai,aj])=>{
      addGap(pi+1,ai,pj+1,aj);
      const col=copyCol(columns[aj]);
      col.cells.set(li,seq[ai]);
      col.keys.add(seq[ai].key);
      merged.push(col);
      pi=ai; pj=aj;
    });
    addGap(pi+1,n,pj+1,m);
    columns=compareSplitZoneColumns(merged,zoneOrder);
  }
  return columns;
}
// Ogni colonna tiene una sola zona.
function compareSplitZoneColumns(columns,zoneOrder){
  const rank=zk=>zoneOrder.has(zk)?zoneOrder.get(zk):1e9;
  const out=[];
  columns.forEach(col=>{
    const byZone=new Map();
    col.cells.forEach((step,li)=>{
      const zk=step.zoneKey||'';
      if(!byZone.has(zk)) byZone.set(zk,new Map());
      byZone.get(zk).set(li,step);
    });
    if(byZone.size<=1){ out.push(col); return; }
    const zones=[...byZone.keys()].sort((a,b)=>rank(a)-rank(b));
    zones.forEach(zk=>{
      const cells=byZone.get(zk), keys=new Set();
      cells.forEach(s=>keys.add(s.key));
      out.push({cells,keys,zoneKey:zk});
    });
  });
  return out;
}
// Dati visibili di un nodo: nomi file, fasi e zone di tutte le parti unite.
function compareGroupParts(g){
  const files=[], phases=[], zones=[];
  (g.raw||[]).forEach(entry=>{
    const n=entry.node||entry;
    if(!n) return;
    const f=n.file||'script.py';
    if(!files.includes(f)) files.push(f);
    const ph=n.phase&&n.phase.name?n.phase.name:'';
    if(ph && !phases.includes(ph)) phases.push(ph);
    const zn=n.level&&n.level.name?n.level.name:'';
    if(zn && !zones.includes(zn)) zones.push(zn);
  });
  return {files, phases, zones};
}
function compareGroupZoneText(g){
  const p=compareGroupParts(g);
  return [p.phases.join(' / '),p.zones.join(' / ')].filter(Boolean).join(' · ');
}
// Misura e a capo del testo: i nodi del mini diagramma mostrano tutte le
// scritte per intero, senza puntini di sospensione.
const COMPARE_FONT_SANS="system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
const COMPARE_FONT_MONO='ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
let compareMeasureCtx=null;
function compareFont(weight,size,mono){ return weight+' '+size+'px '+(mono?COMPARE_FONT_MONO:COMPARE_FONT_SANS); }
function compareTextWidth(text,font){
  if(!compareMeasureCtx){
    const c=document.createElement('canvas');
    compareMeasureCtx=c.getContext('2d');
  }
  compareMeasureCtx.font=font;
  return compareMeasureCtx.measureText(String(text==null?'':text)).width;
}
function compareWrapText(text,maxW,font){
  const clean=String(text==null?'':text).replace(/\s+/g,' ').trim();
  if(!clean) return [];
  const lines=[]; let cur='';
  const flush=()=>{ if(cur){ lines.push(cur); cur=''; } };
  clean.split(' ').forEach(word=>{
    const test=cur?cur+' '+word:word;
    if(compareTextWidth(test,font)<=maxW){ cur=test; return; }
    flush();
    if(compareTextWidth(word,font)<=maxW){ cur=word; return; }
    // Parola più lunga della colonna: si spezza per caratteri, senza perderne nessuno.
    let part='';
    for(const ch of word){
      if(part && compareTextWidth(part+ch,font)>maxW){ lines.push(part); part=ch; }
      else part+=ch;
    }
    cur=part;
  });
  flush();
  return lines;
}
function compareRoundedRectPath(ctx,x,y,w,h,r){
  const rr=Math.min(r,w/2,h/2);
  ctx.beginPath();
  ctx.moveTo(x+rr,y);
  ctx.lineTo(x+w-rr,y);
  ctx.quadraticCurveTo(x+w,y,x+w,y+rr);
  ctx.lineTo(x+w,y+h-rr);
  ctx.quadraticCurveTo(x+w,y+h,x+w-rr,y+h);
  ctx.lineTo(x+rr,y+h);
  ctx.quadraticCurveTo(x,y+h,x,y+h-rr);
  ctx.lineTo(x,y+rr);
  ctx.quadraticCurveTo(x,y,x+rr,y);
  ctx.closePath();
}
// ===== CONFRONTO: MINI DIAGRAMMA E PARAMETRI =====
// Mini diagramma compatto: una colonna per passo, una corsia per parte.
// I passi uguali in tutte le parti sono verdi, gli altri hanno il colore della
// parte. Il nome della zona sta sopra la colonna (una zona per colonna) e il
// nome file compare solo quando cambia. La linea tratteggiata segna il punto
// in cui le strade si separano.
function compareDiagramModel(laneCells, groupsByDepth, prefix, parts){
  const laneCount=laneCells.length;
  const cols=Math.max(groupsByDepth.length,1);
  const titleFont=compareFont(700,12,false);
  const fileFont=compareFont(600,9.5,true);
  const badgeFont=compareFont(800,9,false);
  const laneFileFont=compareFont(700,11,false);
  const laneBoxFont=compareFont(500,9.5,false);
  const MAX_TEXT_W=168;
  const PAD_TOP=8, PAD_BOTTOM=8;
  const TITLE_LH=15, FILE_LH=13;
  const LEFT_TEXT=21, RIGHT_PAD=10;
  const laneLast=laneCells.map(cells=>{ for(let k=cells.length-1;k>=0;k--){ if(cells[k]) return cells[k]; } return null; });
  const lastFileByLane=laneCells.map(()=>null);
  groupsByDepth.forEach((runs,d)=>{
    runs.forEach(r=>{
      const p=compareGroupParts(r);
      const shared=r.lanes.length===laneCount;
      r.depth=d;
      r.boxTitle=r.title;
      r.file=p.files.join(' · ');
      r.phaseName=p.phases.join(' / ');
      r.zoneName=p.zones.join(' / ');
      const n=r.raw[0]?r.raw[0].node:null;
      r.node=n;
      r.status=n?n.status:'';
      r.shared=shared;
      r.color=COMPARE_LANE_COLORS[r.lanes[0]%COMPARE_LANE_COLORS.length];
      r.isSelected=r.lanes.some(li=>laneLast[li]===r);
      r.titleLines=compareWrapText(r.boxTitle,MAX_TEXT_W,titleFont);
      const singleFile=p.files.length===1?p.files[0]:'';
      // Un nodo condiviso con file diversi resta compatto: l'elenco completo è nel tooltip.
      const fileText=p.files.length>1 ? (p.files.length+' file diversi') : singleFile;
      r.showFile=!!fileText && !(singleFile && r.lanes.every(li=>lastFileByLane[li]===singleFile));
      r.fileLines=r.showFile?compareWrapText(fileText,MAX_TEXT_W,fileFont):[];
      r.lanes.forEach(li=>{ lastFileByLane[li]=p.files.length===1?p.files[0]:('mix:'+r.file); });
      const widths=[].concat(
        r.titleLines.map(l=>compareTextWidth(l,titleFont)),
        r.fileLines.map(l=>compareTextWidth(l,fileFont))
      );
      const maxLineW=widths.length?Math.max(...widths):0;
      r.badgeText=shared?'':r.lanes.map(li=>li+1).join(',');
      r.badgeW=shared?0:Math.max(20,Math.ceil(compareTextWidth(r.badgeText,badgeFont))+10);
      r.badgeH=15;
      r.w=Math.min(MAX_TEXT_W,Math.ceil(maxLineW))+LEFT_TEXT+RIGHT_PAD+(r.badgeW?Math.max(0,r.badgeW-2):0);
      r.fileTop=PAD_TOP+r.titleLines.length*TITLE_LH+(r.fileLines.length?3:0);
      r.h=PAD_TOP+r.titleLines.length*TITLE_LH+(r.fileLines.length?3+r.fileLines.length*FILE_LH:0)+PAD_BOTTOM;
    });
  });
  // Etichette delle corsie: numero colorato, nome del file e modifica finale.
  const LANE_LABEL_TEXT_W=124;
  let laneLabelTextMax=0;
  const laneLabels=parts.map((part,li)=>{
    const lastNode=part.nodes[part.nodes.length-1];
    const file=lastNode?(lastNode.file||'script.py'):'—';
    const boxTitle=lastNode&&lastNode.box?lastNode.box.title:'';
    const color=COMPARE_LANE_COLORS[li%COMPARE_LANE_COLORS.length];
    const fileLines=compareWrapText(file,LANE_LABEL_TEXT_W,laneFileFont);
    const titleLines=boxTitle?compareWrapText(boxTitle,LANE_LABEL_TEXT_W,laneBoxFont):[];
    fileLines.map(l=>compareTextWidth(l,laneFileFont)).concat(titleLines.map(l=>compareTextWidth(l,laneBoxFont))).forEach(w=>{ if(w>laneLabelTextMax) laneLabelTextMax=w; });
    return {index:li+1,color,file,boxTitle,fileLines,titleLines};
  });
  const laneLabelTextX=31;
  const left=laneLabelTextX+Math.ceil(laneLabelTextMax)+20;
  const colGap=34;
  const colNodeW=[], colX=[];
  let cursor=left;
  for(let d=0; d<cols; d++){
    const groups=groupsByDepth[d]||[];
    const mw=Math.max(136,...groups.map(r=>r.w));
    colNodeW.push(mw);
    colX.push(cursor);
    cursor+=mw+colGap;
  }
  const width=Math.ceil(colX[cols-1]+colNodeW[cols-1]+16);
  // Intestazioni delle colonne: una zona per colonna, con la fase sopra.
  const zoneHdrFont=compareFont(800,11,false);
  const phaseHdrFont=compareFont(700,9.5,false);
  const HDR_TOP=24;
  const colMeta=groupsByDepth.map(gs=>{
    const g=gs&&gs[0]?gs[0]:null;
    if(!g) return {zoneName:'',phaseName:'',phaseId:''};
    const p=compareGroupParts(g);
    return {zoneName:p.zones.join(' / '),phaseName:p.phases.join(' / '),phaseId:String(g.zoneKey||'').split('|')[0]};
  });
  const phaseBands=[];
  colMeta.forEach((cm,d)=>{
    if(!cm.phaseName) return;
    const last=phaseBands[phaseBands.length-1];
    if(last && last.phaseId===cm.phaseId && last.end===d-1){ last.end=d; last.x2=colX[d]+colNodeW[d]; return; }
    phaseBands.push({phaseId:cm.phaseId,name:cm.phaseName,start:d,end:d,x:colX[d],x2:colX[d]+colNodeW[d],y:HDR_TOP});
  });
  let phaseRowH=0;
  phaseBands.forEach(b=>{
    b.w=b.x2-b.x;
    b.lines=compareWrapText(b.name,b.w-10,phaseHdrFont);
    b.h=Math.max(1,b.lines.length)*12+6;
    if(b.h>phaseRowH) phaseRowH=b.h;
  });
  if(phaseBands.length) phaseRowH+=5;
  const colHeaders=colMeta.map((cm,d)=>({
    x:colX[d], w:colNodeW[d], y:HDR_TOP+phaseRowH, zone:cm.zoneName,
    lines:cm.zoneName?compareWrapText(cm.zoneName,colNodeW[d]-4,zoneHdrFont):[]
  }));
  let zoneRowH=0;
  colHeaders.forEach(h=>{ const hh=h.lines.length*13; if(hh>zoneRowH) zoneRowH=hh; });
  let maxNodeH=0;
  groupsByDepth.forEach(runs=>runs.forEach(r=>{ if(r.h>maxNodeH) maxNodeH=r.h; }));
  const laneH=Math.max(58,maxNodeH+14);
  const top=zoneRowH?Math.ceil(HDR_TOP+phaseRowH+zoneRowH+8):42;
  // I nodi di una colonna non si sovrappongono.
  let maxBottom=top+laneCount*laneH;
  groupsByDepth.forEach((groups,d)=>{
    let prevBottom=-Infinity;
    groups.forEach(r=>{
      const min=Math.min(...r.lanes), max=Math.max(...r.lanes);
      const desired=top+((min+max+1)/2)*laneH-r.h/2;
      const y=Math.max(desired,prevBottom+8);
      r.x=colX[d];
      r.y=y;
      r.cy=y+r.h/2;
      prevBottom=y+r.h;
      if(prevBottom>maxBottom) maxBottom=prevBottom;
    });
  });
  const height=Math.ceil(maxBottom+10);
  // Archi: ogni corsia collega i propri passi in ordine; se più corsie fanno
  // lo stesso tratto resta una linea sola.
  const edgeMap=new Map();
  laneCells.forEach((cells,li)=>{
    let prev=null;
    cells.forEach(cur=>{
      if(!cur) return;
      if(prev && prev!==cur){
        const key=prev.uid+'>'+cur.uid;
        let e=edgeMap.get(key);
        if(!e){ e={a:prev,b:cur,lanes:[]}; edgeMap.set(key,e); }
        if(!e.lanes.includes(li)) e.lanes.push(li);
      }
      prev=cur;
    });
  });
  const edges=[];
  edgeMap.forEach(e=>{ edges.push({a:e.a,b:e.b,lanes:e.lanes,shared:e.lanes.length===laneCount}); });
  let marker=null;
  if(prefix<cols){
    const markerX=prefix===0 ? left-12 : colX[prefix]-colGap/2;
    marker={x:markerX,label:prefix===0?"Diverse dall'inizio":'Qui si separano'};
  }
  const runs=[];
  groupsByDepth.forEach(runsAtD=>runsAtD.forEach(r=>runs.push(r)));
  return {laneCount,cols,prefix,width,height,left,top,laneH,laneLabels,laneLabelTextX,marker,runs,edges,colHeaders,phaseBands};
}
function compareDiagramSvg(m){
  const out=[];
  out.push(`<svg class="compare-diagram" width="${m.width}" height="${m.height}" viewBox="0 0 ${m.width} ${m.height}" role="img" aria-label="Mini diagramma delle strade percorse">`);
  m.laneLabels.forEach((lb,li)=>{
    const cy=m.top+(li+0.5)*m.laneH;
    const blockH=lb.fileLines.length*13+lb.titleLines.length*12;
    let ty=cy-blockH/2;
    out.push(`<g><circle cx="${m.laneLabelTextX-14}" cy="${cy}" r="8.5" fill="${lb.color}"/><text x="${m.laneLabelTextX-14}" y="${cy+3}" text-anchor="middle" font-size="9.5" font-weight="800" fill="#06101f" font-family="${COMPARE_FONT_SANS}">${lb.index}</text>`);
    lb.fileLines.forEach(l=>{ out.push(`<text x="${m.laneLabelTextX}" y="${ty+9.5}" font-size="11" font-weight="700" fill="#e8f0fb" font-family="${COMPARE_FONT_SANS}">${escapeHtml(l)}</text>`); ty+=13; });
    lb.titleLines.forEach(l=>{ out.push(`<text x="${m.laneLabelTextX}" y="${ty+8.5}" font-size="9.5" fill="#93a6c4" font-family="${COMPARE_FONT_SANS}">${escapeHtml(l)}</text>`); ty+=12; });
    out.push('</g>');
  });
  m.edges.forEach(e=>{
    const a=e.a, b=e.b;
    const x1=a.x+a.w, y1=a.cy, x2=b.x, y2=b.cy;
    const t=Math.max(16,(x2-x1)*0.45);
    const common=e.shared||e.lanes.length>1;
    const color=common?'#4ade80':COMPARE_LANE_COLORS[e.lanes[0]%COMPARE_LANE_COLORS.length];
    out.push(`<path d="M ${x1} ${y1} C ${x1+t} ${y1}, ${x2-t} ${y2}, ${x2} ${y2}" fill="none" stroke="${color}" stroke-width="${e.shared?2.2:1.8}" stroke-linecap="round" opacity="${e.shared?0.9:0.8}"/>`);
  });
  (m.phaseBands||[]).forEach(b=>{
    out.push(`<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="5" fill="rgba(148,163,184,.12)"/>`);
    b.lines.forEach((l,i)=>{ out.push(`<text x="${b.x+5}" y="${b.y+11+i*12}" font-size="9.5" font-weight="700" fill="#9fb2cf" font-family="${COMPARE_FONT_SANS}">${escapeHtml(l)}</text>`); });
  });
  (m.colHeaders||[]).forEach(h=>{
    h.lines.forEach((l,i)=>{ out.push(`<text x="${h.x+h.w/2}" y="${h.y+10+i*13}" text-anchor="middle" font-size="11" font-weight="800" fill="#cbd5e1" font-family="${COMPARE_FONT_SANS}">${escapeHtml(l)}</text>`); });
  });
  if(m.marker){
    const mx=m.marker.x;
    out.push(`<line x1="${mx}" y1="22" x2="${mx}" y2="${m.height-6}" stroke="#f59e0b" stroke-width="1.3" stroke-dasharray="4 4" opacity="0.7"/>`);
    out.push(`<text x="${mx}" y="13" text-anchor="middle" font-size="10" font-weight="700" fill="#fbbf24" font-family="${COMPARE_FONT_SANS}">${escapeHtml(m.marker.label)}</text>`);
  }
  m.runs.forEach(r=>{
    const tip=[r.boxTitle,r.file,r.phaseName,r.zoneName,statusLabel(r.status)].filter(Boolean).join(' · ');
    const statusColor=r.status==='done'?'#22c55e':r.status==='in-progress'?'#3b82f6':r.status==='failed'?'#ef4444':'#eab308';
    const stroke=r.isSelected?'#38bdf8':(r.shared?'#4ade80':r.color);
    const fill=r.shared?'rgba(34,197,94,.10)':'rgba(15,23,42,.96)';
    let g=`<g><title>${escapeHtml(tip)}</title>`;
    if(r.isSelected) g+=`<rect x="${r.x-2.5}" y="${r.y-2.5}" width="${r.w+5}" height="${r.h+5}" rx="11" fill="none" stroke="rgba(56,189,248,.38)" stroke-width="1.2"/>`;
    g+=`<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="${r.isSelected?2:1.4}"/>`;
    g+=`<circle cx="${r.x+11}" cy="${r.y+15}" r="3" fill="${statusColor}"/>`;
    let ty=r.y+19.5;
    r.titleLines.forEach(l=>{ g+=`<text x="${r.x+21}" y="${ty}" font-size="12" font-weight="700" fill="#e8f0fb" font-family="${COMPARE_FONT_SANS}">${escapeHtml(l)}</text>`; ty+=15; });
    ty=r.y+r.fileTop+9.5;
    r.fileLines.forEach(l=>{ g+=`<text x="${r.x+21}" y="${ty}" font-size="9.5" font-weight="600" fill="#9fb2cf" font-family="${COMPARE_FONT_MONO}">${escapeHtml(l)}</text>`; ty+=13; });
    if(r.badgeW){
      const bx=r.x+r.w-r.badgeW-5, by=r.y+5;
      g+=`<rect x="${bx}" y="${by}" width="${r.badgeW}" height="${r.badgeH}" rx="${r.badgeH/2}" fill="${r.color}"/><text x="${bx+r.badgeW/2}" y="${by+10.2}" text-anchor="middle" font-size="9" font-weight="800" fill="#06101f" font-family="${COMPARE_FONT_SANS}">${r.badgeText}</text>`;
    }
    g+='</g>';
    out.push(g);
  });
  out.push('</svg>');
  return out.join('');
}
function compareDiagramNote(dm){
  if(!dm.cols) return 'Nessun passo da mostrare.';
  if(dm.prefix>=dm.cols) return 'Percorso uguale in tutte le parti.';
  if(dm.prefix===0) return 'Nessun passo in comune: le strade partono da modifiche diverse.';
  return 'I primi '+dm.prefix+(dm.prefix===1?' passo è uguale':' passi sono uguali')+' in tutte le parti; poi le strade si separano.';
}
function compareDiagramLegendHtml(dm){
  const hasBadge=dm.runs.some(r=>!r.shared && r.badgeW>0);
  const hasSplit=dm.prefix<dm.cols;
  let html='<div class="compare-legend">';
  html+='<span class="compare-legend-item"><span class="compare-legend-swatch"></span>passo uguale in tutte le parti</span>';
  html+='<span class="compare-legend-item"><span class="compare-legend-swatch own"></span>passo della singola parte</span>';
  if(hasBadge) html+='<span class="compare-legend-item"><span class="compare-legend-badge">1,3</span>passo uguale nelle parti indicate</span>';
  if(hasSplit) html+='<span class="compare-legend-item"><span class="compare-legend-split"></span>punto di separazione</span>';
  html+='</div>';
  return html;
}
// Tabella parametri: righe con valori diversi e righe uguali in tutte le parti.
function compareTableModel(parts, lookup){
  const names=getGlobalNames().slice();
  let maxParams=names.length;
  parts.forEach(p=>{ if(Array.isArray(p.conn.tableValues)) maxParams=Math.max(maxParams,p.conn.tableValues.length); });
  const rows=[];
  const addRow=(label, vals)=>{
    const texts=vals.map(v=>(v==null||v==='')?'—':String(v));
    const counts=new Map();
    texts.forEach(t=>counts.set(t,(counts.get(t)||0)+1));
    const distinct=[...counts.keys()];
    const diff=distinct.length>1;
    const maxCount=Math.max(...counts.values());
    const modes=distinct.filter(t=>counts.get(t)===maxCount);
    const cellDiff=texts.map(t=>diff && (modes.length===1 ? t!==modes[0] : true));
    rows.push({label, texts, diff, cellDiff, hasValue:vals.some(v=>v!=null&&v!=='')});
  };
  addRow('Modifica', parts.map(p=>p.info&&p.info.box?p.info.box.title:'—'));
  addRow('Nome file', parts.map(p=>p.conn.file||'script.py'));
  addRow('Nome manuale', parts.map(p=>p.conn.fileManual ? ('Sì'+(p.conn.manualFile?' · '+p.conn.manualFile:'')) : 'No'));
  addRow('Priorità calcolata', parts.map(p=>(p.conn.priority==null||p.conn.priority==='')?'—':String(p.conn.priority)));
  addRow('Punteggio', parts.map(p=>p.conn.score==null?'—':normalizePartScore(p.conn.score)+' / 100'));
  addRow('Modifica sorgente', parts.map(p=>{ const src=p.conn.srcBoxId?lookup.index.get(p.conn.srcBoxId):null; return src&&src.box?src.box.title:'—'; }));
  addRow('Parte sorgente', parts.map(p=>{ const sp=sourcePartFromLookup(lookup,p.conn); if(!sp) return 'Nessuna (inizio)'; const si=lookup.index.get(sp.targetBoxId); return (sp.file||'script.py')+(si&&si.box?' · '+si.box.title:''); }));
  addRow('Note', parts.map(p=>p.conn.notes||''));
  addRow('Motivo fallimento', parts.map(p=>p.conn.failReason||''));
  for(let i=0;i<maxParams;i++){
    let label=names[i];
    if(!label){
      const found=parts.map(p=>(p.conn.tableValues&&p.conn.tableValues[i])||null).find(Boolean);
      label=(found&&found.name)?found.name:('Parametro '+(i+1));
    }
    addRow(label, parts.map(p=>{
      const tv=(p.conn.tableValues&&p.conn.tableValues[i])||null;
      return tv && tv.value!=null ? String(tv.value) : '';
    }));
  }
  const headers=parts.map((p,li)=>({
    index:li+1,
    color:COMPARE_LANE_COLORS[li%COMPARE_LANE_COLORS.length],
    file:p.conn.file||'script.py',
    boxTitle:p.info&&p.info.box?p.info.box.title:''
  }));
  const diffRows=rows.filter(r=>r.diff);
  const sameRows=rows.filter(r=>!r.diff && r.hasValue);
  return {rows, headers, diffRows, sameRows, diffCount:diffRows.length, rowCount:diffRows.length+sameRows.length};
}
function compareTableHtml(tm, rows, opts){
  const equal=!!(opts&&opts.equal);
  let html=`<div class="compare-table-wrap"><table class="compare-table${equal?' compare-table-equal':''}"><thead><tr><th class="compare-param-col">Parametro</th>`;
  html+=tm.headers.map(h=>`<th><span class="compare-col-head"><span class="compare-col-dot" style="background:${h.color}">${h.index}</span><span class="compare-col-name" title="${escapeHtml(h.file)}">${escapeHtml(h.file)}</span>${h.boxTitle?`<small title="${escapeHtml(h.boxTitle)}">${escapeHtml(h.boxTitle)}</small>`:''}</span></th>`).join('');
  html+='</tr></thead><tbody>';
  html+=rows.map(r=>{
    const cells=r.texts.map((t,ci)=>{
      const strong=r.diff && r.cellDiff[ci];
      return `<td${strong?' class="diff"':''}>${escapeHtml(t)}</td>`;
    }).join('');
    return `<tr class="${r.diff?'row-diff':''}"><th scope="row">${escapeHtml(r.label)}${r.diff?'<span class="compare-diff-dot" title="Valori diversi tra le parti">●</span>':''}</th>${cells}</tr>`;
  }).join('');
  html+='</tbody></table></div>';
  return html;
}
function compareCollectModel(){
  const pg=getCurrentPage();
  pruneCompareSelection(pg);
  updateCompareBar();
  const conns=(pg && Array.isArray(pg.connections))?pg.connections:[];
  const connById=new Map(conns.map(c=>[c.id,c]));
  const lookup=buildConnectionLookup(pg);
  lookup.connById=connById;
  const parts=[];
  compareSelection.forEach(cid=>{
    const conn=connById.get(cid);
    if(!conn) return;
    parts.push({cid, conn, info:lookup.index.get(conn.targetBoxId)||null, nodes:compareChainFor(pg,cid,lookup)});
  });
  if(parts.length<2) return null;
  const laneSteps=parts.map(p=>compareCollapseSteps(p.nodes));
  const columns=compareAlignSteps(laneSteps);
  const groupsByDepth=columns.map((col,d)=>{
    const map=new Map();
    col.cells.forEach((step,li)=>{
      let g=map.get(step.key);
      if(!g){ g={key:step.key,title:step.title,zoneKey:step.zoneKey||'',lanes:[],raw:[],depth:d}; map.set(step.key,g); }
      if(!g.lanes.includes(li)) g.lanes.push(li);
      step.nodes.forEach(n=>g.raw.push({lane:li,node:n}));
    });
    const groups=[...map.values()];
    groups.forEach(g=>g.lanes.sort((a,b)=>a-b));
    groups.sort((a,b)=>a.lanes[0]-b.lanes[0]||b.lanes.length-a.lanes.length);
    groups.forEach((g,gi)=>{ g.uid='c'+d+'_'+gi; });
    return groups;
  });
  const laneCells=parts.map((_,li)=>columns.map((col,d)=>{
    const step=col.cells.get(li);
    if(!step) return null;
    return groupsByDepth[d].find(g=>g.key===step.key)||null;
  }));
  let prefix=0;
  while(prefix<groupsByDepth.length){
    const gs=groupsByDepth[prefix];
    if(gs.length!==1 || gs[0].lanes.length!==parts.length) break;
    prefix++;
  }
  return {
    pg, parts, prefix, cols:groupsByDepth.length,
    diagram:compareDiagramModel(laneCells,groupsByDepth,prefix,parts),
    table:compareTableModel(parts,lookup)
  };
}
function compareSummaryHtml(model){
  const p0=model.parts[0];
  const info=p0?p0.info:null;
  const zone=[info&&info.phase&&info.phase.name,info&&info.level&&info.level.name].filter(Boolean).join(' · ')||'—';
  const tm=model.table, dm=model.diagram;
  const commonChip=model.prefix>=model.cols
    ? '<span class="compare-summary-chip ok">percorso uguale</span>'
    : (model.prefix>0
      ? `<span class="compare-summary-chip ok">${model.prefix} ${model.prefix===1?'passo in comune':'passi in comune'}</span>`
      : '<span class="compare-summary-chip">nessun passo in comune</span>');
  const diffChip=tm.diffCount>0
    ? `<span class="compare-summary-chip diff">${tm.diffCount} ${tm.diffCount===1?'parametro diverso':'parametri diversi'}</span>`
    : '<span class="compare-summary-chip ok">nessun parametro diverso</span>';
  return `<div class="compare-summary">
    <div class="compare-summary-zone"><span>Zona</span><b>${escapeHtml(zone)}</b></div>
    <div class="compare-summary-chips">
      <span class="compare-summary-chip">${model.parts.length} parti</span>
      ${commonChip}
      ${diffChip}
    </div>
  </div>`;
}
function renderCompareModal(){
  if(!compareModalOpen) return;
  const body=document.getElementById('compareBody');
  if(!body) return;
  const model=compareCollectModel();
  if(!model){
    body.innerHTML='<p class="compare-empty">Seleziona almeno due parti Fatte della stessa zona per vederne il confronto.</p>';
    return;
  }
  const dm=model.diagram, tm=model.table;
  const diffBlock=tm.diffRows.length
    ? compareTableHtml(tm,tm.diffRows)
    : '<p class="compare-empty-inline">Nessun parametro diverso: tutte le parti hanno gli stessi valori.</p>';
  const equalBlock=tm.sameRows.length
    ? `<details class="compare-equal"><summary>Valori uguali in tutte le parti (${tm.sameRows.length})</summary>${compareTableHtml(tm,tm.sameRows,{equal:true})}</details>`
    : '';
  body.innerHTML=`
    ${compareSummaryHtml(model)}
    <section class="compare-section">
      <div class="compare-section-head">
        <h4 class="compare-section-title">Percorso delle parti</h4>
        <span class="compare-section-note">${escapeHtml(compareDiagramNote(dm))}</span>
      </div>
      <div class="compare-diagram-wrap">${compareDiagramSvg(dm)}</div>
      ${compareDiagramLegendHtml(dm)}
    </section>
    <section class="compare-section">
      <div class="compare-section-head">
        <h4 class="compare-section-title">Parametri</h4>
        <span class="compare-diff-count">${tm.diffCount} ${tm.diffCount===1?'diverso':'diversi'} su ${tm.rowCount}</span>
      </div>
      ${diffBlock}
      ${equalBlock}
    </section>`;
}
// ===== ESPORTAZIONE DEL CONFRONTO (IMMAGINE O PDF) =====
// Il foglio viene disegnato su canvas partendo dagli stessi dati del riquadro:
// sfondo chiaro, testi interi, nessun ritaglio e nessuna libreria esterna,
// così resta leggibile anche stampato o allegato.
function compareMixHex(a,b,t){
  const pa=[1,3,5].map(i=>parseInt(String(a).slice(i,i+2),16));
  const pb=[1,3,5].map(i=>parseInt(String(b).slice(i,i+2),16));
  const c=pa.map((v,i)=>Math.round(v+(pb[i]-v)*t));
  return '#'+c.map(v=>v.toString(16).padStart(2,'0')).join('');
}
function compareOpsCanvas(ops, scale, background){
  const canvas=document.createElement('canvas');
  canvas.width=Math.max(1,Math.ceil(ops.width*scale));
  canvas.height=Math.max(1,Math.ceil(ops.height*scale));
  const ctx=canvas.getContext('2d');
  ctx.fillStyle=background||'#ffffff';
  ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.scale(scale,scale);
  ctx.textBaseline='alphabetic';
  ops.items.forEach(op=>{
    if(op.t==='rect'){
      if(op.radius) compareRoundedRectPath(ctx,op.x,op.y,op.w,op.h,op.radius);
      else { ctx.beginPath(); ctx.rect(op.x,op.y,op.w,op.h); }
      if(op.fill){ ctx.fillStyle=op.fill; ctx.fill(); }
      if(op.stroke){ ctx.strokeStyle=op.stroke; ctx.lineWidth=op.lw||1; if(op.dash) ctx.setLineDash(op.dash); ctx.stroke(); if(op.dash) ctx.setLineDash([]); }
    }else if(op.t==='text'){
      ctx.font=op.font;
      ctx.fillStyle=op.fill;
      ctx.textAlign=op.align||'left';
      ctx.fillText(op.text,op.x,op.y);
      ctx.textAlign='left';
    }else if(op.t==='line'){
      ctx.beginPath(); ctx.moveTo(op.x1,op.y1); ctx.lineTo(op.x2,op.y2);
      ctx.strokeStyle=op.stroke; ctx.lineWidth=op.lw||1;
      if(op.dash) ctx.setLineDash(op.dash);
      ctx.stroke();
      if(op.dash) ctx.setLineDash([]);
    }else if(op.t==='curve'){
      ctx.beginPath(); ctx.moveTo(op.x1,op.y1); ctx.bezierCurveTo(op.c1x,op.c1y,op.c2x,op.c2y,op.x2,op.y2);
      ctx.strokeStyle=op.stroke; ctx.lineWidth=op.lw||2; ctx.lineCap='round'; ctx.stroke(); ctx.lineCap='butt';
    }else if(op.t==='circle'){
      ctx.beginPath(); ctx.arc(op.cx,op.cy,op.r,0,Math.PI*2);
      ctx.fillStyle=op.fill; ctx.fill();
    }
  });
  return canvas;
}
// Foglio unico del confronto: intestazione, mini diagramma compatto, legenda
// e tabelle dei parametri. Le righe non vengono mai tagliate a metà: il PDF
// le distribuisce sulle pagine usando gli intervalli "atomic".
function compareExportOps(model){
  const items=[];
  const atomic=[];
  const SANS_F=(w,s)=>compareFont(w,s,false);
  const MONO_F=(w,s)=>compareFont(w,s,true);
  const C={
    ink:'#0f172a', sub:'#475569', muted:'#64748b', soft:'#f1f5f9', softAlt:'#f8fafc',
    rule:'#d5deea', ruleSoft:'#e6edf5',
    green:'#15803d', greenFill:'#ecfdf3', greenLine:'#86efac', greenInk:'#14532d',
    amber:'#b45309', amberFill:'#fef3c7', amberSoft:'#fffbeb', amberLine:'#f59e0b'
  };
  const BASE_W=1180, PAD=40;
  const dm=model.diagram, tm=model.table, parts=model.parts;
  const text=(s,x,yy,font,fill,align)=>{ items.push({t:'text',text:String(s==null?'':s),x,y:yy,font,fill,align:align||'left'}); };
  const drawLines=(lines,x,yTop,font,size,fill,lineH,align)=>{
    let ty=yTop;
    lines.forEach(l=>{
      text(l,x,ty+(lineH-size)/2+size*0.8,font,fill,align||'left');
      ty+=lineH;
    });
    return ty;
  };
  const contentW=Math.max(BASE_W,Math.ceil(dm.width+PAD*2));
  const innerW=contentW-PAD*2;
  const p0=parts[0], info0=p0?p0.info:null;
  const zoneLabel=[info0&&info0.phase&&info0.phase.name,info0&&info0.level&&info0.level.name].filter(Boolean).join(' · ')||'—';
  let y=46;
  text('Confronto tra parti',PAD,y,SANS_F(800,24),C.ink);
  text(zoneLabel+' · '+parts.length+' parti a confronto',PAD,y+22,SANS_F(500,12.5),C.muted);
  y+=42;
  const pathTop=y;
  // Sezione 1: mini diagramma.
  text('Percorso delle parti',PAD,y+15,SANS_F(800,15.5),C.ink);
  text(compareDiagramNote(dm),PAD,y+34,SANS_F(500,11.5),C.muted);
  y+=48;
  const diagX=Math.round((contentW-dm.width)/2), diagY=y;
  const ox=diagX, oy=diagY;
  items.push({t:'rect',x:diagX,y:diagY,w:dm.width,h:dm.height,radius:12,fill:'#f8fafc',stroke:'#e2e8f0',lw:1});
  dm.laneLabels.forEach((lb,li)=>{
    const cy=oy+dm.top+(li+0.5)*dm.laneH;
    const blockH=lb.fileLines.length*13+lb.titleLines.length*12;
    items.push({t:'circle',cx:ox+dm.laneLabelTextX-14,cy,r:8.5,fill:lb.color});
    text(String(lb.index),ox+dm.laneLabelTextX-14,cy+3,SANS_F(800,9.5),'#06101f','center');
    let ty=drawLines(lb.fileLines,ox+dm.laneLabelTextX,cy-blockH/2,SANS_F(700,11),11,C.ink,13,'left');
    drawLines(lb.titleLines,ox+dm.laneLabelTextX,ty,SANS_F(500,9.5),9.5,C.muted,12,'left');
  });
  dm.edges.forEach(e=>{
    const a=e.a, b=e.b;
    const x1=ox+a.x+a.w, y1=oy+a.cy, x2=ox+b.x, y2=oy+b.cy;
    const t=Math.max(16,(b.x-(a.x+a.w))*0.45);
    const common=e.shared||e.lanes.length>1;
    const color=common?'#16a34a':COMPARE_LANE_COLORS[e.lanes[0]%COMPARE_LANE_COLORS.length];
    items.push({t:'curve',x1,y1,c1x:x1+t,c1y:y1,c2x:x2-t,c2y:y2,x2,y2,stroke:color,lw:e.shared?2.4:2});
  });
  (dm.phaseBands||[]).forEach(b=>{
    items.push({t:'rect',x:ox+b.x,y:oy+b.y,w:b.w,h:b.h,radius:5,fill:'#eef2f7'});
    b.lines.forEach((l,i)=>{ text(l,ox+b.x+5,oy+b.y+11+i*12,SANS_F(700,9.5),C.sub,'left'); });
  });
  (dm.colHeaders||[]).forEach(h=>{
    h.lines.forEach((l,i)=>{ text(l,ox+h.x+h.w/2,oy+h.y+10+i*13,SANS_F(800,11),C.ink,'center'); });
  });
  if(dm.marker){
    const mx=ox+dm.marker.x;
    items.push({t:'line',x1:mx,y1:oy+20,x2:mx,y2:oy+dm.height-8,stroke:'#d97706',lw:1.4,dash:[4,4]});
    text(dm.marker.label,mx,oy+12,SANS_F(700,10),C.amber,'center');
  }
  dm.runs.forEach(r=>{
    const x=ox+r.x, yy=oy+r.y;
    const statusColor=r.status==='done'?'#16a34a':r.status==='in-progress'?'#2563eb':r.status==='failed'?'#dc2626':'#ca8a04';
    const stroke=r.isSelected?'#0284c7':(r.shared?'#16a34a':r.color);
    const fill=r.shared?C.greenFill:C.white;
    if(r.isSelected) items.push({t:'rect',x:x-2.5,y:yy-2.5,w:r.w+5,h:r.h+5,radius:11,fill:null,stroke:'#7dd3fc',lw:1.4});
    items.push({t:'rect',x,y:yy,w:r.w,h:r.h,radius:8,fill,stroke,lw:r.isSelected?2.2:1.6});
    items.push({t:'circle',cx:x+11,cy:yy+15,r:3.2,fill:statusColor});
    let ty=drawLines(r.titleLines,x+21,yy+8,SANS_F(700,12),12,C.ink,15,'left');
    if(r.fileLines.length) drawLines(r.fileLines,x+21,ty+3,MONO_F(600,9.5),9.5,C.sub,13,'left');
    if(r.badgeW){
      const bx=x+r.w-r.badgeW-5, by=yy+5;
      items.push({t:'rect',x:bx,y:by,w:r.badgeW,h:r.badgeH,radius:r.badgeH/2,fill:r.color});
      text(r.badgeText,bx+r.badgeW/2,by+10.2,SANS_F(800,9),'#06101f','center');
    }
  });
  y=diagY+dm.height+12;
  // Legenda.
  const hasBadge=dm.runs.some(r=>!r.shared && r.badgeW>0);
  const hasSplit=dm.prefix<dm.cols;
  const legendFont=SANS_F(500,10.5);
  const legendItems=[{kind:'common',label:'passo uguale in tutte le parti'},{kind:'own',label:'passo della singola parte'}];
  if(hasBadge) legendItems.push({kind:'badge',label:'passo uguale nelle parti indicate'});
  if(hasSplit) legendItems.push({kind:'split',label:'punto di separazione'});
  const swW=20, swH=13;
  let lx=PAD;
  legendItems.forEach(it=>{
    const tw=compareTextWidth(it.label,legendFont);
    const total=swW+6+tw;
    if(lx>PAD && lx+total>PAD+innerW){ lx=PAD; y+=20; }
    const cy=y+swH/2;
    if(it.kind==='common'){
      items.push({t:'rect',x:lx,y:y,w:swW,h:swH,radius:4,fill:C.greenFill,stroke:C.greenLine,lw:1.2});
    }else if(it.kind==='own'){
      items.push({t:'rect',x:lx,y:y,w:swW,h:swH,radius:4,fill:'#ffffff',stroke:compareMixHex('#38bdf8','#ffffff',0.45),lw:1.2});
      items.push({t:'rect',x:lx+1,y:y+1,w:2.5,h:swH-2,radius:1,fill:'#38bdf8'});
    }else if(it.kind==='badge'){
      items.push({t:'rect',x:lx,y:y+1,w:swW,h:swH-2,radius:6,fill:'#38bdf8'});
      text('1,3',lx+swW/2,y+swH/2+3.4,SANS_F(800,8.5),'#06101f','center');
    }else{
      items.push({t:'line',x1:lx+swW/2,y1:y,x2:lx+swW/2,y2:y+swH,stroke:'#d97706',lw:2,dash:[4,3]});
    }
    text(it.label,lx+swW+6,cy+3.6,legendFont,C.sub);
    lx+=total+20;
  });
  y+=swH+20;
  atomic.push([pathTop,y-6]);
  // Sezione 2: parametri.
  const paramsTop=y;
  const paramsTitle='Parametri';
  text(paramsTitle,PAD,y+15,SANS_F(800,15.5),C.ink);
  const badgeLabel=`${tm.diffCount} ${tm.diffCount===1?'diverso':'diversi'} su ${tm.rowCount}`;
  const bf=SANS_F(700,11);
  const bw=Math.ceil(compareTextWidth(badgeLabel,bf))+20;
  const titleW=compareTextWidth(paramsTitle,SANS_F(800,15.5));
  const badgeAmber=tm.diffCount>0;
  items.push({t:'rect',x:PAD+titleW+12,y:y+1,w:bw,h:22,radius:11,fill:badgeAmber?C.amberSoft:C.greenFill,stroke:badgeAmber?C.amberLine:C.greenLine,lw:1});
  text(badgeLabel,PAD+titleW+12+bw/2,y+16,bf,badgeAmber?C.amber:C.green,'center');
  y+=36;
  const labelColW=Math.min(250,Math.round(innerW*0.26));
  const colWTab=(innerW-labelColW)/tm.headers.length;
  const cellPadX=9, cellPadY=7, rowLineH=16;
  const headFileFont=MONO_F(600,11.5), headBoxFont=SANS_F(500,10.5);
  const labelFont=SANS_F(700,11.5), cellFont=SANS_F(500,11.5), cellStrong=SANS_F(700,11.5);
  const drawParamsTable=(rows,highlightDiff,startY,protectFrom)=>{
    const tableTop=startY;
    const headCells=tm.headers.map(h=>({
      h,
      fileLines:compareWrapText(h.file,Math.max(60,colWTab-cellPadX*2-26),headFileFont),
      boxLines:h.boxTitle?compareWrapText(h.boxTitle,Math.max(60,colWTab-cellPadX*2),headBoxFont):[]
    }));
    let headInner=0;
    headCells.forEach(hc=>{ headInner=Math.max(headInner, Math.max(hc.fileLines.length*15,18)+hc.boxLines.length*13); });
    const headH=Math.max(38,headInner+cellPadY*2+2);
    items.push({t:'rect',x:PAD,y:startY,w:innerW,h:headH,radius:8,fill:C.soft});
    text('Parametro',PAD+cellPadX,startY+headH/2+4,labelFont,C.sub);
    headCells.forEach((hc,ci)=>{
      const x=PAD+labelColW+ci*colWTab;
      if(ci>0) items.push({t:'line',x1:x,y1:startY+5,x2:x,y2:startY+headH-5,stroke:C.rule,lw:1});
      items.push({t:'circle',cx:x+cellPadX+8.5,cy:startY+cellPadY+8,r:8.5,fill:hc.h.color});
      text(String(hc.h.index),x+cellPadX+8.5,startY+cellPadY+11.2,SANS_F(800,9.5),'#06101f','center');
      let ty=drawLines(hc.fileLines,x+cellPadX+22,startY+cellPadY,headFileFont,11.5,C.ink,15,'left');
      if(hc.boxLines.length) drawLines(hc.boxLines,x+cellPadX,ty+2,headBoxFont,10.5,C.muted,13,'left');
    });
    let ty=startY+headH;
    let protect=protectFrom!=null?protectFrom:startY;
    rows.forEach(r=>{
      const isDiffRow=highlightDiff && r.diff;
      const labelLines=compareWrapText(r.label,labelColW-cellPadX*2-(isDiffRow?14:0),labelFont);
      const cellModels=r.texts.map((txt,ci)=>{
        const strong=isDiffRow && r.cellDiff[ci];
        const f=strong?cellStrong:cellFont;
        return {lines:compareWrapText(txt,colWTab-cellPadX*2,f),font:f,strong};
      });
      let bodyInner=labelLines.length*rowLineH;
      cellModels.forEach(c=>{ if(c.lines.length*rowLineH>bodyInner) bodyInner=c.lines.length*rowLineH; });
      const rowH=Math.max(30,bodyInner+cellPadY*2);
      if(isDiffRow) items.push({t:'rect',x:PAD,y:ty,w:labelColW,h:rowH,fill:C.amberSoft});
      else items.push({t:'rect',x:PAD,y:ty,w:labelColW,h:rowH,fill:C.softAlt});
      drawLines(labelLines,PAD+cellPadX,ty+cellPadY,labelFont,11.5,isDiffRow?C.amber:C.sub,rowLineH,'left');
      if(isDiffRow) items.push({t:'circle',cx:PAD+labelColW-cellPadX-4,cy:ty+cellPadY+7,r:2.6,fill:'#d97706'});
      cellModels.forEach((c,ci)=>{
        const x=PAD+labelColW+ci*colWTab;
        if(c.strong) items.push({t:'rect',x,y:ty,w:colWTab,h:rowH,fill:C.amberFill});
        drawLines(c.lines,x+cellPadX,ty+cellPadY,c.font,11.5,c.strong?C.amber:(isDiffRow?C.ink:C.sub),rowLineH,'left');
        if(ci>0) items.push({t:'line',x1:x,y1:ty,x2:x,y2:ty+rowH,stroke:C.ruleSoft,lw:1});
      });
      items.push({t:'line',x1:PAD+labelColW,y1:ty,x2:PAD+labelColW,y2:ty+rowH,stroke:C.rule,lw:1});
      items.push({t:'line',x1:PAD,y1:ty+rowH,x2:PAD+innerW,y2:ty+rowH,stroke:C.rule,lw:1});
      atomic.push([protect!=null?protect:ty-1,ty+rowH+2]);
      protect=null;
      ty+=rowH;
    });
    items.push({t:'rect',x:PAD,y:tableTop,w:innerW,h:ty-tableTop,radius:10,fill:null,stroke:C.rule,lw:1});
    return ty;
  };
  if(tm.diffRows.length){
    y=drawParamsTable(tm.diffRows,true,y,paramsTop);
  }else{
    text('Nessun parametro diverso: tutte le parti hanno gli stessi valori.',PAD,y+14,SANS_F(600,12),C.green);
    y+=24;
  }
  if(tm.sameRows.length){
    y+=8;
    const sameTop=y;
    text(`Valori uguali in tutte le parti (${tm.sameRows.length})`,PAD,y+14,SANS_F(800,12.5),C.sub);
    y+=24;
    y=drawParamsTable(tm.sameRows,false,y,sameTop);
  }
  return {width:contentW,height:Math.ceil(y+PAD-8),items,atomic};
}
function compareBuildPdf(pages, pageW, margin){
  const encoder=new TextEncoder();
  const chunks=[]; let length=0;
  const write=str=>{ const b=encoder.encode(str); chunks.push(b); length+=b.length; };
  const writeBytes=b=>{ chunks.push(b); length+=b.length; };
  const count=pages.length;
  const objs=[];
  objs[1]={body:'<< /Type /Catalog /Pages 2 0 R >>'};
  const kids=pages.map((p,i)=>(3+i*3)+' 0 R').join(' ');
  objs[2]={body:`<< /Type /Pages /Kids [${kids}] /Count ${count} >>`};
  pages.forEach((p,i)=>{
    const pageId=3+i*3, contentId=pageId+1, imageId=pageId+2;
    const pageH=margin*2+p.hPt;
    objs[pageId]={body:`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] /Resources << /XObject << /Im0 ${imageId} 0 R >> /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /Contents ${contentId} 0 R >>`};
    let content=`q ${(pageW-margin*2).toFixed(2)} 0 0 ${p.hPt.toFixed(2)} ${margin} ${margin} cm /Im0 Do Q`;
    if(p.footer){
      const fw=p.footer.length*4.1;
      content+=`\nBT /F1 8 Tf 0.42 0.47 0.58 rg 1 0 0 1 ${(pageW-margin-fw).toFixed(2)} 10 Tm (${p.footer}) Tj ET`;
    }
    objs[contentId]={body:`<< /Length ${content.length} >>`,stream:encoder.encode(content)};
    objs[imageId]={body:`<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.bytes.length} >>`,stream:p.bytes};
  });
  const total=objs.length-1;
  write('%PDF-1.4\n');
  const offsets=[];
  for(let id=1; id<=total; id++){
    offsets[id]=length;
    const o=objs[id];
    write(id+' 0 obj\n'+o.body+'\n');
    if(o.stream){ write('stream\n'); writeBytes(o.stream); write('\nendstream\n'); }
    write('endobj\n');
  }
  const xref=length;
  let table='xref\n0 '+(total+1)+'\n0000000000 65535 f \n';
  for(let id=1; id<=total; id++) table+=String(offsets[id]).padStart(10,'0')+' 00000 n \n';
  write(table);
  write('trailer\n<< /Size '+(total+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n');
  const out=new Uint8Array(length);
  let pos=0;
  chunks.forEach(c=>{ out.set(c,pos); pos+=c.length; });
  return out;
}
function compareBlobToDownload(blob, filename){
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;
  a.download=filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),4000);
}
function compareFileStamp(){
  const d=new Date(), p=n=>String(n).padStart(2,'0');
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate());
}
function compareModelForExport(){
  if(!compareModalOpen){ showToast('Apri il confronto per esportarlo','info'); return null; }
  const model=compareCollectModel();
  if(!model){ showToast('Seleziona almeno due parti Fatte della stessa zona','info'); return null; }
  return model;
}
async function exportComparePng(){
  const model=compareModelForExport();
  if(!model) return;
  try{
    const canvas=compareOpsCanvas(compareExportOps(model),2,'#ffffff');
    const blob=await new Promise(res=>canvas.toBlob(res,'image/png'));
    if(!blob) throw new Error('Immagine non creata');
    compareBlobToDownload(blob,'confronto_parti_'+compareFileStamp()+'.png');
    showToast('Confronto esportato come immagine','success');
  }catch(err){
    console.error(err);
    showToast('Esportazione immagine non riuscita','error');
  }
}
async function exportComparePdf(){
  const model=compareModelForExport();
  if(!model) return;
  try{
    const SCALE=2;
    const ops=compareExportOps(model);
    const canvas=compareOpsCanvas(ops,SCALE,'#ffffff');
    const imgW=canvas.width, imgH=canvas.height;
    // Pagine A4 orizzontale: il foglio è largo, così i testi restano leggibili.
    const pageW=841.89, pageH=595.28, margin=22;
    const contentW=pageW-margin*2, contentH=pageH-margin*2;
    const ptPerPx=contentW/imgW;
    const pagePx=Math.max(1,Math.floor(contentH/ptPerPx));
    const atoms=(ops.atomic||[]).map(a=>[Math.floor(a[0]*SCALE),Math.ceil(a[1]*SCALE)]);
    // Taglio delle pagine: mai a metà di una riga o di un blocco tenuto insieme.
    const cuts=[];
    let top=0;
    while(top<imgH){
      let bottom=Math.min(imgH,top+pagePx);
      if(bottom<imgH){
        const minBottom=top+Math.floor(pagePx*0.3);
        let candidate=null;
        atoms.forEach(([a0,a1])=>{
          if(a0>top && a0<bottom && a1>bottom){
            if(candidate==null || a0<candidate) candidate=a0;
          }
        });
        if(candidate!=null && candidate>=minBottom) bottom=candidate;
      }
      if(bottom<=top) bottom=Math.min(imgH,top+pagePx);
      cuts.push([top,bottom]);
      top=bottom;
    }
    const pages=[];
    for(let i=0;i<cuts.length;i++){
      const [t0,t1]=cuts[i];
      const sliceH=t1-t0;
      const slice=document.createElement('canvas');
      slice.width=imgW; slice.height=sliceH;
      const sctx=slice.getContext('2d');
      sctx.fillStyle='#ffffff'; sctx.fillRect(0,0,imgW,sliceH);
      sctx.drawImage(canvas,0,t0,imgW,sliceH,0,0,imgW,sliceH);
      const blob=await new Promise(res=>slice.toBlob(res,'image/jpeg',0.93));
      if(!blob) throw new Error('Pagina non creata');
      const bytes=new Uint8Array(await blob.arrayBuffer());
      pages.push({bytes,w:imgW,h:sliceH,hPt:sliceH*ptPerPx,footer:cuts.length>1?('Pagina '+(i+1)+' di '+cuts.length):''});
    }
    const pdf=compareBuildPdf(pages,pageW,margin);
    compareBlobToDownload(new Blob([pdf],{type:'application/pdf'}),'confronto_parti_'+compareFileStamp()+'.pdf');
    showToast('Confronto esportato come PDF','success');
  }catch(err){
    console.error(err);
    showToast('Esportazione PDF non riuscita','error');
  }
}
let renderCache=null;
function renderDiagram(){
  const pg=getCurrentPage();
  if(preparedPageRef!==pg) preparePageForPersist(pg);
  pruneCompareSelection(pg);
  // Indici precalcolati: evita una ricerca su tutte le modifiche per ogni parte
  const baseCache=(lastRecalcCache && lastRecalcCache.pg===pg && preparedPageRef===pg) ? lastRecalcCache : null;
  const priorityData=priorityMaps(pg, baseCache&&baseCache.lookup, baseCache&&baseCache.ghostState);
  const boxIndex=priorityData.index;
  const titleOf=id=>{ const e=boxIndex.get(id); return e?e.box.title:'Sconosciuto'; };
  const ghostParts=priorityData.ghostIds;
  const hiddenParts=priorityData.hiddenIds||new Set();
  const focus=resolveFocus(pg, priorityData.lookup); if(focusState&&!focus){ focusState=null; persistFocus(); }
  // Il mirino sostituisce l'evidenziazione del mouse: l'eventuale strada
  // accesa dall'hover si spegne appena il focus diventa attivo.
  if(focus && activeHoverPath.length) activeHoverPath=[];
  const focusSet=focus?focusChain(pg,focus,priorityData.lookup):{boxes:new Set(),conns:new Set()};
  const cont=document.getElementById('diagramContainer');
  // Lo SVG delle strade resta dentro il contenitore e il vecchio albero del
  // diagramma puo' essere riusato: si aggiornano solo i nodi che cambiano.
  const reuseRoot=(renderCache && renderCache.pg===pg && renderCache.phasesEl && renderCache.phasesEl.isConnected) ? renderCache.phasesEl : null;
  // Struttura del diagramma (fasi, zone, modifiche e loro ordine): se resta
  // uguale si aggiorna il DOM vivo in loco, senza ricostruire l'albero.
  let layoutKey='';
  let hasObligationLayout=false;
  pg.phases.forEach(ph=>{
    layoutKey+='P'+(ph.id||'');
    if(ph.levels.length===0) layoutKey+='E';
    ph.levels.forEach(lv=>{
      const obl=isObligationLevel(lv);
      if(obl) hasObligationLayout=true;
      layoutKey+='L'+(lv.id||'')+(obl?'O':'N');
      if(obl){
        layoutKey+=(lv.boxes||[]).map(b=>b.id).join(',')+';';
      } else {
        const ordered=[...lv.boxes].sort((a,b)=>(normalizeStatus(a.status)==='failed'?1:0)-(normalizeStatus(b.status)==='failed'?1:0));
        layoutKey+=ordered.map(b=>b.id).join(',')+';';
      }
    });
  });
  const fast=!!(!hasObligationLayout && reuseRoot && renderCache && renderCache.topologyKey===layoutKey && renderCache.phaseEls && renderCache.levelEls && renderCache.boxEls && renderCache.boxKeys && renderCache.boxFocusKeys);
  const prevPhaseEls=fast?renderCache.phaseEls:null;
  const prevLevelEls=fast?renderCache.levelEls:null;
  const prevBoxEls=fast?renderCache.boxEls:null;
  const prevBoxKeys=fast?renderCache.boxKeys:null;
  const prevBoxFocusKeys=fast?renderCache.boxFocusKeys:null;
  let totalBoxes=0, totalLevels=0, failedSpaces=0;

  const partsByBox=new Map();
  pg.connections.forEach(c=>{ if(c.disconnected || hiddenParts.has(c.id)) return; let arr=partsByBox.get(c.targetBoxId); if(!arr){ arr=[]; partsByBox.set(c.targetBoxId,arr); } arr.push(c); });
  partsByBox.forEach(arr=>arr.sort((a,b)=>(a._multiIndex||0)-(b._multiIndex||0)));
  const spacesOf=id=>partsByBox.get(id)||[];
  // Copie di passaggio delle zone a modifica singola: l'etichetta Fusion va
  // su entrambe le parti omonime; quella Baricentro solo sulla copia attuale.
  const passThroughSourceMap=baricentroPassThroughSourceMap(pg);
  const passThroughChildren=new Map();
  passThroughSourceMap.forEach((srcId,ptId)=>{
    if(!passThroughChildren.has(srcId)) passThroughChildren.set(srcId,[]);
    passThroughChildren.get(srcId).push(ptId);
  });
  const connById=new Map(pg.connections.map(c=>[c.id,c]));
  const baryOwner=c=>{
    if(!isBaricentroDataValid(c)) return false;
    const kids=passThroughChildren.get(c.id)||[];
    for(const kid of kids){
      const pt=connById.get(kid);
      if(pt && isBaricentroDataValid(pt)) return false;
    }
    return true;
  };
  const inactiveParts=baseCache ? baseCache.inactiveIds : new Set([...ghostParts,...hiddenParts]);
  renderCache={pg, priorityData, ghostParts, hiddenParts, inactiveParts, focus, focusSet, svgPartsByBox:null, connById:null, hoverChildren:null, hoverPaths:new Map(), svgPathEls:null, topologyKey:layoutKey, phaseEls:fast?prevPhaseEls:new Map(), levelEls:fast?prevLevelEls:new Map(), boxEls:fast?prevBoxEls:new Map(), boxKeys:fast?prevBoxKeys:new Map(), boxFocusKeys:fast?prevBoxFocusKeys:new Map()};
  // Cambiare solo il focus non deve ricostruire le schede: si aggiornano
  // classi e pulsanti di focus direttamente sul DOM gia' presente.
  const setFocusBtnState=(btn,active)=>{
    if(!btn) return;
    btn.classList.toggle('active',active);
    const label=active?'Togli il focus':'Segna dove stai lavorando';
    if(btn.title!==label) btn.title=label;
    if(btn.getAttribute('aria-label')!==label) btn.setAttribute('aria-label',label);
    btn.setAttribute('aria-pressed',active?'true':'false');
  };
  const applyBoxFocus=(boxEl,bx,ph,lv)=>{
    boxEl.classList.remove('focus-target','focus-ancestor','focus-dim');
    const bfc=focusBoxClass(focus,ph,lv,bx,focusSet);
    if(bfc) bfc.trim().split(/\s+/).forEach(c=>{ if(c) boxEl.classList.add(c); });
    setFocusBtnState(boxEl.querySelector(':scope > .box-header .focus-btn'), isFocused('box',bx.id));
    boxEl.querySelectorAll('.space-card').forEach(cardEl=>{
      const cid=cardEl.dataset.connId; if(!cid) return;
      cardEl.classList.remove('focus-target','focus-ancestor','focus-dim');
      if(focus){
        let cf='focus-dim';
        if(focus.kind==='conn' && focus.conn && focus.conn.id===cid) cf='focus-target';
        else if(focusSet.conns.has(cid)) cf='focus-ancestor';
        cardEl.classList.add(cf);
      }
      setFocusBtnState(cardEl.querySelector('.focus-btn'), isFocused('conn',cid));
    });
  };

  const phasesDiv=document.createElement('div'); phasesDiv.className='phases-container'+(focus?' focus-active':'')+(focus&&focus.kind==='conn'?' focus-on-conn':'');
  pg.phases.forEach((ph,pi)=>{
    const phaseDone=isDoneStatus(ph.status);
    const phBlock=document.createElement('div'); phBlock.className='phase-block phase-status-'+normalizeStatus(ph.status)+focusPhaseClass(focus,ph,focusSet); phBlock.dataset.phaseId=ph.id; phBlock.style.setProperty('--phase-color', ph.color||'#3b82f6'); if(!fast) renderCache.phaseEls.set(ph.id, phBlock);
    const sb=statusSelectMarkup(ph.status,'phase',ph.id,'Stato fase');

    // phase header
    const phHeader=document.createElement('div'); phHeader.className='phase-header';
    phHeader.innerHTML=`<div class="phase-header-top"><div class="flex items-center gap-2"><span class="phase-color-dot" style="background:${ph.color||'#22c55e'}"></span><input type="text" value="${escapeHtml(ph.name)}" onchange="updatePhaseName('${ph.id}',this.value)" class="phase-name-input">${sb}<span class="phase-meta" title="Zone e modifiche completate">${phaseProgressMeta(ph)}</span>${focusButtonMarkup('phase',ph.id)}${pi===pg.phases.length-1?`<button type="button" class="btn btn-secondary btn-sm add-phase-btn" onclick="addNewPhase()" title="Crea una nuova fase dopo l'ultima"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-plus"></use></svg> Nuova fase</button>`:''}</div>${pi===0?`<div class="phase-actions"><button type="button" class="btn btn-secondary btn-sm" onclick="addObligationToPhase('${ph.id}')" title="Aggiungi una modifica di obbligazione: tutte le strade passano di qui">◆ Obbligazione</button></div>`:`<div class="phase-actions"><div class="relative" title="Cambia colore"><button class="icon-btn" onclick="toggleColorMenu('${ph.id}')" style="width:1.8rem;height:1.8rem;background:${ph.color||'#22c55e'};border:none;border-radius:.5rem"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg></button><div id="color-menu-${ph.id}" class="color-menu hidden">${['#ff0000','#ff7f00','#ffff00','#00ff00','#0000ff','#4b0082','#9400d3'].map(c=>`<button class="color-btn${c===(ph.color||'#22c55e')?' active':''}" onclick="updatePhaseColor('${ph.id}','${c}');toggleColorMenu('${ph.id}')" style="background:${c}" title="${c}"></button>`).join('')}</div></div><button class="btn btn-secondary btn-sm" onclick="addObligationToPhase('${ph.id}')" title="Aggiungi una modifica di obbligazione: tutte le strade passano di qui">◆ Obbligazione</button><button class="btn btn-secondary btn-sm" onclick="addLevelToPhase('${ph.id}')" title="${pi<pg.phases.length-1?'In questa fase una zona diventa automaticamente un\'obbligazione: tutte le strade passano di qui':'Aggiungi una zona'}"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-zone"></use></svg> Zona</button><button class="btn btn-danger btn-sm" onclick="deletePhase('${ph.id}')"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-trash"></use></svg> Elimina</button></div>`}</div>`;
    phHeader.__renderSig='phh|'+phHeader.className+'|'+phHeader.innerHTML;
    phBlock.appendChild(phHeader);

    // levels container
    const lvCont=document.createElement('div'); lvCont.className='levels-container';
    const zoneLabels=levelDisplayLabels(ph);
    ph.levels.forEach((lv,li)=>{
      if(isObligationLevel(lv)){
        totalBoxes += (lv.boxes||[]).length;
        renderObligationLevel(lvCont, pg, ph, lv, li);
        return;
      }
      totalLevels++;
      const zoneCode=zoneLabels.get(lv.id);
      const singleBadge=lv.singleModification
        ? `<button type="button" class="level-single-toggle active" onclick="event.stopPropagation();requestSingleModificationToggle('${ph.id}','${lv.id}',false)" title="Zona a modifica singola (sotto-zona ${escapeHtml(String(zoneCode))}): clicca per disattivare con conferma"><span class="level-single-dot"></span>SINGOLA · ${escapeHtml(String(zoneCode))}</button>`
        : `<button type="button" class="level-single-toggle" onclick="event.stopPropagation();requestSingleModificationToggle('${ph.id}','${lv.id}',true)" title="Zona a modifica singola: clicca per attivare con conferma">singola</button>`;
      const levelDone=isDoneStatus(lv.status);
      const canMoveUp=pi!==0 && li>0 && !isObligationLevel(lv) && !isObligationLevel(ph.levels[li-1]) && normalizeStatus(lv.status)==='todo' && normalizeStatus(ph.levels[li-1].status)==='todo';
      const canMoveDown=pi!==0 && li<ph.levels.length-1 && !isObligationLevel(lv) && !isObligationLevel(ph.levels[li+1]) && normalizeStatus(lv.status)==='todo' && normalizeStatus(ph.levels[li+1].status)==='todo';
      const lvBlock=document.createElement('div'); lvBlock.className='level-block level-status-'+normalizeStatus(lv.status)+focusLevelClass(focus,ph,lv,focusSet); lvBlock.dataset.levelId=lv.id; lvBlock.dataset.phaseId=ph.id; if(!fast) renderCache.levelEls.set(lv.id, lvBlock);
      lvBlock.innerHTML=`<div class="level-header"><div class="level-head-left"><button type="button" class="level-title" onclick="event.stopPropagation();openLevelModal('${ph.id}','${lv.id}')" title="Dettagli zona"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-zone"></use></svg> ${escapeHtml(lv.name)}</button>${pi!==0?singleBadge:''}${statusSelectMarkup(lv.status,'level',lv.id,'Stato zona',phaseDone)}${focusButtonMarkup('level',lv.id)}</div>${pi!==0?`<div class="flex items-center gap-1"><button type="button" class="btn btn-ghost btn-sm level-move-btn" onclick="moveLevelInPhase('${ph.id}','${lv.id}',-1)" ${canMoveUp?'':'disabled'} title="Sposta la zona su: solo tra zone ancora Da fare" aria-label="Sposta zona su">↑</button><button type="button" class="btn btn-ghost btn-sm level-move-btn" onclick="moveLevelInPhase('${ph.id}','${lv.id}',1)" ${canMoveDown?'':'disabled'} title="Sposta la zona giù: solo tra zone ancora Da fare" aria-label="Sposta zona giù">↓</button><button class="btn btn-secondary btn-sm" onclick="addBoxToLevel('${ph.id}','${lv.id}')"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-plus"></use></svg> Modifica</button><button class="btn btn-ghost btn-sm" onclick="deleteLevel('${ph.id}','${lv.id}')" title="Elimina Zona"><svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-trash"></use></svg></button></div>`:''}</div>`;
      const lvHeadHTML=lvBlock.innerHTML;
      lvBlock.firstElementChild.__renderSig='lvh|'+lvBlock.firstElementChild.className+'|'+lvHeadHTML;
      const levelPartCount=lv.boxes.reduce((n,b)=>n+spacesOf(b.id).length,0);
      const lvMetaHTML=`<div class="level-meta">${lv.boxes.length} ${lv.boxes.length===1?'modifica':'modifiche'} · ${levelPartCount} ${levelPartCount===1?'parte':'parti'}</div>`;
      lvBlock.insertAdjacentHTML('beforeend', lvMetaHTML);
      lvBlock.lastElementChild.__renderSig=lvMetaHTML;
      const lvDescHTML=lv.description?`<div class="level-desc">${escapeHtml(lv.description)}</div>`:'';
      if(lv.description){ lvBlock.insertAdjacentHTML('beforeend', lvDescHTML); lvBlock.lastElementChild.__renderSig=lvDescHTML; }
      const boxesDiv=document.createElement('div'); boxesDiv.className='boxes-container';
      const orderedBoxes=[...lv.boxes].sort((a,b)=>(normalizeStatus(a.status)==='failed'?1:0)-(normalizeStatus(b.status)==='failed'?1:0));
      // Le parti fantasma si numerano in modo progressivo in tutta la zona,
      // non ripartendo da 1 dentro ogni singola modifica.
      const ghostZoneNumber=new Map();
      let ghostZoneCount=0;
      orderedBoxes.forEach(bx=>{
        spacesOf(bx.id).forEach(cn=>{
          if(ghostParts.has(cn.id)) ghostZoneNumber.set(cn.id, ++ghostZoneCount);
        });
      });
      const changedBoxes=fast?new Map():null;
      orderedBoxes.forEach(bx=>{
        totalBoxes++;
        const inc=spacesOf(bx.id);
        const act=inc;
        const bst=normalizeStatus(bx.status);
        const boxParentLocked=phaseDone||levelDone;
        const failedBox=bst==='failed';
        const boxRank=failedBox?null:(Number(bx.priority)||null);
        const bc=failedBox?'#ef4444':priorityColorForRank(boxRank||1);
        const boxFade=failedBox?.58:priorityAttenuation(boxRank||1);
        // Chiave leggera della modifica: se non e' cambiato nulla che possa
        // cambiarne l'aspetto, si riusa direttamente il suo nodo gia' pronto
        // (niente stringhe HTML, niente parsing, niente riconciliazione).
        const isFirstPhase=pi===0;
        let partsKey='',partsFocus='';
        if(!isFirstPhase && act.length){
          const pkeys=[], pfkeys=[];
          act.forEach((cn,si)=>{
            const kcst=normalizeStatus(cn.status);
            const kLocked=boxParentLocked||bst==='done';
            const kFail=kcst==='failed';
            const kCancel=kcst==='cancelled';
            const kGhost=!kFail && !kCancel && ghostParts.has(cn.id);
            pfkeys.push(cn.id+'\u001f'+focusConnClass(focus,ph,lv,bx,cn,focusSet)+'\u001f'+(isFocused('conn',cn.id)?1:0));
            if(kGhost){
              pkeys.push(['g',cn.id,si,ghostZoneNumber.get(cn.id)||(si+1)].join('\u001f'));
            } else {
              const kVal=Number(cn.priority);
              const kBand=kFail?0:priorityBandValue(kVal, priorityData.maxByLevel.get(lv.id));
              const kPbc=(kFail||kCancel)?(kCancel?'#991b1b':'#ef4444'):priorityBandColor(kBand);
              const kFade=kFail?.58:(kCancel?1:priorityAttenuation(kBand||1));
              const kScore=normalizePartScore(cn.score);
              const kTitle=kCancel?'Parte annullata: la strada prosegue a valle':(kFail?'Parte fallita: nessuna priorità né punteggio':(Number.isFinite(kVal)?'Priorità calcolata: '+kVal+' · punteggio '+kScore+'/'+getPriorityScoreDivisor():'Priorità in calcolo'));
              const kTv=cn.tableValues&&cn.tableValues.length?cn.tableValues.map(t=>t.name+'\u001d'+t.value).join('\u001e'):'';
              pkeys.push(['p',cn.id,si,kcst,kFail?1:0,kLocked?1:0,titleOf(cn.srcBoxId),cn.file||'',cn.fileManual?1:0,isPartFusionLinked(cn)?1:0,cn.fusionName||'',cn.fusionUpdatedAt||'',baryOwner(cn)?1:0,cn.baricentroRowId||'',cn.baricentroUpdatedAt||'',String(cn.baricentroPartId||''),cn.notes||'',kFail?(cn.failReason||''):'',Number.isFinite(kVal)?kVal:'x',kPbc,kFade,kScore,kTitle,activeHoverPath.includes(cn.id)?1:0,compareSelection.includes(cn.id)?1:0,kTv].join('\u001f'));
            }
          });
          partsKey=pkeys.join('\u001e');
          partsFocus=pfkeys.join('\u001e');
        }
        const boxKey=['b',bx.id,bx.title,bx.description||'',bx.failReason||'',bst,boxParentLocked?1:0,isFirstPhase?1:0,ph.id,lv.id,boxRank,bc,boxFade,partsKey].join('\u001f');
        const boxFocusKey=['f',focusBoxClass(focus,ph,lv,bx,focusSet),isFocused('box',bx.id)?1:0,partsFocus].join('\u001f');
        if(fast){
          const cachedBox=(prevBoxKeys.get(bx.id)===boxKey) ? prevBoxEls.get(bx.id) : null;
          if(cachedBox && cachedBox.isConnected){
            renderCache.boxKeys.set(bx.id,boxKey);
            renderCache.boxEls.set(bx.id,cachedBox);
            if(prevBoxFocusKeys.get(bx.id)!==boxFocusKey) applyBoxFocus(cachedBox,bx,ph,lv);
            renderCache.boxFocusKeys.set(bx.id,boxFocusKey);
            return;
          }
        }

        let spHTML='';
        // Firma di ogni scheda: e' l'HTML gia' costruito, cosi' il confronto
        // tra vecchio e nuovo non deve serializzare il DOM con outerHTML.
        const partSigs=new Map();
        if(act.length===0){
          spHTML=`<div class="conn-message">Partenza · nessuna connessione attiva</div>`;
        }
        else{
          act.forEach((cn,si)=>{
            // La priorita della parte e' il prodotto del suo percorso automatico.
            const cst=normalizeStatus(cn.status);
            const partParentLocked=boxParentLocked||bst==='done';
            const failedPart=cst==='failed';
            const cancelledPart=cst==='cancelled';
            const ghostPart=!failedPart && !cancelledPart && ghostParts.has(cn.id);
            if(ghostPart){
              const ghostHTML=`<div id="space-${cn.id}" data-conn-id="${cn.id}" data-space-index="${si}" class="space-card space-card-modern ghost-part${focusConnClass(focus,ph,lv,bx,cn,focusSet)}" data-ghost="true"><span class="space-number" style="background:#64748b">${ghostZoneNumber.get(cn.id)||(si+1)}</span><div class="ghost-part-row">${isPartFusionLinked(cn)?`<span class="space-fusion-tag" title="Collegata a Fusion 360">Fusion</span>`:''}<span class="ghost-part-tag" title="Parte fantasma: si attiva quando la parte precedente passa a In corso o Fatto">Parte in stato di fantasma</span></div></div>`;
              spHTML+=ghostHTML;
              partSigs.set(cn.id,ghostHTML);
              return;
            }
            const partValue=Number(cn.priority);
            const partBand=failedPart||ghostPart?0:priorityBandValue(partValue, priorityData.maxByLevel.get(lv.id));
            const pb=failedPart?'failed-border':(cancelledPart?'cancelled-border':'');
            const pbc=(failedPart||cancelledPart)?(cancelledPart?'#991b1b':'#ef4444'):(ghostPart?'#64748b':priorityBandColor(partBand));
            const partFade=failedPart?.58:(cancelledPart?1:(ghostPart?.35:priorityAttenuation(partBand||1)));
            const partScore=normalizePartScore(cn.score);
            const fusionLinked=isPartFusionLinked(cn);
            const baryLinked=baryOwner(cn);
            const fusionTip=fusionLinked?('Collegata a Fusion 360'+(cn.fusionName?': '+cn.fusionName:'')+(cn.fusionUpdatedAt?' · aggiornata '+String(cn.fusionUpdatedAt).replace('T',' ').replace('Z','').slice(0,16):'')):'';
            const partPrioTitle=ghostPart?'Parte fantasma: nessuna priorità né punteggio finché la parte precedente resta Da fare':(failedPart?'Parte fallita: nessuna priorità né punteggio':(cancelledPart?'Parte annullata: la strada prosegue a valle':(Number.isFinite(partValue)?'Priorità calcolata: '+partValue+' · punteggio '+partScore+'/'+getPriorityScoreDivisor():'Priorità in calcolo')));
            if(failedPart) failedSpaces++;
            let tpv='';
            if(cn.tableValues&&cn.tableValues.length){
              const visible=cn.tableValues.slice(0,2);
              tpv='<div class="space-table">'+visible.map((tv,idx)=>spaceTableRowMarkup(cn,tv,idx)).join('');
              if(cn.tableValues.length>2){
                // Id stabile e righe nascoste vuote: si riempiono al primo "Mostra altro".
                const hid='space-more-'+cn.id;
                tpv+=`<button type="button" class="table-toggle-btn space-table-btn" onclick="event.stopPropagation();toggleSpaceTable(this,'${hid}')">Mostra altro</button><div id="${hid}" class="space-table-more hidden"></div>`;
              }
              tpv+='</div>';
            }
            const cardHTML=`<div id="space-${cn.id}" data-conn-id="${cn.id}" data-space-index="${si}" class="space-card ${pb} space-card-modern${failedPart?' failed-compact':''}${ghostPart?' ghost-part':''}${activeHoverPath.includes(cn.id)?' space-active':''}${compareSelection.includes(cn.id)?' compare-selected':''}${focusConnClass(focus,ph,lv,bx,cn,focusSet)}" data-ghost="${ghostPart?'true':'false'}" style="border-left-color:${pbc};--prio-fade:${partFade}"><span class="space-number" style="background:${pbc}">${si+1}</span><div class="space-header"><div class="space-file"><span class="truncate" title="${escapeHtml(cn.file)}">${escapeHtml(cn.file||'script.py')}</span>${fusionLinked?`<span class="space-fusion-tag" title="${escapeHtml(fusionTip)}">Fusion</span>`:''}${baryLinked?`<span class="space-bary-tag" title="STEP caricato in Baricentro">STEP caricato</span>`:''}${cn.fileManual?`<button type="button" class="space-file-manual" onclick="event.stopPropagation();resetPartFileNameToAuto('${cn.id}')" title="Nome scelto a mano: clicca per tornare al nome automatico">manuale ↺</button>`:''}</div><div class="part-prio-wrap">${focusButtonMarkup('conn',cn.id)}${comparePartButtonMarkup(cn)}${ghostPart?'<span class="ghost-part-tag" title="Parte fantasma: si attiva quando la parte precedente passa a In corso o Fatto">Parte in stato di fantasma</span>':statusSelectMarkup(cst,'conn',cn.id,undefined,partParentLocked)}<span class="prio-btn-small prio-readonly" style="color:${pbc};border-color:${pbc}" title="${escapeHtml(partPrioTitle)}">${failedPart?'FAIL':(ghostPart?'—':(Number.isFinite(partValue)?partValue:'—'))}</span></div></div><div class="space-source"><span>Da: <b>${escapeHtml(titleOf(cn.srcBoxId))}</b></span>${(failedPart||ghostPart)?'':`<span class="space-score space-score-edit" title="Clicca per modificare il punteggio (0–100)" onclick="event.stopPropagation();editPartScore(this,'${cn.id}')">${partScore} pt</span>`}</div>${cn.notes?`<p class="space-notes">"${escapeHtml(cn.notes)}"</p>`:''}${failedPart&&cn.failReason?`<p class="space-fail-reason"><b>Motivo:</b> ${escapeHtml(cn.failReason)}</p>`:''}${tpv}</div>`;
            spHTML+=cardHTML;
            partSigs.set(cn.id,cardHTML);
          });
        }
        const iz=pi===0;
        const hb=iz?'':`<div class="box-actions"><button class="icon-btn" onclick="event.stopPropagation();openReorderModal('${ph.id}','${lv.id}')" title="Riordina modifiche nella zona"><svg class="ic" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-rows"></use></svg></button><button class="icon-btn" onclick="event.stopPropagation();openManageConnModal('${bx.id}')" title="Gestisci collegamenti"><svg class="ic" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-link"></use></svg></button><button class="icon-btn icon-btn-danger" onclick="event.stopPropagation();deleteBox('${bx.id}')" title="Elimina modifica"><svg class="ic" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-trash"></use></svg></button></div>`;
        const dh=bx.description?`<div class="box-desc">${escapeHtml(bx.description)}</div>`:'';
        const fr=(failedBox&&bx.failReason)?`<div class="box-fail-reason"><b>Motivo:</b> ${escapeHtml(bx.failReason)}</div>`:'';
        // Parti visibili su tutte le fasi; azioni di modifica su tutte tranne la Fase 0
        const ss=iz ? '' : `<div class="spaces-section"><div class="spaces-header">${act.length} ${act.length===1?'parte':'parti'}</div><div class="spaces-grid">${spHTML}</div></div>`;
        const boxDiv=document.createElement('div'); boxDiv.className='box-card box-prio-auto box-status-'+bst+focusBoxClass(focus,ph,lv,bx,focusSet); boxDiv.id='card-'+bx.id; boxDiv.dataset.boxId=bx.id;         boxDiv.style.setProperty('--prio-color',bc); boxDiv.style.setProperty('--prio-fade',String(boxFade)); boxDiv.style.borderTopColor=bc; const boxInnerHTML=`<div class="box-header"><div class="box-title-row" onclick="openBoxTitleModal('${bx.id}')"><span class="box-title">${escapeHtml(bx.title)}</span><div class="box-prio-wrap"><span class="prio-btn prio-readonly" style="color:${bc};border-color:${bc};background:${failedBox?'rgba(239,68,68,.14)':'rgba(0,0,0,.2)'}" title="Priorità automatica${failedBox?': nessuna (fallita)':': '+boxRank+' nella zona'}">${failedBox?'FAIL':'P'+boxRank}</span></div>${statusSelectMarkup(bst,'box',bx.id,undefined,boxParentLocked)}${focusButtonMarkup('box',bx.id)}</div>${hb}</div>${dh}${fr}${ss}`; boxDiv.innerHTML=boxInnerHTML; const headCut=boxInnerHTML.indexOf('<div class="spaces-section">'); boxDiv.__renderSig=boxDiv.className+'|'+bc+'|'+boxFade+'|'+(headCut>=0?boxInnerHTML.slice(0,headCut):boxInnerHTML); boxDiv.querySelectorAll('.space-card').forEach(el=>{ const sig=partSigs.get(el.dataset.connId); if(sig!==undefined) el.__renderSig=sig; });
        renderCache.boxKeys.set(bx.id,boxKey);
        renderCache.boxFocusKeys.set(bx.id,boxFocusKey);
        if(fast) changedBoxes.set(bx.id,boxDiv);
        else renderCache.boxEls.set(bx.id,boxDiv);
        boxesDiv.appendChild(boxDiv);
      });
      if(lv.boxes.length===0) boxesDiv.innerHTML='<div class="conn-message">Nessuna modifica in questa zona</div>';
      lvBlock.appendChild(boxesDiv);
      lvCont.appendChild(lvBlock);
      if(fast){
        const oldLv=prevLevelEls.get(lv.id);
        if(oldLv){
          // Aggiorna solo intestazione e modifiche cambiate nel DOM vivo:
          // le schede invariate restano al loro posto, senza staccarle.
          syncElementAttributes(oldLv, lvBlock);
          const oh=oldLv.querySelector(':scope > .level-header'), nh=lvBlock.querySelector(':scope > .level-header');
          if(oh && nh && oh.__renderSig!==nh.__renderSig) oh.replaceWith(nh);
          const om=oldLv.querySelector(':scope > .level-meta'), nm=lvBlock.querySelector(':scope > .level-meta');
          if(om && nm && om.__renderSig!==nm.__renderSig) om.replaceWith(nm);
          const od=oldLv.querySelector(':scope > .level-desc'), nd=lvBlock.querySelector(':scope > .level-desc');
          if(od && nd){ if(od.__renderSig!==nd.__renderSig) od.replaceWith(nd); }
          else if(od){ od.remove(); }
          else if(nd){ oldLv.insertBefore(nd, oldLv.querySelector(':scope > .boxes-container')); }
          changedBoxes.forEach((newBox,bid)=>{
            const oldBox=prevBoxEls.get(bid);
            if(!oldBox || !oldBox.parentNode) return;
            syncElementAttributes(oldBox,newBox);
            reconcileChildren(oldBox,newBox);
            oldBox.__renderSig=newBox.__renderSig;
            renderCache.boxEls.set(bid,oldBox);
          });
        }
      }
    });
    if(ph.levels.length===0){
      const empty=document.createElement('div');
      empty.className='level-block mobile-empty-level';
      empty.innerHTML=`<div class="level-header"><div class="level-head-left"><div class="mobile-empty-title">Nessuna zona</div></div></div><div class="mobile-empty-body"><p>Questa fase non ha ancora zone.</p>${pi!==0?`<button type="button" class="btn btn-primary" onclick="${pi===pg.phases.length-1?`addLevelToPhase('${ph.id}')`:`addObligationToPhase('${ph.id}')`}"><svg class="ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-plus"></use></svg> ${pi===pg.phases.length-1?'Aggiungi zona':'Aggiungi obbligazione'}</button>`:''}</div>`;
      lvCont.appendChild(empty);
    }
    phBlock.appendChild(lvCont);
    phasesDiv.appendChild(phBlock);
    if(fast){
      const oldPh=prevPhaseEls.get(ph.id);
      if(oldPh){
        syncElementAttributes(oldPh, phBlock);
        const oh=oldPh.querySelector(':scope > .phase-header'), nh=phBlock.querySelector(':scope > .phase-header');
        if(oh && nh && oh.__renderSig!==nh.__renderSig) oh.replaceWith(nh);
      }
    }
  });
  renderPreviewSection(phasesDiv, pg);
  // I menu personalizzati vengono creati sull'albero ancora staccato: evita
  // di modificare il DOM vivo per ogni select quando il diagramma e' grande.
  if(typeof enhanceAllCustomSelects==='function') enhanceAllCustomSelects(phasesDiv);
  phasesDiv.dataset.selectsReady='1';
  if(cont){
    if(fast){
      // Fasi, zone e modifiche sono gia' state aggiornate in loco: qui si
      // allinea solo la classe del contenitore e la sezione anteprima.
      reuseRoot.className=phasesDiv.className;
      [...reuseRoot.children].forEach(el=>{ if(!el.classList.contains('phase-block')) el.remove(); });
      [...phasesDiv.children].forEach(el=>{ if(!el.classList.contains('phase-block')) reuseRoot.appendChild(el); });
      renderCache.phasesEl=reuseRoot;
    } else if(reuseRoot && reuseRoot.parentNode===cont){
      // Aggiornamento incrementale: le schede identiche restano quelle di
      // prima (nessun nuovo layout) e si toccano solo le parti cambiate.
      const kept=reconcileNode(reuseRoot, phasesDiv);
      renderCache.phasesEl=kept;
      // Le schede e i blocchi invariati restano quelli gia' a schermo: la
      // cache deve puntare ai nodi vivi, non a quelli appena costruiti e
      // scartati, altrimenti gli aggiornamenti veloci successivi lavorano
      // su nodi staccati e il diagramma a schermo resta fermo.
      const livePhaseEls=new Map(), liveLevelEls=new Map(), liveBoxEls=new Map();
      kept.querySelectorAll('.phase-block[data-phase-id]').forEach(el=>livePhaseEls.set(el.dataset.phaseId, el));
      kept.querySelectorAll('.level-block[data-level-id]').forEach(el=>liveLevelEls.set(el.dataset.levelId, el));
      kept.querySelectorAll('.box-card[data-box-id]').forEach(el=>liveBoxEls.set(el.dataset.boxId, el));
      renderCache.phaseEls=livePhaseEls;
      renderCache.levelEls=liveLevelEls;
      renderCache.boxEls=liveBoxEls;
    } else {
      const old=cont.querySelector('.phases-container');
      if(old) old.remove();
      cont.appendChild(phasesDiv);
      renderCache.phasesEl=phasesDiv;
      schedulePrimeDiagram(phasesDiv);
    }
  }

  // stats
  document.getElementById('statPhases').textContent=pg.phases.length;
  document.getElementById('statLevels').textContent=totalLevels;
  document.getElementById('statBoxes').textContent=totalBoxes;
  updateProgressBar(pg, inactiveParts); updateStatusCounts(pg, inactiveParts); renderFocusBar(pg);
  updateCompareBar(); if(compareModalOpen) renderCompareModal();
  if(roadmapOpen) renderRoadmap();
  if(searchQuery) applySearch();
  scheduleConnectionsRedraw();
}
function visibleProgressParts(pg, inactiveSet){
  const ghostParts=inactiveSet || (pg?inactivePartIds(pg):new Set());
  const obligationIds=obligationBoxIdSet(pg);
  const connections=(pg && Array.isArray(pg.connections))?pg.connections:[];
  return connections.filter(c=>!c.disconnected && !ghostParts.has(c.id) && !obligationIds.has(c.targetBoxId));
}
function updateProgressBar(pg, inactiveSet){
  const fill=document.getElementById('progressFill');
  const text=document.getElementById('progressText');
  if(!fill || !text) return;
  const phases=(pg && Array.isArray(pg.phases))?pg.phases:[];
  let total=0, done=0;
  const bump=(items,countFailed)=>{
    (items||[]).forEach(item=>{
      total++;
      const status=normalizeStatus(item.status);
      if(status==='done' || (countFailed && status==='failed')) done++;
    });
  };
  bump(phases);
  phases.forEach(ph=>{
    bump((ph.levels||[]).filter(lv=>!isObligationLevel(lv)));
    (ph.levels||[]).forEach(lv=>{
      if(isObligationLevel(lv)) return;
      bump((lv.boxes||[]).filter(b=>!isObligationBox(b)));
    });
  });
  bump(visibleProgressParts(pg,inactiveSet),true);
  const pct=total?Math.round(done/total*100):0;
  fill.style.width=pct+'%';
  const compact=isMobilePager()?done+'/'+total:done+'/'+total+' elementi';
  text.textContent=total?(pct+'% · '+compact):'Nessun elemento';
  fill.classList.toggle('complete', total>0 && done===total);
}

function updateStatusCounts(pg, inactiveSet){
  const counts={'todo':0,'in-progress':0,'done':0,'failed':0,'cancelled':0};
  const bump=items=>(items||[]).forEach(item=>{ counts[normalizeStatus(item.status)]++; });
  bump(pg.phases||[]);
  (pg.phases||[]).forEach(ph=>{
    bump((ph.levels||[]).filter(lv=>!isObligationLevel(lv)));
    (ph.levels||[]).forEach(lv=>{
      if(isObligationLevel(lv)) return;
      bump((lv.boxes||[]).filter(b=>!isObligationBox(b)));
    });
  });
  bump(visibleProgressParts(pg,inactiveSet));
  document.querySelectorAll('[data-status-count]').forEach(el=>{
    el.textContent=counts[el.dataset.statusCount]||0;
  });
}

// ===== AGGIORNAMENTO INCREMENTALE DEL DIAGRAMMA =====
// Ricostruire tutto il DOM a ogni modifica costa molto sui diagrammi grandi:
// parse di megabyte di HTML, migliaia di nodi nuovi e un layout completo.
// Il nuovo albero viene confrontato con quello gia' a schermo e si aggiornano
// solo i nodi che differiscono; le schede uguali restano quelle di prima.
function diagramNodeKey(node){
  if(node.nodeType===3) return '#text';
  if(node.nodeType!==1) return '#'+node.nodeType;
  const ds=node.dataset;
  if(node.id) return 'id:'+node.id;
  if(ds){
    if(ds.levelId) return 'lv:'+ds.levelId;
    if(ds.phaseId) return 'ph:'+ds.phaseId;
    if(ds.previewPhaseId) return 'pph:'+ds.previewPhaseId;
    if(ds.previewLevelId) return 'plv:'+ds.previewLevelId;
    if(ds.previewBoxId) return 'pbx:'+ds.previewBoxId;
    if(ds.boxId) return 'bx:'+ds.boxId;
    if(ds.connId) return 'cn:'+ds.connId;
  }
  const firstClass=node.classList && node.classList.length ? node.classList[0] : '';
  return node.tagName+'|'+firstClass;
}
function syncElementAttributes(oldEl, newEl){
  const na=newEl.attributes, oa=oldEl.attributes;
  for(let i=oa.length-1;i>=0;i--){
    const name=oa[i].name;
    if(!newEl.hasAttribute(name)) oldEl.removeAttribute(name);
  }
  for(let i=0;i<na.length;i++){
    const name=na[i].name, val=na[i].value;
    if(oldEl.getAttribute(name)!==val) oldEl.setAttribute(name,val);
  }
  const tag=oldEl.tagName;
  if(tag==='INPUT'){
    if(oldEl.type==='checkbox' || oldEl.type==='radio'){
      if(oldEl.checked!==newEl.checked) oldEl.checked=newEl.checked;
    } else if(oldEl.type!=='file' && oldEl.value!==newEl.value){
      oldEl.value=newEl.value;
    }
  } else if(tag==='TEXTAREA'){
    if(oldEl.value!==newEl.value) oldEl.value=newEl.value;
  }
}
// Le schede (modifiche e parti) ricordano l'HTML con cui sono state create:
// se anche il nuovo è identico non si scende proprio nel sottoalbero. È il
// caso di quasi tutte le schede in una modifica locale.
const DIAGRAM_SIG_SELECTOR='.box-card, .space-card';
// Distanza in pixel (a scala 1) dei pallini disegnati con ::before/::after
// dal bordo della scheda: servono per collegare le strade senza elementi extra.
const IN_DOT_OFFSET=3.5, OUT_DOT_OFFSET=5.5;
function primeDiagramNode(node){
  if(!node || node.nodeType!==1) return;
  if(node.matches && node.matches(DIAGRAM_SIG_SELECTOR) && node.__renderSig===undefined) node.__renderSig=node.outerHTML;
  if(node.querySelectorAll) node.querySelectorAll(DIAGRAM_SIG_SELECTOR).forEach(el=>{ if(el.__renderSig===undefined) el.__renderSig=el.outerHTML; });
}
function schedulePrimeDiagram(root){
  // Le firme delle schede sono gia' assegnate quando vengono create:
  // non serve piu' serializzare tutto il diagramma in idle.
}
function reconcileNode(oldNode, newNode){
  if(oldNode===newNode) return oldNode;
  if(oldNode.nodeType!==newNode.nodeType) return newNode;
  if(oldNode.nodeType===3){
    if(oldNode.nodeValue!==newNode.nodeValue) oldNode.nodeValue=newNode.nodeValue;
    return oldNode;
  }
  if(oldNode.nodeType!==1) return oldNode;
  if(oldNode.tagName!==newNode.tagName) return newNode;
  const tracked=oldNode.__renderSig!==undefined || (oldNode.matches && oldNode.matches(DIAGRAM_SIG_SELECTOR));
  let sig=null;
  if(tracked){
    // La firma del nuovo nodo e' gia' pronta (HTML costruito nel render);
    // solo se manca si serializza, caso raro dei nodi non tracciati.
    sig = newNode.__renderSig!==undefined ? newNode.__renderSig : newNode.outerHTML;
    let oldSig = oldNode.__renderSig;
    if(oldSig===undefined){ oldSig=oldNode.outerHTML; oldNode.__renderSig=oldSig; }
    if(sig===oldSig){
      // La firma della modifica copre solo l'intestazione: le parti dentro
      // possono essere cambiate (per esempio da "Da fare" a "Fatto").
      if(oldNode.matches && oldNode.matches('.box-card')){
        syncElementAttributes(oldNode, newNode);
        reconcileChildren(oldNode, newNode);
        return oldNode;
      }
      return oldNode;
    }
    if(oldNode.matches && oldNode.matches('.space-card, .box-card')){
      // Scheda parte o modifica cambiata: si sostituisce in blocco con il
      // nuovo nodo gia' costruito, senza scendere tra figli, input e tabelle.
      newNode.__renderSig=sig;
      return newNode;
    }
  }
  syncElementAttributes(oldNode, newNode);
  reconcileChildren(oldNode, newNode);
  if(oldNode.tagName==='SELECT' && oldNode.value!==newNode.value) oldNode.value=newNode.value;
  if(tracked) oldNode.__renderSig=sig;
  return oldNode;
}
function reconcileChildren(oldParent, newParent){
  const oldKids=oldParent.childNodes, newKids=newParent.childNodes;
  if(!oldKids.length){
    if(newKids.length){
      const frag=document.createDocumentFragment();
      while(newKids.length) frag.appendChild(newKids[0]);
      oldParent.appendChild(frag);
    }
    return;
  }
  const pools=new Map();
  for(let i=0;i<oldKids.length;i++){
    const key=diagramNodeKey(oldKids[i]);
    let queue=pools.get(key);
    if(!queue){ queue=[]; pools.set(key,queue); }
    queue.push(oldKids[i]);
  }
  const result=new Array(newKids.length);
  for(let i=0;i<newKids.length;i++){
    const next=newKids[i];
    const queue=pools.get(diagramNodeKey(next));
    if(queue && queue.length) result[i]=reconcileNode(queue.shift(), next);
    else {
      result[i]=next;
      primeDiagramNode(next);
    }
  }
  // I vecchi nodi non abbinati spariscono.
  pools.forEach(queue=>queue.forEach(node=>{ if(node.parentNode===oldParent) oldParent.removeChild(node); }));
  // Si spostano solo i nodi fuori posto; se l'ordine e' lo stesso non si tocca nulla.
  let cursor=oldParent.firstChild;
  for(let i=0;i<result.length;i++){
    const node=result[i];
    if(node===cursor){ cursor=cursor.nextSibling; continue; }
    oldParent.insertBefore(node, cursor);
  }
  while(cursor){
    const next=cursor.nextSibling;
    oldParent.removeChild(cursor);
    cursor=next;
  }
}

// ===== SVG CONNECTIONS (HORIZONTAL) =====
function drawSVGConnections(){
  const svg=document.getElementById('svg-canvas'), cont=document.getElementById('diagramContainer');
  if(!svg || !cont) return;
  // Lo SVG vive dentro il diagramma: le coordinate restano nello spazio del
  // diagramma (non trasformato) e pan/zoom non devono ridisegnare le strade.
  const contRect=cont.getBoundingClientRect();
  const sc=isMobilePager() ? 1 : (scale || 1);
  if(svg.getAttribute('width')!=='100%') svg.setAttribute('width','100%');
  if(svg.getAttribute('height')!=='100%') svg.setAttribute('height','100%');

  const pg=getCurrentPage();
  if(!pg || !Array.isArray(pg.phases) || !Array.isArray(pg.connections)){
    const stat=document.getElementById('statPaths');
    if(stat) stat.textContent='0';
    return;
  }
  // Anteprima misurata prima di ogni scrittura: tutte le letture di layout
  // restano raggruppate all'inizio della funzione.
  const previewHTML=buildPreviewConnectionsMarkup(contRect, sc, pg);
  // Frecce direzionali: una per ciascuna delle 6 fasce di priorità della zona.
  const defsHTML='<defs>'+'<marker id="arrow-cancelled" viewBox="0 0 7 7" refX="6" refY="3.5" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto"><path d="M0,0 L7,3.5 L0,7 Z" fill="#991b1b"/></marker>'+PRIORITY_PALETTE.slice(0,6).map((entry,i)=>`<marker id="arrow-band-${i+1}" viewBox="0 0 7 7" refX="6" refY="3.5" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto"><path d="M0,0 L7,3.5 L0,7 Z" fill="${entry.color}"/></marker>`).join('')+(previewHTML?PREVIEW_ARROW_DEF:'')+'</defs>';
  const cache=renderCache && renderCache.pg===pg ? renderCache : null;
  const priorityData=cache ? cache.priorityData : priorityMaps(pg);
  const index=priorityData.index;
  const ghostParts=cache ? cache.ghostParts : priorityData.ghostIds;
  const hiddenParts=cache ? cache.hiddenParts : (priorityData.hiddenIds||new Set());
  const focusInfo=cache ? cache.focus : resolveFocus(pg, priorityData.lookup);
  const focusSet=cache ? cache.focusSet : (focusInfo?focusChain(pg,focusInfo,priorityData.lookup):null);

  // Parti ordinate per modifica di destinazione (una sola scansione)
  let partsByBox=cache ? cache.svgPartsByBox : null;
  if(!partsByBox){
    partsByBox=new Map();
    pg.connections.forEach(c=>{
      if(c.disconnected) return;
      let arr=partsByBox.get(c.targetBoxId);
      if(!arr){ arr=[]; partsByBox.set(c.targetBoxId,arr); }
      arr.push(c);
    });
    partsByBox.forEach(arr=>arr.sort((a,b)=>(a._multiIndex||0)-(b._multiIndex||0)));
    if(cache) cache.svgPartsByBox=partsByBox;
  }

  // Letture di layout raggruppate: un solo reflow invece di uno per strada.
  // Ogni rettangolo viene riportato nelle coordinate locali del diagramma:
  // così le strade seguono pan e zoom con lo stesso transform del contenitore.
  const rectCache=new Map();
  const rectOf=id=>{
    if(rectCache.has(id)) return rectCache.get(id);
    const el=document.getElementById(id);
    let res=null;
    if(el){
      const r=el.getBoundingClientRect();
      const left=(r.left-contRect.left)/sc;
      const top=(r.top-contRect.top)/sc;
      const width=r.width/sc;
      const height=r.height/sc;
      res={left, top, width, height, right:left+width, bottom:top+height};
    }
    rectCache.set(id,res);
    return res;
  };

  const segs=[];
  pg.connections.forEach(cn=>{
    if(cn.disconnected || ghostParts.has(cn.id) || hiddenParts.has(cn.id)) return;
    const info=index.get(cn.srcBoxId);
    if(!info) return;
    const srcCard=rectOf('card-'+cn.srcBoxId);
    if(!srcCard) return;
    const srcObligation=isObligationBox(info.box);

    const parts=partsByBox.get(cn.srcBoxId)||[];
    const outPart=srcObligation ? null : (parts.length ? parts[(cn.srcSpaceIndex||0)%parts.length] : null);
    // La strada parte dalla parte a sinistra: la sua fascia decide colore e
    // spessore. Una parte fallita non ha uscite, quindi non genera strade;
    // una parte annullata invece le prosegue anche da una modifica fallita.
    const outCancelled = !!(outPart && normalizeStatus(outPart.status)==='cancelled');
    const sourceFailed = !srcObligation && ((normalizeStatus(info.box.status)==='failed' && !outCancelled) || (outPart && normalizeStatus(outPart.status)==='failed'));
    if(sourceFailed) return;
    let sourcePriority, sourceBand;
    if(srcObligation){
      // Tutte le strade escono dall'unico passaggio dell'obbligazione.
      sourcePriority=Number(cn.priority);
      sourceBand=priorityData.bandByPart.get(cn.id)||1;
    } else {
      sourcePriority = outPart ? Number(outPart.priority) : Number(info.box.priority);
      const fallbackMax = priorityData.maxByLevel.get(info.level.id) || sourcePriority || 1;
      sourceBand = outPart ? (priorityData.bandByPart.get(outPart.id)||0) : priorityBandValue(sourcePriority,fallbackMax);
    }
    // I pallini di ingresso/uscita sono disegnati con ::before e ::after sulla
    // scheda: la loro posizione si ricava dal rettangolo della scheda, senza
    // elementi dedicati nel DOM e senza due letture di layout in piu' a parte.
    let x1,y1;
    if(srcObligation){
      const outRect=rectOf('dot-out-obl-'+cn.srcBoxId);
      if(!outRect) return;
      x1=outRect.left+outRect.width/2;
      y1=outRect.top+outRect.height/2;
    } else if(outPart){
      const oc=rectOf('space-'+outPart.id);
      if(oc){
        x1=oc.right+OUT_DOT_OFFSET/sc;
        y1=oc.top+oc.height/2;
      } else {
        x1=srcCard.right;
        y1=srcCard.top+srcCard.height/2;
      }
    } else {
      x1=srcCard.right;
      y1=srcCard.top+srcCard.height/2;
    }

    const tgtInfo=index.get(cn.targetBoxId);
    const targetObligation=!!(tgtInfo && isObligationBox(tgtInfo.box));
    let x2,y2;
    if(targetObligation){
      const inRect=rectOf('dot-in-obl-'+cn.targetBoxId);
      if(!inRect) return;
      x2=inRect.left+inRect.width/2;
      y2=inRect.top+inRect.height/2;
    } else {
      const ic=rectOf('space-'+cn.id);
      if(ic){
        x2=ic.left-IN_DOT_OFFSET/sc;
        y2=ic.top+ic.height/2;
      } else {
        const tc=rectOf('card-'+cn.targetBoxId);
        if(!tc) return;
        x2=tc.left;
        y2=tc.top+tc.height/2;
      }
    }
    segs.push({id:cn.id,x1,y1,x2,y2,priority:Number.isFinite(sourcePriority)?sourcePriority:null,band:sourceBand||1,cancelled:outCancelled,seq:segs.length});
  });

  // Ordine di disegno: prima le priorità numeriche più alte (meno importanti),
  // per ultime quelle più basse (più importanti).
  segs.sort((a,b)=>{
    if(a.priority===b.priority) return a.seq-b.seq;
    const av=Number.isFinite(a.priority)?a.priority:Number.POSITIVE_INFINITY;
    const bv=Number.isFinite(b.priority)?b.priority:Number.POSITIVE_INFINITY;
    return bv-av;
  });

  const activeSet=(activeHoverPath&&activeHoverPath.length)?new Set(activeHoverPath):null;
  const pathsHTML=segs.map(s=>{
    const dx=Math.max(Math.abs(s.x2-s.x1)*.4,40);
    const pcolor=s.cancelled?'#991b1b':priorityBandColor(s.band);
    const pwidth=priorityStrokeWidth(s.band);
    const pmarker=s.cancelled?'arrow-cancelled':'arrow-band-'+s.band;
    const focusDimmed=!!(focusInfo && focusSet && !focusSet.conns.has(s.id));
    const cls='connection-line'+(activeSet&&activeSet.has(s.id)?' highlighted':'')+(focusDimmed?' focus-conn-dim':'');
    return `<path d="M ${Math.round(s.x1)} ${Math.round(s.y1)} C ${Math.round(s.x1+dx)} ${Math.round(s.y1)}, ${Math.round(s.x2-dx)} ${Math.round(s.y2)}, ${Math.round(s.x2)} ${Math.round(s.y2)}" class="${cls}" style="stroke:${pcolor};stroke-width:${pwidth}px;opacity:${focusDimmed?'.06':'.8'}" marker-end="url(#${pmarker})" data-conn-id="${s.id}" data-priority="${s.priority==null?'':String(s.priority)}" data-band="${s.band}"/>`;
  }).join('');
  const hoverOn=!!(activeHoverPath && activeHoverPath.length);
  const svgSig=pathsHTML+'\u001f'+previewHTML+'\u001f'+(hoverOn?'h':'n');
  highlightedPathIds=new Set(activeHoverPath||[]);
  // Se strade e anteprima sono identiche al disegno precedente non si tocca
  // lo SVG: niente parse dell'HTML e nessun nuovo layout.
  if(svgSig!==lastSvgSignature || !svg.firstChild){
    lastSvgSignature=svgSig;
    svg.innerHTML=defsHTML+pathsHTML+previewHTML;
    if(cache){
      // Indice percorso -> elemento: l'hover accende/spegne solo le strade cambiate.
      const els=new Map();
      svg.querySelectorAll('path.connection-line').forEach(p=>{ if(p.dataset.connId) els.set(p.dataset.connId,p); });
      cache.svgPathEls=els;
    }
    // Il DOM e' stato ridisegnato: le classi delle schede vanno riallineate.
    spaceHighlightDirty=true;
  } else if(cache && !cache.svgPathEls){
    const els=new Map();
    svg.querySelectorAll('path.connection-line').forEach(p=>{ if(p.dataset.connId) els.set(p.dataset.connId,p); });
    cache.svgPathEls=els;
  }
  svg.classList.toggle('hover-active', hoverOn);
  const statPaths=document.getElementById('statPaths');
  if(statPaths && statPaths.textContent!==String(segs.length)) statPaths.textContent=segs.length;
  updateSpaceHighlight();
}
// Illumina strade e schede coinvolte: nessun ridisegno completo a ogni passaggio
let lastSvgSignature='';
let highlightedSpaceIds=new Set();
let highlightedPathIds=new Set();
let spaceHighlightDirty=false;
let highlightedSpaceOn=false;
function updateSpaceHighlight(){
  const set=new Set(activeHoverPath||[]);
  const cont=document.getElementById('diagramContainer');
  if(!cont) return;
  const hoverOn=set.size>0;
  const prev=highlightedSpaceIds;
  // Una sola classe sul contenitore spegne tutte le schede fuori strada:
  // niente giro su migliaia di schede a ogni ingresso/uscita del mouse.
  if(hoverOn !== highlightedSpaceOn || spaceHighlightDirty){
    cont.classList.toggle('hover-active', hoverOn);
    highlightedSpaceOn=hoverOn;
  }
  if(spaceHighlightDirty){
    // DOM appena ridisegnato: si riallineano solo le classi delle schede.
    cont.querySelectorAll('.space-card').forEach(el=>{
      const id=el.dataset ? el.dataset.connId : '';
      el.classList.toggle('space-active', !!id && set.has(id));
      el.classList.remove('space-dim');
    });
  }else{
    // Da una strada all'altra si toccano solo le schede che entrano o escono.
    prev.forEach(id=>{
      if(set.has(id)) return;
      const el=document.getElementById('space-'+id);
      if(el) el.classList.remove('space-active');
    });
    set.forEach(id=>{
      if(prev.has(id)) return;
      const el=document.getElementById('space-'+id);
      if(el) el.classList.add('space-active');
    });
  }
  spaceHighlightDirty=false;
  highlightedSpaceIds=set;
}
function applyHoverHighlight(){
  const svg=document.getElementById('svg-canvas');
  const active=!!(activeHoverPath && activeHoverPath.length);
  const next=active ? new Set(activeHoverPath) : new Set();
  if(svg){
    svg.classList.toggle('hover-active', active);
    const map=(renderCache && renderCache.svgPathEls) || null;
    const prev=highlightedPathIds;
    if(map){
      next.forEach(id=>{ if(!prev.has(id)){ const el=map.get(id); if(el) el.classList.add('highlighted'); } });
      prev.forEach(id=>{ if(!next.has(id)){ const el=map.get(id); if(el) el.classList.remove('highlighted'); } });
    } else {
      svg.querySelectorAll('path.connection-line').forEach(p=>{
        const on=next.has(p.dataset.connId);
        if(on !== p.classList.contains('highlighted')) p.classList.toggle('highlighted', on);
      });
    }
    highlightedPathIds=next;
  }
  updateSpaceHighlight();
}
let hoverFrame=0;
function scheduleHoverHighlight(){
  if(hoverFrame) return;
  hoverFrame=requestAnimationFrame(()=>{ hoverFrame=0; applyHoverHighlight(); });
}
// Strada a destra: tutte le parti che derivano da quella indicata, a catena,
// fino alla fine del diagramma. Ogni parte successiva esce dalla stessa uscita
// della modifica da cui parte; la stessa regola vale dentro le obbligazioni,
// dove la parte in ingresso prosegue sulla propria uscita. Un insieme di parti
// gia' viste ferma eventuali cicli, quindi si illumina solo la strada corretta.
// Indice parte -> parti successive: si costruisce una volta per render,
// non a ogni passaggio del mouse.
function hoverChildrenIndex(pg, cache, lookup){
  if(cache && cache.hoverChildren) return cache.hoverChildren;
  const lk=lookup || (cache && cache.priorityData.lookup) || buildConnectionLookup(pg);
  const childrenByParent=new Map();
  (pg.connections||[]).forEach(next=>{
    if(next.disconnected) return;
    const parents=lk.sortedByTarget.get(next.srcBoxId)||[];
    if(!parents.length) return;
    const parent=parents[(Number(next.srcSpaceIndex)||0)%parents.length];
    if(!parent || parent.id===next.id) return;
    let arr=childrenByParent.get(parent.id);
    if(!arr){ arr=[]; childrenByParent.set(parent.id,arr); }
    arr.push(next.id);
  });
  if(cache) cache.hoverChildren=childrenByParent;
  return childrenByParent;
}
function traceNextParts(cid,pg,lookup,connById,childrenByParent){
  const cur=connById?connById.get(cid):(pg.connections||[]).find(c=>c.id===cid);
  if(!cur) return [];
  const children=childrenByParent || hoverChildrenIndex(pg, null, lookup);
  const out=[];
  const seen=new Set([cid]);
  const walk=id=>{
    (children.get(id)||[]).forEach(nextId=>{
      if(seen.has(nextId)) return;
      seen.add(nextId);
      out.push(nextId);
      walk(nextId);
    });
  };
  walk(cid);
  return out;
}
function hoverConn(cid){
  // Con il mirino attivo il mouse non accende nulla: resta evidenziato solo
  // il percorso del focus.
  if(focusState){ leaveConn(); return; }
  const pg=getCurrentPage();
  const cache=renderCache && renderCache.pg===pg ? renderCache : null;
  if(cache && cache.hoverPaths.has(cid)){
    activeHoverPath=cache.hoverPaths.get(cid);
    scheduleHoverHighlight();
    return;
  }
  const lookup=cache ? cache.priorityData.lookup : null;
  let connById=null;
  if(cache){
    if(!cache.connById){
      const m=new Map();
      (pg.connections||[]).forEach(c=>m.set(c.id,c));
      cache.connById=m;
    }
    connById=cache.connById;
  }
  const children=hoverChildrenIndex(pg, cache, lookup);
  const path=tracePathToRoot(cid,pg,lookup,connById).concat(traceNextParts(cid,pg,lookup,connById,children));
  if(cache) cache.hoverPaths.set(cid,path);
  activeHoverPath=path;
  scheduleHoverHighlight();
}
function leaveConn(){ if(!activeHoverPath.length) return; activeHoverPath=[]; scheduleHoverHighlight(); }

function tracePathToRoot(start,pg,lookup,connById){
  const path=[start];
  const lk=lookup||buildConnectionLookup(pg);
  let cur=connById?connById.get(start):(pg.connections||[]).find(c=>c.id===start);
  while(cur){
    // risale dallo parte di uscita giusto, non sempre dal primo della modifica
    const srcSpaces=lk.sortedByTarget.get(cur.srcBoxId)||[];
    if(!srcSpaces.length) break;
    const inc=srcSpaces[(cur.srcSpaceIndex||0)%srcSpaces.length];
    if(!inc || path.includes(inc.id)) break;
    path.push(inc.id);
    cur=inc;
  }
  return path;
}

// ===== ZOOM & PAN =====
let scale = 1;
let panX = 0;
let panY = 0;
let isPanning = false;
let startX = 0, startY = 0;
let pendingRedraw = false;
let panDeltaX = 0, panDeltaY = 0;
let mobilePagerWasActive = isMobilePager();
let mobilePageIndex = -1;
let mobileTouchAxis = null;
let mobileTouchStartX = 0, mobileTouchStartY = 0;
let mobileTouchStartLeft = 0, mobileTouchStartTop = 0;
let mobileTouchLastX = 0, mobileTouchLastT = 0, mobileTouchVelocity = 0;
let mobileSnapFrame = 0;

function mobileTouchBlocked(target){
  return !!(target && target.closest && target.closest('input, textarea, select, .select-shell, button, a, label, [contenteditable="true"]'));
}

function stopMobileSnapAnimation(){
  if(mobileSnapFrame){ cancelAnimationFrame(mobileSnapFrame); mobileSnapFrame = 0; }
}

function resetMobileTouchAxis(){
  mobileTouchAxis = null;
  mobileTouchVelocity = 0;
}

function onMobileTouchStart(e){
  if(!isMobilePager() || e.touches.length !== 1 || mobileTouchBlocked(e.target)){
    resetMobileTouchAxis();
    return;
  }
  const vp = document.getElementById('viewport');
  if(!vp) return;
  stopMobileSnapAnimation();
  vp.classList.remove('mobile-swiping-x');
  mobileTouchAxis = 'pending';
  mobileTouchStartX = e.touches[0].clientX;
  mobileTouchStartY = e.touches[0].clientY;
  mobileTouchStartLeft = vp.scrollLeft;
  mobileTouchStartTop = vp.scrollTop;
  mobileTouchLastX = mobileTouchStartX;
  mobileTouchLastT = performance.now();
  mobileTouchVelocity = 0;
}

function onMobileTouchMove(e){
  if(!isMobilePager() || mobileTouchAxis === null || e.touches.length !== 1) return;
  const vp = document.getElementById('viewport');
  if(!vp) return;
  const x = e.touches[0].clientX;
  const y = e.touches[0].clientY;
  const dx = x - mobileTouchStartX;
  const dy = y - mobileTouchStartY;

  if(mobileTouchAxis === 'pending'){
    if(Math.max(Math.abs(dx), Math.abs(dy)) < 7) return;
    // Decide una sola direzione per tutta la gesture: il diagramma non deve
    // scorrere in obliquo se il dito parte leggermente inclinato.
    mobileTouchAxis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    if(mobileTouchAxis === 'x'){
      vp.classList.add('mobile-swiping-x');
      vp.scrollTop = mobileTouchStartTop;
      e.preventDefault();
    } else {
      return;
    }
  }

  if(mobileTouchAxis !== 'x') return;
  e.preventDefault();
  const maxScroll = Math.max(0, vp.scrollWidth - vp.clientWidth);
  vp.scrollLeft = Math.max(0, Math.min(maxScroll, mobileTouchStartLeft - dx));
  if(vp.scrollTop !== mobileTouchStartTop) vp.scrollTop = mobileTouchStartTop;

  const now = performance.now();
  const dt = now - mobileTouchLastT;
  if(dt > 0){
    mobileTouchVelocity = (x - mobileTouchLastX) / dt;
    mobileTouchLastX = x;
    mobileTouchLastT = now;
  }
}

function onMobileTouchEnd(e){
  if(!isMobilePager() || mobileTouchAxis !== 'x'){
    resetMobileTouchAxis();
    return;
  }
  const vp = document.getElementById('viewport');
  if(!vp){ resetMobileTouchAxis(); return; }
  const touch = e.changedTouches && e.changedTouches[0];
  const dx = touch ? touch.clientX - mobileTouchStartX : 0;
  const width = Math.max(1, vp.clientWidth);
  const startPage = Math.max(0, Math.round(mobileTouchStartLeft / width));
  const threshold = Math.min(56, width * .12);
  const sinceLastMove = performance.now() - mobileTouchLastT;
  let page = startPage;
  if(Math.abs(dx) > threshold || (sinceLastMove < 90 && Math.abs(mobileTouchVelocity) > .45)){
    page = startPage + (dx < 0 ? 1 : -1);
  }
  const maxPage = Math.max(0, Math.round((vp.scrollWidth - width) / width));
  page = Math.max(0, Math.min(maxPage, page));
  const resetTop = page !== startPage;
  mobilePageIndex = page;
  stopMobileSnapAnimation();
  const from = vp.scrollLeft;
  const target = page * width;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if(reduceMotion || Math.abs(target - from) < 1){
    vp.scrollLeft = target;
    if(resetTop) vp.scrollTop = 0;
    vp.classList.remove('mobile-swiping-x');
  } else {
    // Animazione propria: lo snap nativo viene riattivato solo a pagina raggiunta.
    // La posizione verticale resta ferma durante lo scorrimento orizzontale.
    const started = performance.now();
    const duration = 220;
    const step = now => {
      const t = Math.min(1, (now - started) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      vp.scrollLeft = from + (target - from) * eased;
      if(t < 1){
        mobileSnapFrame = requestAnimationFrame(step);
      } else {
        vp.scrollLeft = target;
        if(resetTop) vp.scrollTop = 0;
        mobileSnapFrame = 0;
        vp.classList.remove('mobile-swiping-x');
      }
    };
    mobileSnapFrame = requestAnimationFrame(step);
  }
  resetMobileTouchAxis();
}

function onMobileTouchCancel(){
  const vp = document.getElementById('viewport');
  stopMobileSnapAnimation();
  if(vp) vp.classList.remove('mobile-swiping-x');
  resetMobileTouchAxis();
}

function mobilePagerIndex(){
  const vp = document.getElementById('viewport');
  if(!vp) return 0;
  return Math.round(vp.scrollLeft / Math.max(1, vp.clientWidth));
}
function handleMobilePagerScroll(){
  if(!isMobilePager()){ mobilePageIndex = -1; return; }
  const idx = mobilePagerIndex();
  const previous = mobilePageIndex;
  mobilePageIndex = idx;
  // Il primo evento sincronizza soltanto l'indice: non deve riportare in cima
  // una pagina mentre l'utente la sta scorrendo in verticale.
  if(previous === -1 || idx === previous) return;
  const vp = document.getElementById('viewport');
  // Durante uno swipe orizzontale la posizione verticale deve restare ferma:
  // il ritorno in cima avviene solo quando la nuova pagina è stata scelta.
  if(vp && vp.scrollTop !== 0 && !vp.classList.contains('mobile-swiping-x')) vp.scrollTo({ top: 0, behavior: 'auto' });
}

function syncMobilePagerMode(){
  const now = isMobilePager();
  if(now === mobilePagerWasActive) return;
  mobilePagerWasActive = now;
  viewportRectCache = null;
  scale = 1; panX = 0; panY = 0; panDeltaX = 0; panDeltaY = 0;
  const vp = document.getElementById('viewport');
  if(vp) vp.scrollTo({ left: 0, top: 0, behavior: 'auto' });
  mobilePageIndex = now ? mobilePagerIndex() : -1;
  updateTransform();
}

// Limiti e sensibilità dello zoom
const MIN_SCALE = 0.2;
const MAX_SCALE = 3.0;
const ZOOM_FACTOR = 1.12;
// Sotto questa scala il diagramma è lontano: le schede sono tante e piccole,
// quindi ombre, filtri e transizioni si spengono per restare fluidi.
// Hover e focus restano attivi a ogni livello di zoom.
const FAR_ZOOM_SCALE = 0.6;

function clampScale(value){ return Math.min(Math.max(MIN_SCALE, value), MAX_SCALE); }

let lastTransform='';
function updateTransform(){
  const cont = document.getElementById('diagramContainer');
  if(!cont) return;
  if(isMobilePager()){
    if(lastTransform!=='none'){ cont.style.transform = 'none'; lastTransform='none'; }
    cont.classList.remove('zoom-far');
    return;
  }
  const next=`translate3d(${panX}px, ${panY}px, 0) scale(${scale})`;
  if(next!==lastTransform){ cont.style.transform = next; lastTransform=next; }
  cont.classList.toggle('zoom-far', scale < FAR_ZOOM_SCALE);
}

// Ridisegna le strade al massimo una volta per frame (pan e zoom fluidi)
function scheduleConnectionsRedraw(){
  if(pendingRedraw) return;
  pendingRedraw = true;
  requestAnimationFrame(()=>{ pendingRedraw = false; drawSVGConnections(); });
}

// Rettangolo del viewport memorizzato: durante lo zoom non cambia, quindi
// evitare di rileggerlo a ogni frame toglie un ricalcolo di stile per giro.
let viewportRectCache=null;
function viewportClientRect(){
  if(viewportRectCache) return viewportRectCache;
  const vp=document.getElementById('viewport');
  if(!vp) return null;
  viewportRectCache=vp.getBoundingClientRect();
  return viewportRectCache;
}
// Zoom mantenendo sotto il puntatore lo stesso punto del diagramma
function zoomAt(newScale, clientX, clientY){
  if(isMobilePager()) return;
  const target = clampScale(newScale);
  if(Math.abs(target - scale) < 0.0001) return;
  const rect = viewportClientRect();
  if(!rect) return;
  const mouseX = clientX - rect.left;
  const mouseY = clientY - rect.top;
  const factor = target / scale;
  panX = mouseX - (mouseX - panX) * factor;
  panY = mouseY - (mouseY - panY) * factor;
  scale = target;
  panDeltaX = 0; panDeltaY = 0;
  updateTransform();
}

function resetZoom(){
  scale = 1;
  panX = 0;
  panY = 0;
  panDeltaX = 0; panDeltaY = 0;
  updateTransform();
}

function startPan(e){
  if(isMobilePager()) return;
  // Solo il tasto centrale sposta il diagramma: il sinistro resta libero
  // per selezionare/copiare testi, modificare campi e usare i controlli.
  if(e.button !== 1) return;
  if(e.target.closest && e.target.closest('.modal-overlay')) return;
  isPanning = true;
  closeAllPriorityMenus();
  startX = e.clientX;
  startY = e.clientY;
  panPointerX = e.clientX;
  panPointerY = e.clientY;
  panDeltaX = 0;
  panDeltaY = 0;
  document.getElementById('viewport').classList.add('panning');
  document.body.classList.add('diagram-moving');
}

// Il pan viene applicato al massimo una volta per frame: gli eventi del mouse
// (anche 1000 al secondo) non forzano un ricalcolo dello stile per ognuno.
let panFrame = 0;
let panPointerX = 0, panPointerY = 0;
function flushPan(){
  if(!isPanning) return;
  const dx = panPointerX - startX;
  const dy = panPointerY - startY;
  if(!dx && !dy) return;
  startX = panPointerX;
  startY = panPointerY;
  // Direzioni invertite: il diagramma segue il puntatore
  panX = panX + dx;
  panY = panY + dy;
  panDeltaX += dx;
  panDeltaY += dy;
  // Le strade stanno dentro il diagramma: seguono il puntatore da sole,
  // senza alcun ridisegno per frame.
  updateTransform();
}
function doPan(e){
  if(!isPanning) return;
  panPointerX = e.clientX;
  panPointerY = e.clientY;
  if(panFrame) return;
  panFrame = requestAnimationFrame(()=>{ panFrame = 0; flushPan(); });
}

function endPan(){
  if(!isPanning) return;
  if(panFrame){ cancelAnimationFrame(panFrame); panFrame = 0; }
  flushPan();
  isPanning = false;
  document.getElementById('viewport').classList.remove('panning');
  document.body.classList.remove('diagram-moving');
}

// Lo zoom avviene con la rotella del mouse (e col pinch del trackpad).
// Gli eventi della rotella arrivano più volte per frame: si accumula il nuovo
// livello e si applica una sola volta per frame, senza ridisegnare le strade.
let pendingWheelZoom=null, wheelZoomFrame=0, zoomingTimer=0;
function flushWheelZoom(){
  wheelZoomFrame=0;
  const z=pendingWheelZoom;
  pendingWheelZoom=null;
  if(!z) return;
  // Durante lo zoom si sospendono hover e transizioni del diagramma, come
  // nel pan: il puntatore non accende schede che gli scorrono sotto.
  const vp=document.getElementById('viewport');
  if(vp) vp.classList.add('zooming');
  document.body.classList.add('diagram-moving');
  zoomAt(z.scale, z.x, z.y);
  clearTimeout(zoomingTimer);
  zoomingTimer=setTimeout(()=>{
    const el=document.getElementById('viewport');
    if(el) el.classList.remove('zooming');
    if(!isPanning) document.body.classList.remove('diagram-moving');
  }, 160);
}
document.getElementById('viewport').addEventListener('wheel', function(e){
  if(isMobilePager()) return;
  e.preventDefault();
  closeAllPriorityMenus();
  const factor = e.deltaY > 0 ? 1 / ZOOM_FACTOR : ZOOM_FACTOR;
  const base = pendingWheelZoom ? pendingWheelZoom.scale : scale;
  pendingWheelZoom = { scale: clampScale(base * factor), x: e.clientX, y: e.clientY };
  if(!wheelZoomFrame) wheelZoomFrame=requestAnimationFrame(flushWheelZoom);
}, {passive:false});

// Pan con Pointer Events + cattura: il movimento resta agganciato al cursore
const viewportEl = document.getElementById('viewport');
viewportEl.addEventListener('pointerdown', function(e){
  if(e.button === 1) e.preventDefault();
  startPan(e);
  if(isPanning){ try{ viewportEl.setPointerCapture(e.pointerId); }catch(err){} }
});
viewportEl.addEventListener('pointermove', doPan);
viewportEl.addEventListener('pointerup', function(e){
  if(isPanning && e.button !== 1) return;
  endPan();
});
viewportEl.addEventListener('pointercancel', endPan);
// Impedisce lo scorrimento automatico/paste del tasto centrale del browser.
viewportEl.addEventListener('mousedown', function(e){ if(e.button === 1) e.preventDefault(); });
viewportEl.addEventListener('auxclick', function(e){ if(e.button === 1) e.preventDefault(); });
// Se un trascinamento col tasto sinistro seleziona testo, il click finale
// non deve aprire la scheda/modifica o il menu della parte.
let leftSelectStart = null;
let suppressClickAfterSelection = false;
viewportEl.addEventListener('pointerdown', function(e){
  if(e.pointerType === 'mouse' && e.button === 0){
    leftSelectStart = { x: e.clientX, y: e.clientY };
    suppressClickAfterSelection = false;
  }
}, true);
viewportEl.addEventListener('pointerup', function(e){
  if(e.pointerType !== 'mouse' || e.button !== 0 || !leftSelectStart) return;
  const moved = Math.hypot(e.clientX - leftSelectStart.x, e.clientY - leftSelectStart.y) > 5;
  leftSelectStart = null;
  if(!moved) return;
  try{
    const sel = window.getSelection && window.getSelection();
    suppressClickAfterSelection = !!(sel && !sel.isCollapsed && String(sel).trim());
  }catch(err){ suppressClickAfterSelection = false; }
}, true);
viewportEl.addEventListener('click', function(e){
  if(!suppressClickAfterSelection) return;
  suppressClickAfterSelection = false;
  const target = e.target;
  if(target && target.closest && target.closest('input, textarea, select, [contenteditable="true"]')) return;
  e.preventDefault();
  e.stopPropagation();
}, true);
// Sul telefono il gesto viene bloccato su un solo asse: orizzontale per
// cambiare zona/pagina, verticale per scorrere la pagina. Mai in diagonale.
viewportEl.addEventListener('touchstart', onMobileTouchStart, {passive:true});
viewportEl.addEventListener('touchmove', onMobileTouchMove, {passive:false});
viewportEl.addEventListener('touchend', onMobileTouchEnd, {passive:true});
viewportEl.addEventListener('touchcancel', onMobileTouchCancel, {passive:true});
// Selezione parte: un clic con il tasto sinistro seleziona la parte e
// accende il percorso; un secondo clic la deseleziona. Due clic veloci sulla
// stessa parte non cambiano la selezione e aprono solo i dettagli.
// Il passaggio del mouse non seleziona piu' nulla.
let lastPartClick={ id: '', time: 0, prevPath: null };
const PART_CARD_INTERACTIVE='button, a, input, select, textarea, label, .prio-btn-small, .space-score-edit, .space-file-manual';
const diagramContEl=document.getElementById('diagramContainer');
if(diagramContEl){
  diagramContEl.addEventListener('click', e=>{
    if(typeof e.button==='number' && e.button!==0) return;
    const target=e.target;
    if(target && target.closest && target.closest(PART_CARD_INTERACTIVE)) return;
    const card=target && target.closest ? target.closest('.space-card[data-conn-id]') : null;
    if(!card){
      lastPartClick={ id: '', time: 0, prevPath: null };
      if(activeHoverPath.length) leaveConn();
      return;
    }
    const cid=card.dataset.connId;
    if(!cid) return;
    const now=Date.now();
    const isDouble=lastPartClick.id===cid && (now-lastPartClick.time)<=450;
    if(isDouble){
      const prevPath=Array.isArray(lastPartClick.prevPath) ? lastPartClick.prevPath : null;
      lastPartClick={ id: '', time: 0, prevPath: null };
      // La selezione torna com'era prima del primo clic del doppio clic.
      if(prevPath){
        activeHoverPath=prevPath.slice();
        scheduleHoverHighlight();
      }
      openSpaceModal(cid);
      return;
    }
    const prevPath=activeHoverPath.slice();
    // Un secondo clic sulla parte già selezionata la deseleziona, senza dover cliccare fuori.
    if(activeHoverPath.length && activeHoverPath[0]===cid){
      lastPartClick={ id: cid, time: now, prevPath };
      leaveConn();
      return;
    }
    lastPartClick={ id: cid, time: now, prevPath };
    hoverConn(cid);
  });
  diagramContEl.addEventListener('dblclick', e=>{
    if(e.target && e.target.closest && e.target.closest('.space-card')) e.preventDefault();
  });
}

// Scorciatoie con il mouse sopra una parte: S apre il modello 3D STEP a tutto
// schermo, D i dettagli, M accende il mirino sulla parte, B apre la scheda
// Baricentro.
document.addEventListener('keydown', e=>{
  if(e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if(e.key==='Escape' && baricentroFullscreenOpen){
    e.preventDefault();
    closeBaricentroFullscreen();
    return;
  }
  if(baricentroFullscreenOpen) return;
  const target=e.target;
  const tag=target && target.tagName ? String(target.tagName).toUpperCase() : '';
  if(tag==='INPUT' || tag==='TEXTAREA' || tag==='SELECT' || (target && target.isContentEditable)) return;
  if(typeof selectMenuActive!=='undefined' && selectMenuActive) return;
  if(document.querySelector('.modal-overlay.open')) return;
  const key=String(e.key||'').toLowerCase();
  if(key!=='s' && key!=='d' && key!=='m' && key!=='b') return;
  const card=document.querySelector('.space-card[data-conn-id]:hover');
  if(!card) return;
  const cid=card.dataset.connId;
  if(!cid) return;
  const pg=typeof getCurrentPage==='function' ? getCurrentPage() : null;
  const conn=pg && (pg.connections||[]).find(c=>c && c.id===cid);
  if(!conn) return;
  e.preventDefault();
  if(key==='m'){
    setFocus('conn', cid);
    return;
  }
  if(key==='s'){
    openBaricentroFullscreen(cid);
    return;
  }
  openSpaceModal(cid);
  if(key==='d') return;
  switchSpaceModalTab('baricentro');
});

// Doppio click sullo sfondo: reimposta la vista
document.getElementById('viewport').addEventListener('scroll', function(){
  viewportRectCache=null;
  handleMobilePagerScroll();
}, { passive: true });
window.addEventListener('scroll', ()=>{ viewportRectCache=null; }, { passive: true });
document.getElementById('viewport').addEventListener('dblclick', function(e){
  if(isMobilePager()) return;
  if(e.target.closest('.box-card') || e.target.closest('.space-card') || e.target.closest('.level-block') || e.target.closest('.phase-block') || e.target.closest('.preview-section') || e.target.closest('button') || e.target.closest('input') || e.target.closest('textarea') || e.target.closest('select') || e.target.closest('.modal-overlay')) return;
  resetZoom();
});

// ===== STICKY LAYOUT =====
function syncStickyOffsets(){
  const toolbar=document.querySelector('.toolbar');
  const tabBar=document.querySelector('.tab-bar');
  const progress=document.querySelector('.progress-bar');
  if(!toolbar||!tabBar||!progress) return;
  const toolbarHeight=toolbar.getBoundingClientRect().height;
  tabBar.style.top=toolbarHeight+'px';
  progress.style.top=(toolbarHeight+tabBar.getBoundingClientRect().height)+'px';
}

// ===== EVENTS =====
// Il ridimensionamento della finestra arriva a raffica: si applica una sola
// volta per frame, con lo stesso stato gia' calcolato dal render.
let resizeFrame=0;
function handleWindowResize(){
  if(resizeFrame) return;
  resizeFrame=requestAnimationFrame(()=>{
    resizeFrame=0;
    viewportRectCache=null;
    syncMobilePagerMode();
    updateMobileChrome();
    const pg=getCurrentPage();
    const inactive=(renderCache && renderCache.pg===pg) ? renderCache.inactiveParts : undefined;
    updateProgressBar(pg, inactive);
    scheduleConnectionsRedraw();
    syncStickyOffsets();
  });
}
window.addEventListener('resize', handleWindowResize);
document.addEventListener('DOMContentLoaded', ()=>{
  prefillSupabaseBar();
  initAppState();
  initBaricentroSync();
  const currentUser = getCurrentAccessUser();
  if (currentUser) {
    updateCurrentUserStorage(currentUser);
    syncUserSession(currentUser, { announceSuccess: false });
  } else {
    try {
      localStorage.removeItem(ACCESS_USER_ID_KEY);
      localStorage.removeItem('user_display_name');
    } catch (e) {}
    openNameGate();
  }
  syncStickyOffsets();
  updateMobileChrome();
  if (isMobilePager()) mobilePageIndex = mobilePagerIndex();
  // Auto-salvataggio continuo ogni 30 secondi (backup di sicurezza).
  // Parte solo dopo aver scelto un utente autorizzato.
  setInterval(() => {
    if (!getCurrentAccessUser()) return;
    try { flushLocalPersist(); } catch (e) {}
  }, 30000);
});

// I timer in background vengono rallentati dal browser: quando la scheda
// torna attiva (o torna la rete) riallinea subito lo stato condiviso.
document.addEventListener('visibilitychange', ()=>{
  if (document.visibilityState === 'hidden') { try { flushLocalPersist(); } catch (e) {} }
  if (document.visibilityState === 'visible' && supabaseClient) requestCloudSync(false);
});
// Controllo leggero e continuo del cloud: se Cascade Bridge (o un altro
// collaboratore) collega un file Fusion a una parte, il simbolo Fusion
// compare subito senza ricaricare la pagina.
setInterval(()=>{
  if (document.visibilityState === 'hidden') return;
  if (!supabaseClient || !getCurrentAccessUser()) return;
  if (cloudSyncRunning || localCloudDirty) return;
  try { requestCloudSync(false); } catch (e) {}
}, 4000);
window.addEventListener('focus', ()=>{
  if (document.visibilityState === 'visible' && supabaseClient && !cloudSyncRunning && !localCloudDirty) requestCloudSync(false);
});
window.addEventListener('online', ()=>{
  updateCloudSaveNotice();
  if (supabaseClient) requestCloudSync(false);
});
window.addEventListener('offline', ()=>{
  setSyncStatus('error', 'Offline');
});

// Scorciatoie cronologia: Ctrl+Z indietro, Ctrl+Y / Ctrl+Shift+Z avanti.
// Dentro i campi di testo resta l'annullamento normale del browser.
document.addEventListener('keydown', (e)=>{
  const mod=e.ctrlKey || e.metaKey;
  if(!mod || e.altKey) return;
  const key=String(e.key||'').toLowerCase();
  if(key!=='z' && key!=='y') return;
  const target=e.target;
  const tag=target && target.tagName ? String(target.tagName).toUpperCase() : '';
  const editable=tag==='INPUT' || tag==='TEXTAREA' || tag==='SELECT' || (target && target.isContentEditable);
  if(editable) return;
  e.preventDefault();
  if(key==='y' || e.shiftKey) redoEditHistory(); else undoEditHistory();
});

// Salva in locale e rimuove la presenza alla chiusura della pagina.
window.addEventListener('pagehide', ()=>{
  try { flushLocalPersist(true); } catch (e) {}
  leavePresence();
});

// ===== MENU A TENDINA PERSONALIZZATI =====
// I select nativi hanno un elenco di sistema impossibile da allineare al tema.
// Il select resta nel DOM, quindi value, form e onchange non cambiano: viene
// coperto da un pulsante trasparente e affiancato da un menu disegnato dall'app.
const SELECT_STATUS_META = {
  todo: { label: 'Da fare', color: '#facc15' },
  'in-progress': { label: 'In corso', color: '#60a5fa' },
  done: { label: 'Fatto', color: '#4ade80' },
  failed: { label: 'Fallito', color: '#f87171' },
  cancelled: { label: 'Annullato', color: '#991b1b' }
};
let selectMenuActive = null;
let selectMenuIndex = -1;
let selectMenuEl = null;

function getSelectMenu(){
  if(selectMenuEl) return selectMenuEl;
  const menu=document.createElement('div');
  menu.id='niceSelectPopup';
  menu.className='nice-select-popup hidden';
  menu.setAttribute('role','listbox');
  document.body.appendChild(menu);
  menu.addEventListener('pointermove', e=>{
    const option=e.target.closest && e.target.closest('.nice-select-option');
    if(option && option.getAttribute('aria-disabled')!=='true' && selectMenuActive) setSelectMenuIndex(Number(option.dataset.index), false);
  });
  menu.addEventListener('click', e=>{
    const option=e.target.closest && e.target.closest('.nice-select-option');
    if(!option) return;
    e.preventDefault();
    e.stopPropagation();
    chooseSelectMenuOption(Number(option.dataset.index));
  });
  document.addEventListener('pointerdown', e=>{
    if(!selectMenuActive) return;
    if(menu.contains(e.target)) return;
    if(e.target.closest && e.target.closest('.select-shell, select.status-select')) return;
    closeSelectMenu();
  }, true);
  document.addEventListener('scroll', e=>{
    if(!selectMenuActive) return;
    if(menu.contains(e.target)) return;
    closeSelectMenu();
  }, true);
  window.addEventListener('resize', ()=>{ if(selectMenuActive) closeSelectMenu(); });
  selectMenuEl=menu;
  return menu;
}

function selectMenuCaption(select){
  if(select.classList.contains('status-select')) return 'Stato';
  if(select.id){
    const label=document.querySelector(`label[for="${select.id}"]`);
    if(label && label.textContent.trim()) return label.textContent.trim().replace(/\s+/g,' ');
  }
  const title=(select.getAttribute('title')||'').split(':')[0].trim();
  return title || 'Seleziona';
}

function positionSelectMenu(menu, select){
  const gap=6, margin=8;
  const rect=select.getBoundingClientRect();
  let width=Math.min(Math.max(rect.width, 208), 320);
  width=Math.min(width, window.innerWidth - margin*2);
  menu.style.width=Math.round(width)+'px';
  const height=menu.offsetHeight;
  let left=rect.left;
  if(left+width>window.innerWidth-margin) left=window.innerWidth-margin-width;
  left=Math.max(margin, left);
  let top=rect.bottom+gap;
  let dropUp=false;
  if(top+height>window.innerHeight-margin){
    const above=rect.top-gap-height;
    if(above>=margin){ top=above; dropUp=true; }
    else { top=Math.max(margin, window.innerHeight-height-margin); }
  }
  menu.style.left=Math.round(left)+'px';
  menu.style.top=Math.round(top)+'px';
  menu.classList.toggle('drop-up', dropUp);
}

function setSelectMenuIndex(index, scroll){
  if(!selectMenuActive || !selectMenuEl) return;
  const options=[...selectMenuEl.querySelectorAll('.nice-select-option')];
  if(!options.length) return;
  const count=options.length;
  let next=((index%count)+count)%count;
  if(options[next].getAttribute('aria-disabled')==='true'){
    const direction=index>=selectMenuIndex?1:-1;
    for(let step=0;step<count;step++){
      next=((next+direction)%count+count)%count;
      if(options[next].getAttribute('aria-disabled')!=='true') break;
    }
  }
  if(options[next].getAttribute('aria-disabled')==='true') return;
  index=next;
  selectMenuIndex=index;
  options.forEach((option,i)=>option.classList.toggle('is-active', i===index));
  const active=options[index];
  selectMenuActive.setAttribute('aria-activedescendant', active.id);
  if(scroll && selectMenuEl){
    const menuRect=selectMenuEl.getBoundingClientRect();
    const activeRect=active.getBoundingClientRect();
    if(activeRect.top<menuRect.top) selectMenuEl.scrollTop-=menuRect.top-activeRect.top+6;
    else if(activeRect.bottom>menuRect.bottom) selectMenuEl.scrollTop+=activeRect.bottom-menuRect.bottom+6;
  }
}

function openSelectMenu(select){
  if(!select || select.disabled) return;
  const menu=getSelectMenu();
  if(selectMenuActive===select && !menu.classList.contains('hidden')){
    closeSelectMenu();
    return;
  }
  closeSelectMenu();
  selectMenuActive=select;
  const options=[...select.options];
  const statusMenu=options.length>0 && options.every(option=>SELECT_STATUS_META[option.value]);
  const caption=selectMenuCaption(select);
  menu.innerHTML=`<div class="nice-select-caption">${escapeHtml(caption)}</div>`+options.map((option,i)=>{
    const status=statusMenu ? SELECT_STATUS_META[option.value] : null;
    const selected=option.selected;
    return `<div class="nice-select-option${selected?' is-selected':''}" id="niceSelectOption${i}" role="option" aria-selected="${selected}" data-index="${i}"${status?` data-status="${option.value}"`:''}${option.disabled?' aria-disabled="true"':''}>
      ${status?'<span class="nice-select-dot"></span>':''}
      <span class="nice-select-label">${escapeHtml(option.text)}</span>
      <svg class="ic nice-select-check" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-check"></use></svg>
    </div>`;
  }).join('');
  menu.classList.remove('hidden');
  menu.classList.remove('drop-up');
  menu.style.visibility='hidden';
  menu.style.left='0px';
  menu.style.top='0px';
  select.setAttribute('aria-expanded','true');
  select.setAttribute('aria-controls',menu.id);
  menu.setAttribute('aria-label',caption);
  positionSelectMenu(menu, select);
  setSelectMenuIndex(select.selectedIndex>=0 ? select.selectedIndex : 0, true);
  menu.style.visibility='';
}

function closeSelectMenu(){
  const select=selectMenuActive;
  if(select){
    select.setAttribute('aria-expanded','false');
    select.removeAttribute('aria-activedescendant');
  }
  if(selectMenuEl){
    selectMenuEl.classList.add('hidden');
    selectMenuEl.classList.remove('drop-up');
    selectMenuEl.innerHTML='';
    selectMenuEl.style.left='';
    selectMenuEl.style.top='';
    selectMenuEl.style.width='';
    selectMenuEl.style.visibility='';
  }
  selectMenuActive=null;
  selectMenuIndex=-1;
}

function chooseSelectMenuOption(index){
  const select=selectMenuActive;
  if(!select) return;
  const option=select.options[index];
  if(!option || option.disabled) return;
  const changed=select.selectedIndex!==index;
  closeSelectMenu();
  if(changed){
    select.selectedIndex=index;
    select.dispatchEvent(new Event('input',{bubbles:true}));
    select.dispatchEvent(new Event('change',{bubbles:true}));
  }
  if(select.isConnected){
    try { select.focus({preventScroll:true}); } catch(e) { select.focus(); }
  }
}

function onCustomSelectKeydown(e){
  const select=(e.target && e.target.tagName==='SELECT') ? e.target : e.currentTarget;
  const open=selectMenuActive===select;
  if(e.key==='Tab'){
    if(open) closeSelectMenu();
    return;
  }
  if(e.key==='Escape'){
    if(open){ e.preventDefault(); closeSelectMenu(); }
    return;
  }
  if(e.key==='ArrowDown' || e.key==='ArrowUp'){
    e.preventDefault();
    if(!open){
      openSelectMenu(select);
    } else {
      setSelectMenuIndex(selectMenuIndex + (e.key==='ArrowDown'?1:-1), true);
    }
    return;
  }
  if(e.key==='Home' || e.key==='End'){
    if(open){
      e.preventDefault();
      setSelectMenuIndex(e.key==='Home'?0:select.options.length-1, true);
    }
    return;
  }
  if(e.key==='Enter' || e.key===' ' || e.key==='Spacebar'){
    e.preventDefault();
    if(!open) openSelectMenu(select);
    else chooseSelectMenuOption(selectMenuIndex);
  }
}

function enhanceCustomSelect(select){
  if(!select || select.dataset.selectShell==='1') return;
  if(!select.parentNode) return;
  select.dataset.selectShell='1';
  const shell=document.createElement('span');
  shell.className='select-shell '+(select.classList.contains('status-select')?'select-shell-status':'select-shell-input');
  select.parentNode.insertBefore(shell, select);
  shell.appendChild(select);
  // Un elemento non focalizzabile: il select sottostante resta il controllo
  // accessibile da tastiera, mentre il mouse/touch usa questa superficie.
  const hit=document.createElement('span');
  hit.className='select-hit';
  hit.setAttribute('aria-hidden','true');
  hit.title=select.getAttribute('title')||'';
  shell.appendChild(hit);
  select.setAttribute('aria-haspopup','listbox');
  select.setAttribute('aria-expanded','false');
  hit.addEventListener('pointerdown', e=>e.stopPropagation());
  hit.addEventListener('click', e=>{
    e.preventDefault();
    e.stopPropagation();
    hit.title=select.getAttribute('title')||'';
    try { select.focus({preventScroll:true}); } catch(err) { select.focus(); }
    openSelectMenu(select);
  });
  select.addEventListener('pointerdown', e=>e.stopPropagation());
  select.addEventListener('mousedown', e=>e.preventDefault());
  select.addEventListener('keydown', onCustomSelectKeydown);
  select.addEventListener('change', ()=>{
    hit.title=select.getAttribute('title')||'';
    if(selectMenuActive===select) closeSelectMenu();
  });
}

function enhanceAllCustomSelects(root=document){
  if(root.matches && root.matches('select')) enhanceCustomSelect(root);
  if(root.querySelectorAll) root.querySelectorAll('select').forEach(enhanceCustomSelect);
}

enhanceAllCustomSelects(document);
const customSelectObserver=new MutationObserver(mutations=>{
  mutations.forEach(mutation=>{
    // Le strade SVG non contengono menu a discesa: si salta tutto il livello.
    if(mutation.target && mutation.target.id==='svg-canvas') return;
    mutation.addedNodes.forEach(node=>{
      if(node.nodeType!==1) return;
      if(node.dataset && node.dataset.selectsReady==='1') return;
      enhanceAllCustomSelects(node);
    });
  });
  if(selectMenuActive && !selectMenuActive.isConnected) closeSelectMenu();
});
customSelectObserver.observe(document.body,{childList:true,subtree:true});

// Le select di stato del diagramma non hanno piu' un involucro dedicato:
// un solo ascoltatore globale apre il menu personalizzato, gestisce tastiera
// e chiusura. Meno nodi e meno listener per ogni parte del diagramma.
document.addEventListener('pointerdown', e=>{
  const sel=e.target && e.target.closest ? e.target.closest('select.status-select:not([disabled])') : null;
  if(!sel) return;
  e.preventDefault();
  e.stopPropagation();
  try { sel.focus({preventScroll:true}); } catch(err) { sel.focus(); }
  if(selectMenuActive===sel) closeSelectMenu();
  else openSelectMenu(sel);
}, true);
document.addEventListener('keydown', e=>{
  const sel=e.target;
  if(sel && sel.tagName==='SELECT' && sel.classList.contains('status-select')) onCustomSelectKeydown(e);
}, true);
document.addEventListener('change', e=>{
  const sel=e.target;
  if(sel && sel.classList && sel.classList.contains('status-select') && selectMenuActive===sel) closeSelectMenu();
}, true);

// ===== BARICENTRO =====
// Legge in sola lettura le pubblicazioni Baricentro dalla tabella Appwrite
// `published` (nessuna chiave API) e salva il payload sulla connessione della
// parte (`baricentroData`). Il modello GLB resta pubblico in Appwrite: nel
// diagramma si salva solo il suo URL dentro il payload.
const BARICENTRO_POLL_MS = 15000;
const BARICENTRO_ROW_LIMIT = 100;
let baricentroFetchInFlight = false;
let baricentroPollTimer = null;
let baricentroViewerOpen = false;
let baricentroViewerConnId = '';
let baricentroViewerModule = null;

function getBaricentroConfig(){
  const raw = (typeof window !== 'undefined') ? window.BARICENTRO_CLOUD : null;
  if(!raw || typeof raw !== 'object') return null;
  const endpoint = String(raw.endpoint || '').trim().replace(/\/+$/, '');
  const projectId = String(raw.projectId || '').trim();
  const databaseId = String(raw.databaseId || '').trim();
  const publishedTable = String(raw.publishedTable || '').trim();
  const bucketId = String(raw.bucketId || '').trim();
  if(!endpoint || !projectId || !databaseId || !publishedTable || !bucketId) return null;
  return { endpoint, projectId, databaseId, publishedTable, bucketId };
}

// Deve restare identica a normalizePartName di Baricentro (src/core/publish.js).
function normalizeBaricentroName(value){
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\.(step|stp)$/i, '')
    .replace(/\s+/g, ' ');
}

function baricentroPartKeys(conn){
  if(!conn) return [];
  const list = [];
  if(conn.file) list.push(conn.file);
  if(conn.fileManual === true && conn.manualFile) list.push(conn.manualFile);
  if(conn.fileLocked === true && conn.lockedFile) list.push(conn.lockedFile);
  if(conn.fusionName) list.push(conn.fusionName);
  return list.map(normalizeBaricentroName).filter(Boolean);
}

function baricentroRowMatchesPart(row, conn, pageId){
  if(!row || !conn) return false;
  const rowPart = String(row.partId || '').trim();
  if(rowPart){
    // Con partId si abbina solo quella parte: due parti con lo stesso nome
    // (es. una modifica singola) non devono ricevere gli stessi dati.
    if(rowPart !== String(conn.id || '').trim()) return false;
    const rowPage = String(row.pageId || '').trim();
    const page = String(pageId || '').trim();
    return !rowPage || !page || rowPage === page;
  }
  const names = new Set(baricentroPartKeys(conn));
  if(!names.size) return false;
  const rowFile = normalizeBaricentroName(row.fileLower || row.file || row.name || '');
  return Boolean(rowFile && names.has(rowFile));
}

function parseBaricentroPayload(raw){
  if(!raw) return null;
  if(typeof raw === 'object') return raw;
  try{
    const d = JSON.parse(String(raw));
    return d && typeof d === 'object' ? d : null;
  }catch(e){ return null; }
}

async function fetchBaricentroPublished(){
  const cfg = getBaricentroConfig();
  if(!cfg) return null;
  const qs = new URLSearchParams();
  qs.append('queries[]', JSON.stringify({ method: 'limit', values: [BARICENTRO_ROW_LIMIT] }));
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(), 10000);
  try{
    const res = await fetch(`${cfg.endpoint}/tablesdb/${cfg.databaseId}/tables/${cfg.publishedTable}/rows?${qs.toString()}`, {
      headers: { 'X-Appwrite-Project': cfg.projectId },
      signal: controller.signal
    });
    if(!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data && data.rows) ? data.rows : [];
  }catch(e){
    return null;
  }finally{
    clearTimeout(timer);
  }
}

function parseBaricentroData(c){
  const raw = c && c.baricentroData;
  if(!raw) return null;
  if(typeof raw === 'object') return raw;
  try{
    const d = JSON.parse(String(raw));
    return d && typeof d === 'object' ? d : null;
  }catch(e){ return null; }
}

function applyBaricentroUpdates(rows){
  if(!Array.isArray(rows)) return false;
  if(typeof appState === 'undefined' || !appState || !Array.isArray(appState.pages)) return false;
  let changed = false;
  const updatedIds = new Set();
  appState.pages.forEach(pg=>{
    if(!pg || !Array.isArray(pg.connections)) return;
    const rowsById = new Map();
    rows.forEach(row=>{ if(row && row.$id) rowsById.set(String(row.$id), row); });
    // Copie di passaggio (zona a modifica singola): copia -> id sorgente.
    let ptMap = null;
    try{ ptMap = baricentroPassThroughSourceMap(pg); }catch(e){ ptMap = null; }
    const ptSources = new Set(ptMap ? ptMap.values() : []);
    const pageKey = String(pg.id || '').trim();
    // Tra due parti omonime il collegamento Baricentro vale per la copia di
    // passaggio: una riga pubblicata sulla sorgente si porta sulla copia.
    const rowMatchesConn = (row, c) => {
      if(!row || !c) return false;
      const cid = String(c.id || '').trim();
      const rowPart = String(row.partId || '').trim();
      if(rowPart){
        const rowPage = String(row.pageId || '').trim();
        if(rowPage && pageKey && rowPage !== pageKey) return false;
        if(rowPart === cid) return !ptSources.has(cid);
        return Boolean(ptMap && ptMap.get(cid) === rowPart);
      }
      // Pubblicazioni vecchie senza partId: si abbina per nome; se c'è una
      // copia di passaggio omonima, vince la copia e non la sorgente.
      if(ptSources.has(cid)) return false;
      return baricentroRowMatchesPart(row, c, pg.id);
    };
    pg.connections.forEach(c=>{
      if(!c) return;
      let best = null;
      rows.forEach(row=>{
        if(!rowMatchesConn(row, c)) return;
        if(!best || String(row.updatedAt || '').trim() > String(best.updatedAt || '').trim()) best = row;
      });
      if(best){
        const payload = parseBaricentroPayload(best.payload);
        if(!payload) return;
        const nextUpdated = String(best.updatedAt || payload.updatedAt || '');
        const nextData = JSON.stringify(payload);
        const nextPart = String(best.partId || '').trim();
        const prevUpdated = String(c.baricentroUpdatedAt || '');
        const prevRowId = String(c.baricentroRowId || '');
        const prevPart = String(c.baricentroPartId || '');
        const prevData = typeof c.baricentroData === 'string'
          ? c.baricentroData
          : (c.baricentroData ? JSON.stringify(c.baricentroData) : '');
        if(prevUpdated === nextUpdated && prevRowId === String(best.$id || '') && prevPart === nextPart && prevData === nextData) return;
        c.baricentroData = nextData;
        c.baricentroUpdatedAt = nextUpdated;
        c.baricentroRowId = best.$id || '';
        c.baricentroPartId = nextPart;
        changed = true;
        updatedIds.add(c.id);
        return;
      }
      // Dato vecchio copiato per nome su una parte diversa da quella pubblicata:
      // si toglie. Se la riga pubblicata non esiste più (collegamento rotto da
      // Cascade Bridge o macchina eliminata da Baricentro) si toglie il dato,
      // ma solo quando l'elenco ricevuto è completo (sotto il limite righe).
      if(c.baricentroRowId){
        const oldRow = rowsById.get(String(c.baricentroRowId));
        const oldPart = oldRow ? String(oldRow.partId || '').trim() : '';
        const rowGone = !oldRow && rows.length < BARICENTRO_ROW_LIMIT;
        if(rowGone || (oldPart && oldPart !== String(c.id || '').trim())){
          delete c.baricentroData;
          delete c.baricentroUpdatedAt;
          delete c.baricentroRowId;
          delete c.baricentroPartId;
          changed = true;
          updatedIds.add(c.id);
        }
      }
    });
    // Nelle zone a modifica singola la copia di passaggio è la parte attuale:
    // il dato resta sulla copia e non sulla sorgente con lo stesso nome.
    if(ptMap && ptMap.size){
      pg.connections.forEach(pt=>{
        if(!pt || !ptMap.has(pt.id)) return;
        const src = pg.connections.find(x=>x && x.id===ptMap.get(pt.id));
        if(!src || !parseBaricentroData(pt) || !parseBaricentroData(src)) return;
        const sameRow = pt.baricentroRowId && src.baricentroRowId && String(pt.baricentroRowId)===String(src.baricentroRowId);
        const sameUpd = pt.baricentroUpdatedAt && src.baricentroUpdatedAt && String(pt.baricentroUpdatedAt)===String(src.baricentroUpdatedAt);
        const sameName = normalizeBaricentroName(src.file) && normalizeBaricentroName(src.file)===normalizeBaricentroName(pt.file);
        if(sameRow || sameUpd || (sameName && !src.baricentroPartId)){
          delete src.baricentroData;
          delete src.baricentroUpdatedAt;
          delete src.baricentroRowId;
          delete src.baricentroPartId;
          changed = true;
          updatedIds.add(src.id);
        }
      });
    }
  });
  if(changed){
    try{ saveAppState({ skipPrepare: true }); }catch(e){ console.warn('Salvataggio dati Baricentro non riuscito:', e); }
    try{ renderDiagram(); }catch(e){}
    const modal = document.getElementById('spaceModal');
    if(modal && !modal.classList.contains('hidden')){
      const cid = (document.getElementById('spaceConnId') || {}).value;
      if(cid && updatedIds.has(cid)){
        const pg = getCurrentPage();
        const c = pg && (pg.connections || []).find(x=>x.id === cid);
        if(c) renderSpaceBaricentroInfo(c);
      }
    }
  }
  return changed;
}

async function baricentroSyncNow(){
  if(baricentroFetchInFlight) return;
  if(!getBaricentroConfig()) return;
  if(typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  baricentroFetchInFlight = true;
  try{
    const rows = await fetchBaricentroPublished();
    if(rows) applyBaricentroUpdates(rows);
  }catch(e){
    /* errore di rete: l'app continua a funzionare, si riprova al prossimo giro */
  }finally{
    baricentroFetchInFlight = false;
  }
}

function initBaricentroSync(){
  if(!getBaricentroConfig()) return;
  baricentroSyncNow();
  if(baricentroPollTimer) clearInterval(baricentroPollTimer);
  baricentroPollTimer = setInterval(baricentroSyncNow, BARICENTRO_POLL_MS);
  document.addEventListener('visibilitychange', ()=>{
    if(document.visibilityState === 'visible') baricentroSyncNow();
  });
}

function formatBaricentroNumber(value, digits, suffix){
  if(value === null || value === undefined || value === '') return '';
  const n = Number(value);
  if(!Number.isFinite(n)) return '';
  const text = n.toLocaleString('it-IT', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return suffix ? `${text} ${suffix}` : text;
}

function formatBaricentroDate(iso){
  if(!iso) return '';
  const d = new Date(iso);
  if(Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function renderSpaceBaricentroInfo(c){
  const section = document.getElementById('spaceBaricentroSection');
  const box = document.getElementById('spaceBaricentroInfo');
  const empty = document.getElementById('spaceBaricentroEmpty');
  const actions = document.getElementById('spaceBaricentroActions');
  const download = document.getElementById('spaceBaricentroDownload');
  const badge = document.getElementById('spaceTabBaricentroBadge');
  if(!section || !box) return;
  const payload = baricentroDataForConn(c, (typeof getCurrentPage==='function') ? getCurrentPage() : null);
  if(!payload){
    box.innerHTML = '';
    if(empty) empty.classList.remove('hidden');
    if(actions) actions.classList.add('hidden');
    if(badge) badge.classList.add('hidden');
    if(download) download.removeAttribute('href');
    if(baricentroViewerOpen && baricentroViewerConnId === (c && c.id)) closeBaricentroViewer();
    return;
  }
  if(empty) empty.classList.add('hidden');
  if(badge) badge.classList.remove('hidden');
  const rows = [];
  const modelText = payload.name || payload.file || '—';
  rows.push(`<div class="fusion-part-row"><span>Modello</span><b>${escapeHtml(modelText)}</b></div>`);
  const updated = c.baricentroUpdatedAt || payload.updatedAt || '';
  if(updated) rows.push(`<div class="fusion-part-row"><span>Ultimo aggiornamento</span><b>${escapeHtml(formatBaricentroDate(updated))}</b></div>`);

  const massBits = [];
  const mass = formatBaricentroNumber(payload.massG, 2, 'g');
  const weight = formatBaricentroNumber(payload.weightN, 3, 'N');
  if(mass) massBits.push(mass);
  if(weight) massBits.push(weight);
  rows.push(`<div class="fusion-part-row"><span>Massa</span><b>${escapeHtml(massBits.length ? massBits.join(' · ') : '—')}</b></div>`);

  const volume = formatBaricentroNumber(payload.volumeCm3, 2, 'cm³');
  rows.push(`<div class="fusion-part-row"><span>Volume</span><b>${escapeHtml(volume || '—')}</b></div>`);

  if(Array.isArray(payload.coM) && payload.coM.length === 3 && payload.coM.every(v=>v !== null && v !== undefined && Number.isFinite(Number(v)))){
    const com = payload.coM.map(v=>formatBaricentroNumber(v, 2)).join(' · ');
    rows.push(`<div class="fusion-part-row"><span>Baricentro (CoM)</span><b>${escapeHtml(com)} mm</b></div>`);
  }

  const bodies = [];
  if(payload.bodyCount !== null && payload.bodyCount !== undefined) bodies.push(String(payload.bodyCount));
  if(payload.activeBodyCount !== null && payload.activeBodyCount !== undefined && String(payload.activeBodyCount) !== String(payload.bodyCount)){
    bodies.push(`${payload.activeBodyCount} attivi`);
  }
  if(bodies.length) rows.push(`<div class="fusion-part-row"><span>Corpi</span><b>${escapeHtml(bodies.join(' · '))}</b></div>`);

  const frontSection = payload.section && typeof payload.section === 'object' ? payload.section : null;
  if(frontSection){
    const sectionBits = [];
    if(frontSection.label) sectionBits.push(String(frontSection.label));
    const sectionArea = formatBaricentroNumber(frontSection.areaMm2, 2, 'mm²');
    if(sectionArea) sectionBits.push('area ' + sectionArea);
    const sectionW = formatBaricentroNumber(frontSection.widthMm, 1);
    const sectionH = formatBaricentroNumber(frontSection.heightMm, 1);
    if(sectionW && sectionH) sectionBits.push(sectionW + ' × ' + sectionH + ' mm');
    rows.push(`<div class="fusion-part-row"><span>Sezione frontale</span><b>${escapeHtml(sectionBits.length ? sectionBits.join(' · ') : '—')}</b></div>`);
  }

  const stem = payload.stem && typeof payload.stem === 'object' ? payload.stem : null;
  if(stem && stem.enabled){
    const verdict = stem.verdict && typeof stem.verdict === 'object' ? stem.verdict : null;
    if(verdict){
      const tone = ['good', 'warn', 'bad'].includes(String(verdict.tone || '')) ? String(verdict.tone) : 'neutral';
      const label = escapeHtml(verdict.label || verdict.key || '—');
      const phrase = verdict.phrase ? ` · ${escapeHtml(verdict.phrase)}` : '';
      rows.push(`<div class="fusion-part-row"><span>STEM</span><b><span class="baricentro-badge ${tone}">${label}</span>${phrase}</b></div>`);
    }
    const calc = formatBaricentroNumber(stem.calcFromNoseMm, 2, 'mm');
    if(calc) rows.push(`<div class="fusion-part-row"><span>CoM dal muso</span><b>${escapeHtml(calc)}</b></div>`);
    const ideal = formatBaricentroNumber(stem.idealFromNoseMm, 2, 'mm');
    if(ideal) rows.push(`<div class="fusion-part-row"><span>Ideale dal muso</span><b>${escapeHtml(ideal)}</b></div>`);
    const delta = formatBaricentroNumber(stem.deltaSignedMm, 2, 'mm');
    if(delta) rows.push(`<div class="fusion-part-row"><span>Scostamento</span><b>${escapeHtml(delta)}</b></div>`);
    const target = formatBaricentroNumber(stem.targetPercent, 1, '%');
    if(target) rows.push(`<div class="fusion-part-row"><span>Obiettivo</span><b>${escapeHtml(target)}</b></div>`);
  }

  const hasModel = !!(payload.model && payload.model.url);
  if(!hasModel){
    rows.push('<div class="fusion-part-row"><span>Modello 3D</span><b>Non disponibile per questa pubblicazione</b></div>');
  }

  let warningsHtml = '';
  if(Array.isArray(payload.warnings) && payload.warnings.length){
    warningsHtml = '<div class="baricentro-warnings"><div class="fusion-part-sub">Avvisi</div><ul>' +
      payload.warnings.map(w=>`<li>${escapeHtml(String(w))}</li>`).join('') + '</ul></div>';
  }
  box.innerHTML = rows.join('') + warningsHtml;

  if(actions) actions.classList.toggle('hidden', !hasModel);
  if(download){
    if(hasModel) download.setAttribute('href', payload.model.url);
    else download.removeAttribute('href');
  }
  const openBtn = document.getElementById('spaceBaricentroOpen');
  if(openBtn) openBtn.textContent = baricentroViewerOpen && baricentroViewerConnId === (c && c.id) ? 'Chiudi modello 3D' : 'Apri modello 3D';
  // Scheda Baricentro aperta: mostra subito il modello 3D appena c'è.
  const panel = document.getElementById('spaceTabBaricentro');
  if(hasModel && panel && !panel.classList.contains('hidden') && !(baricentroViewerOpen && baricentroViewerConnId === c.id)){
    openBaricentroModel(true);
  }
}

function switchSpaceModalTab(tab){
  const isBar = tab === 'baricentro';
  const details = document.getElementById('spaceTabDetails');
  const panel = document.getElementById('spaceTabBaricentro');
  const detailsBtn = document.getElementById('spaceTabDetailsBtn');
  const barBtn = document.getElementById('spaceTabBaricentroBtn');
  if(details) details.classList.toggle('hidden', isBar);
  if(panel) panel.classList.toggle('hidden', !isBar);
  if(detailsBtn){
    detailsBtn.classList.toggle('is-active', !isBar);
    detailsBtn.setAttribute('aria-selected', String(!isBar));
  }
  if(barBtn){
    barBtn.classList.toggle('is-active', isBar);
    barBtn.setAttribute('aria-selected', String(isBar));
  }
  if(!isBar){
    if(baricentroViewerOpen) closeBaricentroViewer();
    return;
  }
  const cid = (document.getElementById('spaceConnId') || {}).value;
  const pg = getCurrentPage();
  const c = pg && (pg.connections || []).find(x => x.id === cid);
  if(c){
    renderSpaceBaricentroInfo(c);
    baricentroSyncNow();
  }
}

function closeBaricentroViewer(){
  if(baricentroViewerModule && typeof baricentroViewerModule.disposeBaricentroViewer === 'function'){
    try{ baricentroViewerModule.disposeBaricentroViewer(); }catch(e){}
  }
  baricentroViewerOpen = false;
  baricentroViewerConnId = '';
  const container = document.getElementById('spaceBaricentroViewer');
  if(container){
    container.classList.add('hidden');
    container.innerHTML = '';
  }
  const btn = document.getElementById('spaceBaricentroOpen');
  if(btn) btn.textContent = 'Apri modello 3D';
}

let baricentroFullscreenOpen = false;
let baricentroFullscreenConnId = '';

function closeBaricentroFullscreen(){
  if(!baricentroFullscreenOpen) return;
  if(baricentroViewerModule && typeof baricentroViewerModule.disposeBaricentroViewer === 'function'){
    try{ baricentroViewerModule.disposeBaricentroViewer(); }catch(e){}
  }
  baricentroFullscreenOpen = false;
  baricentroFullscreenConnId = '';
  const viewer = document.getElementById('baricentroFullscreenViewer');
  if(viewer) viewer.innerHTML = '';
  const overlay = document.getElementById('baricentroFullscreen');
  if(overlay) overlay.classList.add('hidden');
  document.body.classList.remove('baricentro-fullscreen-open');
}

async function openBaricentroFullscreen(cid){
  const pg = getCurrentPage();
  const c = pg && (pg.connections || []).find(x=>x && x.id === cid);
  if(!c) return;
  const payload = parseBaricentroData(c);
  const url = payload && payload.model && payload.model.url;
  if(!url){
    showToast('Modello 3D non disponibile per questa pubblicazione', 'info');
    return;
  }
  const overlay = document.getElementById('baricentroFullscreen');
  const viewer = document.getElementById('baricentroFullscreenViewer');
  if(!overlay || !viewer) return;
  if(baricentroViewerOpen) closeBaricentroViewer();
  if(baricentroFullscreenOpen) closeBaricentroFullscreen();
  baricentroFullscreenOpen = true;
  baricentroFullscreenConnId = cid;
  const title = document.getElementById('baricentroFullscreenTitle');
  if(title) title.textContent = (payload.name || payload.file || c.file || 'Macchina') + ' · 3D STEP';
  overlay.classList.remove('hidden');
  document.body.classList.add('baricentro-fullscreen-open');
  viewer.innerHTML = '<p class="baricentro-viewer-loading">Caricamento modello 3D…</p>';
  try{
    if(!baricentroViewerModule) baricentroViewerModule = await import('./baricentro-viewer.js');
    if(!baricentroFullscreenOpen || baricentroFullscreenConnId !== cid) return;
    baricentroViewerModule.showBaricentroGLB(viewer, url, payload.name || payload.file || '');
  }catch(e){
    console.warn('Visualizzatore 3D non disponibile:', e);
    if(baricentroFullscreenOpen && baricentroFullscreenConnId === cid){
      viewer.innerHTML = '<div class="baricentro-viewer-error"><p>Modello 3D non caricato.</p><a href="' +
        escapeHtml(url) + '" target="_blank" rel="noopener">Apri il file GLB</a></div>';
    }
  }
}

async function openBaricentroModel(force){
  const cid = (document.getElementById('spaceConnId') || {}).value;
  const pg = getCurrentPage();
  const c = pg && (pg.connections || []).find(x=>x.id === cid);
  if(!c) return;
  const payload = parseBaricentroData(c);
  const url = payload && payload.model && payload.model.url;
  const container = document.getElementById('spaceBaricentroViewer');
  if(!url || !container){
    showToast('Modello 3D non disponibile per questa pubblicazione', 'info');
    return;
  }
  if(baricentroViewerOpen && baricentroViewerConnId === cid){
    if(force === true) return;
    closeBaricentroViewer();
    return;
  }
  closeBaricentroViewer();
  baricentroViewerOpen = true;
  baricentroViewerConnId = cid;
  container.classList.remove('hidden');
  container.innerHTML = '<p class="baricentro-viewer-loading">Caricamento modello 3D…</p>';
  const btn = document.getElementById('spaceBaricentroOpen');
  if(btn) btn.textContent = 'Chiudi modello 3D';
  try{
    if(!baricentroViewerModule) baricentroViewerModule = await import('./baricentro-viewer.js');
    if(!baricentroViewerOpen || baricentroViewerConnId !== cid) return;
    baricentroViewerModule.showBaricentroGLB(container, url, payload.name || payload.file || '');
  }catch(e){
    console.warn('Visualizzatore 3D non disponibile:', e);
    if(baricentroViewerOpen && baricentroViewerConnId === cid){
      container.innerHTML = '<div class="baricentro-viewer-error"><p>Modello 3D non caricato.</p><a href="' +
        escapeHtml(url) + '" target="_blank" rel="noopener">Apri il file GLB</a></div>';
    }
  }
}
