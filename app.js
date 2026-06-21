/* ============================================================
   CREASE — Club Cricket Scorer
   Data model, persistence, and scoring engine
   ============================================================ */

const DB = {
  players: {},   // id -> {id, name, teamId}
  teams: {},     // id -> {id, name}
  matches: {},   // id -> match object (see createMatch)
  tournaments: {} // id -> tournament object (see createTournament)
};

let CURRENT_MATCH_ID = null;
let CURRENT_INNINGS_IDX = null;
let SELECTING = null; // tracks what a modal pick is for, e.g. {type:'striker'} etc.

// When a match is started from a tournament fixture (group match or knockout
// round) rather than the plain "New match" button, this holds the linkage so
// createMatch() tags the match accordingly. Cleared after each match is created.
let PENDING_TOURNAMENT_CONTEXT = null; // {tournamentId, groupId, knockoutRoundId, lockTeamA, lockTeamB}

// Undo support: snapshot the whole match object before each ball is recorded.
// Restoring a snapshot is far more reliable than writing reverse-logic for
// every ball/extra/wicket combination, and can't drift out of sync as the
// scoring logic changes.
const UNDO_STACKS = {}; // matchId -> array of JSON-stringified match snapshots

function pushUndoSnapshot(match){
  if(!UNDO_STACKS[match.id]) UNDO_STACKS[match.id] = [];
  const stack = UNDO_STACKS[match.id];
  stack.push(JSON.stringify(match));
  if(stack.length > 30) stack.shift(); // cap history so memory/storage stay bounded
}

function canUndo(match){
  return !!(UNDO_STACKS[match.id] && UNDO_STACKS[match.id].length > 0);
}

async function undoLastBall(match){
  const stack = UNDO_STACKS[match.id];
  if(!stack || stack.length === 0){
    showToast('Nothing to undo');
    return false;
  }
  const prevSnapshot = JSON.parse(stack.pop());
  // Replace the match contents in place so DB.matches keeps pointing at the same object
  Object.keys(match).forEach(k => delete match[k]);
  Object.assign(match, prevSnapshot);
  CURRENT_INNINGS_IDX = match.innings.length - 1;
  await saveAll();
  return true;
}

function uid(prefix){
  return prefix + '_' + Math.random().toString(36).slice(2,9) + Date.now().toString(36).slice(-4);
}

function showToast(msg){
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(()=>t.classList.remove('show'), 1800);
}

/* ---------------- Persistence ----------------
   window.storage (the Claude artifact key/value API) is only available when
   this file is rendered inside an artifact. If it's opened directly as a
   plain HTML file (double-clicked, file://, hosted elsewhere), window.storage
   is undefined and every call would throw — which is why nothing was saving.
   STORE below picks whichever backend is actually available, once, and both
   saveAll/loadAll go through it so the app works in either context. */

const STORE = (function(){
  const hasArtifactStorage = (typeof window !== 'undefined') && !!window.storage
    && typeof window.storage.get === 'function' && typeof window.storage.set === 'function';

  if(hasArtifactStorage){
    return {
      backend: 'artifact',
      async get(key){
        try{ return await window.storage.get(key); }
        catch(e){ return null; }
      },
      async set(key, value){
        return await window.storage.set(key, value);
      }
    };
  }

  // Fallback: localStorage, namespaced so it doesn't collide with anything else on the page.
  return {
    backend: 'localStorage',
    async get(key){
      try{
        const raw = localStorage.getItem('crease:' + key);
        if(raw === null) return null;
        return {key, value: raw, shared: false};
      }catch(e){ return null; }
    },
    async set(key, value){
      try{
        localStorage.setItem('crease:' + key, value);
        return {key, value, shared:false};
      }catch(e){
        console.error('localStorage set failed', e);
        return null;
      }
    }
  };
})();

async function saveAll(){
  try{
    const results = await Promise.all([
      STORE.set('db:players', JSON.stringify(DB.players)),
      STORE.set('db:teams', JSON.stringify(DB.teams)),
      STORE.set('db:matches', JSON.stringify(DB.matches)),
      STORE.set('db:tournaments', JSON.stringify(DB.tournaments))
    ]);
    if(results.some(r => !r)){
      showToast('Could not save — storage error');
    }
  }catch(e){
    console.error('Save failed', e);
    showToast('Could not save — storage error');
  }
}

async function loadAll(){
  try{
    const p = await STORE.get('db:players');
    DB.players = p ? JSON.parse(p.value) : {};
  }catch(e){ DB.players = {}; }
  try{
    const t = await STORE.get('db:teams');
    DB.teams = t ? JSON.parse(t.value) : {};
  }catch(e){ DB.teams = {}; }
  try{
    const m = await STORE.get('db:matches');
    DB.matches = m ? JSON.parse(m.value) : {};
  }catch(e){ DB.matches = {}; }
  try{
    const tn = await STORE.get('db:tournaments');
    DB.tournaments = tn ? JSON.parse(tn.value) : {};
  }catch(e){ DB.tournaments = {}; }
}

function seedDemoDataIfEmpty(){
  if(Object.keys(DB.teams).length > 0) return;
  const teamA = uid('team'); const teamB = uid('team');
  DB.teams[teamA] = {id:teamA, name:'Riverside CC'};
  DB.teams[teamB] = {id:teamB, name:'Oakfield CC'};
  const namesA = ['Sam Carter','Jay Patel','Tom Wright','Leo Bennett','Ravi Shah','Eli Foster','Max Turner','Omar Khalil','Finn Walsh','Ben Hale','Theo Marsh'];
  const namesB = ['Will Hughes','Dan Cross','Arjun Mehta','Noah Reid','Charlie Pike','Hugo Ford','Sami Yousuf','Joel Banks','Rory Quinn','Aiden Cole','Kai Sutton'];
  namesA.forEach(n=>{ const id=uid('pl'); DB.players[id]={id,name:n,teamId:teamA}; });
  namesB.forEach(n=>{ const id=uid('pl'); DB.players[id]={id,name:n,teamId:teamB}; });
}

/* ---------------- Match data model ----------------
A match has:
  id, format ('limited'|'multiday'), oversLimit (per innings, null if multiday),
  teamA, teamB, venue, tossWinner, tossChoice, status ('live'|'completed'),
  innings: [ inningsObj, ... ]   (1 or 2 for limited; up to 4 for multiday, but we support 2 for simplicity of multi-day too)

inningsObj:
  battingTeam, bowlingTeam,
  totalRuns, totalWickets, totalBalls (legal balls bowled, used to derive overs),
  battingOrder: [playerId,...] (order players come in),
  batters: { playerId: {runs, balls, fours, sixes, out, outType, outBowler, outFielder, dismissed} },
  bowlers: { playerId: {ballsBowled, runsConceded, wickets, maidens, oversCompleted...} } -- we derive maidens from over history
  overs: [ overObj, ... ]  each overObj = {bowlerId, balls:[ballEvent,...]}
  currentStrikerId, currentNonStrikerId, currentBowlerId,
  fallOfWickets: [{wicket, runs, over, batterId}],
  target: number|null (set on 2nd innings of limited overs)
  closed: bool

ballEvent:
  { type: 'run'|'wide'|'noball'|'bye'|'legbye'|'wicket', runs, extraRuns, isLegal,
    batterId, bowlerId, wicketType, dismissedBatterId, fielderName, timestamp }
================================================================= */

function createMatch(opts){
  const id = uid('match');
  const match = {
    id,
    format: opts.format,
    oversLimit: opts.format === 'limited' ? parseInt(opts.overs) : null,
    teamA: opts.teamA,
    teamB: opts.teamB,
    venue: opts.venue || '',
    tossWinner: opts.tossTeam,
    tossChoice: opts.tossChoice,
    status: 'live',
    createdAt: Date.now(),
    innings: [],
    // Tournament linkage — all null for a standalone friendly/club match
    tournamentId: opts.tournamentId || null,
    groupId: opts.groupId || null,
    knockoutRoundId: opts.knockoutRoundId || null
  };
  // Determine batting order for innings 1
  const firstBattingTeam = (opts.tossChoice === 'bat') ? opts.tossTeam : (opts.tossTeam === opts.teamA ? opts.teamB : opts.teamA);
  const firstBowlingTeam = (firstBattingTeam === opts.teamA) ? opts.teamB : opts.teamA;
  match.innings.push(newInnings(firstBattingTeam, firstBowlingTeam));
  DB.matches[id] = match;
  return match;
}

function newInnings(battingTeam, bowlingTeam){
  return {
    battingTeam, bowlingTeam,
    totalRuns: 0, totalWickets: 0, totalBalls: 0,
    battingOrder: [],
    batters: {},
    bowlers: {},
    overs: [],
    currentStrikerId: null,
    currentNonStrikerId: null,
    currentBowlerId: null,
    fallOfWickets: [],
    target: null,
    closed: false
  };
}

function getMatch(id){ return DB.matches[id]; }
function getCurrentInnings(match){ return match.innings[match.innings.length - 1]; }

function teamPlayers(teamId){
  return Object.values(DB.players).filter(p => p.teamId === teamId);
}

/* ---------------- Overs / balls math ---------------- */

function ballsToOversStr(balls){
  const o = Math.floor(balls/6);
  const b = balls % 6;
  return o + '.' + b;
}

function currentOverBalls(innings){
  if(innings.overs.length === 0) return [];
  return innings.overs[innings.overs.length-1].balls;
}

function isLegalDelivery(type){
  return type !== 'wide' && type !== 'noball';
}

/* ---------------- Core scoring action ---------------- */

function ensureBatterRecord(innings, playerId){
  if(!innings.batters[playerId]){
    innings.batters[playerId] = {runs:0, balls:0, fours:0, sixes:0, out:false, outType:null, outBowlerId:null, outFielder:null, dismissedOnBall:null};
  }
  if(!innings.battingOrder.includes(playerId)){
    innings.battingOrder.push(playerId);
  }
}

function ensureBowlerRecord(innings, playerId){
  if(!innings.bowlers[playerId]){
    innings.bowlers[playerId] = {ballsBowled:0, runsConceded:0, wickets:0};
  }
}

function startNewOverIfNeeded(innings, bowlerId){
  const balls = currentOverBalls(innings);
  const lastOver = innings.overs[innings.overs.length-1];
  if(!lastOver || legalCount(lastOver.balls) >= 6){
    innings.overs.push({bowlerId, balls:[]});
  }
}

function legalCount(balls){
  return balls.filter(b => isLegalDelivery(b.type)).length;
}

function recordBall(match, innings, event){
  // event: {type, runs (bat runs), extraRuns, wicketType, fielderName}
  ensureBatterRecord(innings, innings.currentStrikerId);
  ensureBowlerRecord(innings, innings.currentBowlerId);
  startNewOverIfNeeded(innings, innings.currentBowlerId);

  const over = innings.overs[innings.overs.length-1];
  const batter = innings.batters[innings.currentStrikerId];
  const bowler = innings.bowlers[innings.currentBowlerId];
  const legal = isLegalDelivery(event.type);

  let runsThisBall = 0; // total runs added to team score this ball

  if(event.type === 'run'){
    runsThisBall = event.runs;
    batter.runs += event.runs;
    batter.balls += 1;
    if(event.runs === 4) batter.fours += 1;
    if(event.runs === 6) batter.sixes += 1;
    bowler.runsConceded += event.runs;
  } else if(event.type === 'wide'){
    runsThisBall = event.extraRuns || 1;
    bowler.runsConceded += runsThisBall;
  } else if(event.type === 'noball'){
    runsThisBall = 1 + event.runs; // 1 penalty + any runs scored off the bat
    batter.balls += 1;
    if(event.runs > 0){
      batter.runs += event.runs;
      if(event.runs === 4) batter.fours += 1;
      if(event.runs === 6) batter.sixes += 1;
    }
    bowler.runsConceded += runsThisBall;
  } else if(event.type === 'bye'){
    runsThisBall = event.extraRuns;
    batter.balls += 1;
    bowler.runsConceded += runsThisBall;
  } else if(event.type === 'legbye'){
    runsThisBall = event.extraRuns;
    batter.balls += 1;
    bowler.runsConceded += runsThisBall;
  } else if(event.type === 'wicket'){
    batter.balls += (event.alsoRun === undefined ? 1 : 1);
    runsThisBall = event.runs || 0;
    if(runsThisBall > 0) batter.runs += runsThisBall;
    bowler.wickets += 1;
    bowler.runsConceded += (event.wicketType === 'runout' ? 0 : 0) + runsThisBall;
    const dismissedId = event.dismissedBatterId || innings.currentStrikerId;
    innings.batters[dismissedId].out = true;
    innings.batters[dismissedId].outType = event.wicketType;
    innings.batters[dismissedId].outBowlerId = (event.wicketType === 'runout') ? null : innings.currentBowlerId;
    innings.batters[dismissedId].outFielder = event.fielderName || null;
    innings.totalWickets += 1;
    innings.fallOfWickets.push({
      wicket: innings.totalWickets,
      runs: innings.totalRuns + runsThisBall,
      over: ballsToOversStr(innings.totalBalls + (legal?1:0)),
      batterId: dismissedId
    });
  }

  innings.totalRuns += runsThisBall;

  const ballRecord = {
    type: event.type, runs: event.runs||0, extraRuns: event.extraRuns||0,
    isLegal: legal, batterId: innings.currentStrikerId, bowlerId: innings.currentBowlerId,
    wicketType: event.wicketType||null, fielderName: event.fielderName||null,
    dismissedBatterId: event.dismissedBatterId || (event.type==='wicket' ? innings.currentStrikerId : null)
  };
  over.balls.push(ballRecord);
  if(legal){
    innings.totalBalls += 1;
    bowler.ballsBowled += 1;
  }

  return ballRecord;
}

function rotateStrike(innings){
  const tmp = innings.currentStrikerId;
  innings.currentStrikerId = innings.currentNonStrikerId;
  innings.currentNonStrikerId = tmp;
}

function maybeRotateForRuns(innings, runs){
  if(runs % 2 === 1) rotateStrike(innings);
}

function isOverComplete(innings){
  const over = innings.overs[innings.overs.length-1];
  return over && legalCount(over.balls) >= 6;
}

/* ---------------- Derived stats ---------------- */

function strikeRate(runs, balls){
  if(balls === 0) return '0.0';
  return ((runs/balls)*100).toFixed(1);
}

function economyRate(runsConceded, ballsBowled){
  if(ballsBowled === 0) return '0.00';
  const overs = ballsBowled/6;
  return (runsConceded/overs).toFixed(2);
}

function bowlerOversStr(ballsBowled){
  return ballsToOversStr(ballsBowled);
}

// Career stats aggregated across all completed (and live) matches for a player
function computeCareerStats(playerId){
  let innings = 0, runs = 0, balls = 0, dismissals = 0, fours = 0, sixes = 0, highScore = 0, fifties=0, hundreds=0;
  let bowlInnings = 0, ballsBowled = 0, runsConceded = 0, wickets = 0, bestBowling = {wkts:0, runs:0};

  Object.values(DB.matches).forEach(m=>{
    m.innings.forEach(inn=>{
      if(inn.batters[playerId]){
        const b = inn.batters[playerId];
        if(b.balls > 0 || b.out){
          innings += 1;
          runs += b.runs;
          balls += b.balls;
          fours += b.fours;
          sixes += b.sixes;
          if(b.out) dismissals += 1;
          if(b.runs > highScore) highScore = b.runs;
          if(b.runs >= 100) hundreds += 1;
          else if(b.runs >= 50) fifties += 1;
        }
      }
      if(inn.bowlers[playerId]){
        const bw = inn.bowlers[playerId];
        if(bw.ballsBowled > 0){
          bowlInnings += 1;
          ballsBowled += bw.ballsBowled;
          runsConceded += bw.runsConceded;
          wickets += bw.wickets;
          if(bw.wickets > bestBowling.wkts || (bw.wickets === bestBowling.wkts && bw.runsConceded < bestBowling.runs)){
            bestBowling = {wkts: bw.wickets, runs: bw.runsConceded};
          }
        }
      }
    });
  });

  const average = dismissals > 0 ? (runs/dismissals) : (runs > 0 ? runs : 0);
  const sr = balls > 0 ? (runs/balls)*100 : 0;
  const bowlAvg = wickets > 0 ? (runsConceded/wickets) : 0;
  const econ = ballsBowled > 0 ? (runsConceded/(ballsBowled/6)) : 0;
  const bowlSR = wickets > 0 ? (ballsBowled/wickets) : 0;

  return {
    innings, runs, balls, dismissals, fours, sixes, highScore, fifties, hundreds,
    average: dismissals > 0 ? average.toFixed(2) : (innings>0 ? runs.toFixed(2) : '-'),
    strikeRate: balls > 0 ? sr.toFixed(1) : '-',
    bowlInnings, ballsBowled, runsConceded, wickets,
    bowlAverage: wickets > 0 ? bowlAvg.toFixed(2) : '-',
    economy: ballsBowled > 0 ? econ.toFixed(2) : '-',
    bowlStrikeRate: wickets > 0 ? bowlSR.toFixed(1) : '-',
    bestBowling: bestBowling.wkts > 0 ? `${bestBowling.wkts}/${bestBowling.runs}` : '-'
  };
}

/* ============================================================
   CLOUD SYNC — live match sharing across devices
   ============================================================
   Uses JSONBin.io so a match scored on one phone can be watched live
   on another. Local app data (players, teams, full match history)
   stays in window.storage/localStorage as before — this module only
   pushes the ONE currently-live match's state to the cloud, and only
   while that match is being shared.

   Each shared match gets:
     - a share code (the JSONBin bin ID itself — see note below for why)
     - a 4-digit scorer PIN (set by the person starting the match)
   Viewers poll the cloud bin every 3 seconds for the latest state.
   ================================================================= */

// JSONBin.io master key — required by JSONBin on every write (POST/PUT).
// This is embedded client-side since there's no backend server to hide it
// behind; worst case someone could create/overwrite bins under this
// account, which is an acceptable tradeoff for a club scoring app with
// no sensitive data. Reads of public bins don't require this key.
const JSONBIN_MASTER_KEY = '$2a$10$fnvRyLn5fIcavIE8GMEDGOBfr2s2ca3Okht9NZUqMA7lEkaTEfhUu';

/* ---------------- Share codes ----------------
   IMPORTANT DESIGN NOTE: an earlier version of this module tried to use a
   separate "directory" bin to map short share codes -> JSONBin bin IDs.
   That approach is fundamentally broken across devices: each device would
   lazily create its OWN directory bin on first use, so a code registered
   from phone A would be invisible to phone B's lookup (different directory
   bin entirely). There is no reliable way to bootstrap one shared directory
   bin without a server, and this sandbox has no network access to create
   one ahead of time and hardcode its ID.

   The fix: don't use a directory at all. The share code shown to the
   scorer IS the JSONBin bin ID itself (just uppercased for easy reading).
   Any device can go straight from "share code" to "fetch this bin" with
   zero lookup step, so there's nothing to bootstrap and nothing that can
   go out of sync between devices. The tradeoff is the code is a bit longer
   than a typical 6-character code (JSONBin IDs are 24 hex characters), but
   it can be copy-pasted rather than typed, which is what most people will
   do anyway when sharing a code with someone. */

function generateScorerPin(){
  return String(Math.floor(1000 + Math.random()*9000));
}

function formatBinIdAsCode(binId){
  return binId.toUpperCase();
}
function parseCodeToBinId(code){
  return code.trim().toLowerCase().replace(/\s+/g,'');
}

// Creates a new public bin holding this match's shareable state.
// Returns {binId} on success, null on failure (and toasts the reason).
async function cloudCreateBin(payload){
  try{
    const res = await fetch('https://api.jsonbin.io/v3/b', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Master-Key': JSONBIN_MASTER_KEY,
        'X-Bin-Private': 'false', // publicly readable so viewers don't need a key to GET
        'X-Bin-Name': 'crease-' + (payload.shareCode || uid('bin'))
      },
      body: JSON.stringify(payload)
    });
    if(!res.ok){
      const errText = await res.text().catch(()=> '');
      console.error('cloudCreateBin failed', res.status, errText);
      showToast(`Cloud error (${res.status}) — couldn't start sharing`);
      return null;
    }
    const data = await res.json();
    return { binId: data.metadata.id };
  }catch(e){
    console.error('cloudCreateBin network error', e);
    showToast('No internet connection — could not start sharing');
    return null;
  }
}

async function cloudUpdateBin(binId, payload){
  try{
    const res = await fetch(`https://api.jsonbin.io/v3/b/${binId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Master-Key': JSONBIN_MASTER_KEY,
        'X-Bin-Private': 'false'
      },
      body: JSON.stringify(payload)
    });
    if(!res.ok){
      const errText = await res.text().catch(()=> '');
      console.error('cloudUpdateBin failed', res.status, errText);
      return false;
    }
    return true;
  }catch(e){
    console.error('cloudUpdateBin network error', e);
    return false;
  }
}

async function cloudFetchBin(binId){
  try{
    const res = await fetch(`https://api.jsonbin.io/v3/b/${binId}/latest`, {
      method: 'GET',
      headers: {
        'X-Master-Key': JSONBIN_MASTER_KEY,
        'X-Bin-Meta': 'false'
      }
    });
    if(!res.ok){
      const errText = await res.text().catch(()=> '');
      console.error('cloudFetchBin failed', res.status, errText);
      return null;
    }
    const data = await res.json();
    return data; // the record itself, since X-Bin-Meta:false strips the wrapper
  }catch(e){
    console.error('cloudFetchBin network error', e);
    return null;
  }
}

/* ---------------- Match sharing lifecycle ---------------- */

// Local record of "this device is the scorer for this shared match"
// matchId -> {shareCode, scorerPin, binId}
const SHARED_MATCHES = {};

function buildSharePayload(match){
  // Send a trimmed, viewer-relevant snapshot rather than the whole match
  // object with every historical ball, to keep payload size reasonable.
  return {
    shareCode: SHARED_MATCHES[match.id]?.shareCode,
    matchId: match.id,
    teamAName: DB.teams[match.teamA]?.name || 'Team A',
    teamBName: DB.teams[match.teamB]?.name || 'Team B',
    format: match.format,
    oversLimit: match.oversLimit,
    venue: match.venue,
    status: match.status,
    match: match, // full match object so viewers get the same scorecard rendering
    playersUsed: collectPlayersForMatch(match),
    updatedAt: Date.now()
  };
}

function collectPlayersForMatch(match){
  // Viewers don't have the scorer's local player/team DB, so we ship
  // just the player records actually referenced in this match.
  const ids = new Set();
  match.innings.forEach(inn=>{
    Object.keys(inn.batters).forEach(id=>ids.add(id));
    Object.keys(inn.bowlers).forEach(id=>ids.add(id));
  });
  const out = {};
  ids.forEach(id=>{ if(DB.players[id]) out[id] = DB.players[id]; });
  return out;
}

async function startSharingMatch(match){
  const scorerPin = generateScorerPin();
  // shareCode is filled in once we know the real bin ID JSONBin assigns —
  // can't know it before creation, so the payload's shareCode field gets
  // patched in via a follow-up update once the bin exists.
  SHARED_MATCHES[match.id] = {shareCode: null, scorerPin, binId: null};

  const payload = buildSharePayload(match);
  const created = await cloudCreateBin(payload);
  if(!created){
    delete SHARED_MATCHES[match.id];
    return null;
  }
  const shareCode = formatBinIdAsCode(created.binId);
  SHARED_MATCHES[match.id].binId = created.binId;
  SHARED_MATCHES[match.id].shareCode = shareCode;

  // Patch the bin with its own resolved share code so the payload is
  // self-describing (useful for debugging, not required for lookup since
  // the code already IS the bin id).
  await cloudUpdateBin(created.binId, { ...payload, shareCode });

  return {shareCode, scorerPin};
}

async function pushMatchUpdate(match){
  const shareInfo = SHARED_MATCHES[match.id];
  if(!shareInfo || !shareInfo.binId) return; // not being shared, nothing to do
  const payload = buildSharePayload(match);
  await cloudUpdateBin(shareInfo.binId, payload);
}

function isMatchShared(matchId){
  return !!(SHARED_MATCHES[matchId] && SHARED_MATCHES[matchId].binId);
}

function getShareInfo(matchId){
  return SHARED_MATCHES[matchId] || null;
}

/* ---------------- Viewer mode ---------------- */

let VIEWER_POLL_INTERVAL = null;
let VIEWER_CURRENT_BIN_ID = null;

async function openViewerByCode(shareCode){
  const binId = parseCodeToBinId(shareCode);
  if(!binId || binId.length < 20){
    showToast('Enter the full share code from the scorer');
    return false;
  }
  const data = await cloudFetchBin(binId);
  if(!data){
    showToast('No live match found with that code');
    return false;
  }
  VIEWER_CURRENT_BIN_ID = binId;
  renderViewerScreen(data);
  startViewerPolling(binId);
  return true;
}

function startViewerPolling(binId){
  stopViewerPolling();
  VIEWER_POLL_INTERVAL = setInterval(async ()=>{
    const data = await cloudFetchBin(binId);
    if(data) renderViewerScreen(data);
  }, 3000);
}

function stopViewerPolling(){
  if(VIEWER_POLL_INTERVAL){
    clearInterval(VIEWER_POLL_INTERVAL);
    VIEWER_POLL_INTERVAL = null;
  }
}

/* ---------------- Viewer rendering ----------------
   The viewer's local DB.players almost certainly doesn't contain the
   scorer's players, so all name lookups here use the bundled
   `playersUsed` map shipped inside the cloud payload, not DB.players. */

function vPlayerName(payload, id){
  return (payload.playersUsed && payload.playersUsed[id]) ? payload.playersUsed[id].name : '?';
}

document.getElementById('btn-watch-live-entry').addEventListener('click', ()=>{
  document.getElementById('watch-code-input').value = '';
  showScreen('screen-watch-entry');
});

document.getElementById('btn-watch-go').addEventListener('click', async ()=>{
  const btn = document.getElementById('btn-watch-go');
  const code = document.getElementById('watch-code-input').value;
  btn.textContent = 'Looking...';
  btn.disabled = true;
  const ok = await openViewerByCode(code);
  btn.textContent = 'Watch match';
  btn.disabled = false;
  if(ok) showScreen('screen-viewer');
});

document.getElementById('watch-code-input').addEventListener('input', (e)=>{
  e.target.value = e.target.value.toUpperCase();
});

document.getElementById('btn-leave-viewer').addEventListener('click', ()=>{
  stopViewerPolling();
  VIEWER_CURRENT_BIN_ID = null;
  renderHome();
  showScreen('screen-home');
});

function renderViewerScreen(payload){
  const match = payload.match;
  if(!match){
    document.getElementById('viewer-content').innerHTML = `<div class="empty-state"><p>Match data unavailable.</p></div>`;
    return;
  }

  if(match.status === 'completed'){
    renderViewerCompletedScorecard(payload);
    return;
  }

  const inn = match.innings[match.innings.length-1];
  const overs = match.oversLimit ? `${ballsToOversStr(inn.totalBalls)} / ${match.oversLimit}` : ballsToOversStr(inn.totalBalls) + ' ov';
  const runRate = inn.totalBalls > 0 ? ((inn.totalRuns/inn.totalBalls)*6).toFixed(2) : '0.00';

  let targetHtml = '';
  if(inn.target){
    const needed = inn.target - inn.totalRuns;
    const ballsLeft = match.oversLimit ? (match.oversLimit*6 - inn.totalBalls) : null;
    targetHtml = `<div class="target-note">Need ${Math.max(needed,0)} more${ballsLeft!==null ? ` from ${ballsLeft} balls` : ''} to win</div>`;
  }

  const battingTeamName = (inn.battingTeam === match.teamA) ? payload.teamAName : payload.teamBName;
  const bowlingTeamName = (inn.battingTeam === match.teamA) ? payload.teamBName : payload.teamAName;

  let liveBattersHtml = '';
  if(inn.currentStrikerId && inn.currentNonStrikerId){
    const sB = inn.batters[inn.currentStrikerId] || {runs:0,balls:0};
    const nB = inn.batters[inn.currentNonStrikerId] || {runs:0,balls:0};
    liveBattersHtml = `
      <div class="partnership-row">
        <div class="batter">
          <div class="name"><span class="strike-dot"></span>${vPlayerName(payload, inn.currentStrikerId)}</div>
          <div class="figs">${sB.runs} (${sB.balls}) &middot; SR ${strikeRate(sB.runs, sB.balls)}</div>
        </div>
        <div class="batter" style="text-align:right;">
          <div class="name">${vPlayerName(payload, inn.currentNonStrikerId)}</div>
          <div class="figs">${nB.runs} (${nB.balls}) &middot; SR ${strikeRate(nB.runs, nB.balls)}</div>
        </div>
      </div>
    `;
  }

  let bowlerHtml = '';
  if(inn.currentBowlerId){
    const bw = inn.bowlers[inn.currentBowlerId] || {ballsBowled:0, runsConceded:0, wickets:0};
    bowlerHtml = `
      <div class="bowler-row">
        <div><div class="name">${vPlayerName(payload, inn.currentBowlerId)}</div></div>
        <div class="figs">${bowlerOversStr(bw.ballsBowled)}-${bw.runsConceded}-${bw.wickets}</div>
      </div>
    `;
  }

  const thisOverBalls = inn.overs.length ? inn.overs[inn.overs.length-1].balls : [];
  const overDotsHtml = thisOverBalls.map(b=>ballDotHtml(b)).join('') +
    Array.from({length: Math.max(0,6-legalCount(thisOverBalls))}).map(()=>`<div class="ball-dot">&middot;</div>`).join('');

  const lastUpdatedSecs = Math.max(0, Math.round((Date.now() - payload.updatedAt)/1000));

  document.getElementById('viewer-content').innerHTML = `
    <div class="scoreboard">
      <div class="innings-label">Innings ${match.innings.length} &middot; ${bowlingTeamName} bowling</div>
      <div class="team-name">${battingTeamName}</div>
      <div class="score-main">
        <span class="runs">${inn.totalRuns}</span><span class="wkts">/${inn.totalWickets}</span>
        <span class="overs">${overs}</span>
      </div>
      <div class="rr-row"><span>RR ${runRate}</span></div>
      ${targetHtml}
    </div>
    ${liveBattersHtml}
    ${bowlerHtml}
    <div class="over-tracker">
      <div class="label-row"><span class="section-label" style="margin:0;">This over</span><span class="ov-num">Over ${inn.overs.length}</span></div>
      <div class="ball-dots">${overDotsHtml}</div>
    </div>
    <div class="divider"></div>
    <div class="section-label">Commentary</div>
    <div class="commentary-log">${renderViewerCommentary(payload, inn)}</div>
    <div style="text-align:center; font-size:11px; color:var(--ink-soft); margin-top:14px; font-family:'JetBrains Mono',monospace;">Updated ${lastUpdatedSecs}s ago &middot; refreshes every 3s</div>
  `;
}

function renderViewerCommentary(payload, inn){
  const lines = [];
  inn.overs.forEach((over, oi)=>{
    over.balls.forEach((b, bi)=>{
      const bowlerName = vPlayerName(payload, over.bowlerId);
      const batterName = vPlayerName(payload, b.batterId);
      let txt = `${oi+1}.${bi+1} ${bowlerName} to ${batterName}: `;
      if(b.type === 'wicket') txt += `OUT (${b.wicketType || 'wicket'})`;
      else if(b.type === 'wide') txt += `wide, ${b.extraRuns} run${b.extraRuns>1?'s':''}`;
      else if(b.type === 'noball') txt += `no ball${b.runs>0?', '+b.runs+' run'+(b.runs>1?'s':''):''}`;
      else if(b.type === 'bye') txt += `${b.extraRuns} bye${b.extraRuns>1?'s':''}`;
      else if(b.type === 'legbye') txt += `${b.extraRuns} leg bye${b.extraRuns>1?'s':''}`;
      else txt += `${b.runs} run${b.runs===1?'':'s'}`;
      lines.push(txt);
    });
  });
  if(lines.length === 0) return '<div class="log-line">No balls bowled yet</div>';
  return lines.reverse().slice(0,30).map(l=>`<div class="log-line">${l}</div>`).join('');
}

function renderViewerCompletedScorecard(payload){
  const match = payload.match;
  let resultHtml = '';
  if(match.innings.length >= 2){
    const inn1 = match.innings[0], inn2 = match.innings[1];
    const team1Name = (inn1.battingTeam === match.teamA) ? payload.teamAName : payload.teamBName;
    const team2Name = (inn2.battingTeam === match.teamA) ? payload.teamAName : payload.teamBName;
    if(inn2.target && inn2.totalRuns >= inn2.target){
      const wktsLeft = Object.keys(inn2.batters).length > 0 ? Math.max(0, (new Set(Object.keys(inn2.batters)).size) - 1 - inn2.totalWickets) : 0;
      resultHtml = `<div class="card-flat" style="text-align:center; font-weight:600; font-family:'Fraunces',serif; font-size:16px;">${team2Name} won</div>`;
    } else if(inn2.totalRuns < inn1.totalRuns){
      const margin = inn1.totalRuns - inn2.totalRuns;
      resultHtml = `<div class="card-flat" style="text-align:center; font-weight:600; font-family:'Fraunces',serif; font-size:16px;">${team1Name} won by ${margin} run${margin===1?'':'s'}</div>`;
    } else if(inn2.totalRuns === inn1.totalRuns){
      resultHtml = `<div class="card-flat" style="text-align:center; font-weight:600; font-family:'Fraunces',serif; font-size:16px;">Match tied</div>`;
    }
  }

  const inningsHtml = match.innings.map((inn, idx)=>{
    const teamName = (inn.battingTeam === match.teamA) ? payload.teamAName : payload.teamBName;
    return `
      <div class="section-label">Innings ${idx+1} &mdash; ${teamName}</div>
      <div class="card" style="padding:0; overflow:hidden; margin-bottom:18px;">
        <div class="table-wrap">
        <table class="stats-table">
          <thead><tr><th>Batter</th><th>R</th><th>B</th><th>4s</th><th>6s</th><th>SR</th></tr></thead>
          <tbody>
          ${inn.battingOrder.map(pid=>{
            const b = inn.batters[pid];
            return `<tr><td class="name-cell">${vPlayerName(payload,pid)}</td><td>${b.runs}</td><td>${b.balls}</td><td>${b.fours}</td><td>${b.sixes}</td><td>${strikeRate(b.runs,b.balls)}</td></tr>`;
          }).join('')}
          </tbody>
        </table>
        </div>
        <div style="padding:10px 12px; font-weight:700; font-family:'Fraunces',serif; border-top:1px solid var(--paper-dim); display:flex; justify-content:space-between;">
          <span>Total</span><span>${inn.totalRuns}/${inn.totalWickets} (${ballsToOversStr(inn.totalBalls)} ov)</span>
        </div>
      </div>
    `;
  }).join('');

  document.getElementById('viewer-content').innerHTML = `
    <div class="card-flat" style="margin-bottom:14px;">
      <div class="teams" style="font-size:18px;">${payload.teamAName} vs ${payload.teamBName}</div>
      <div class="sub">${match.venue || 'Club match'} &middot; Match completed</div>
    </div>
    ${resultHtml}
    <div style="height:6px;"></div>
    ${inningsHtml}
  `;
}

/* ============================================================
   UI — Navigation, rendering, and event wiring
   ============================================================ */

function showScreen(id){
  document.querySelectorAll('.screen').forEach(s=>s.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  document.getElementById('app').scrollTop = 0;
}

function openModal(html){
  document.getElementById('modal-sheet').innerHTML = '<div class="modal-handle"></div>' + html;
  document.getElementById('modal-overlay').classList.add('active');
}
function closeModal(){
  document.getElementById('modal-overlay').classList.remove('active');
}

document.getElementById('modal-overlay').addEventListener('click', (e)=>{
  if(e.target.id === 'modal-overlay') closeModal();
});

document.body.addEventListener('click', (e)=>{
  const back = e.target.closest('[data-back]');
  if(back){
    const target = back.getAttribute('data-back');
    if(target === 'home') renderHome();
    showScreen('screen-' + target);
  }
});

/* ---------------- HOME ---------------- */

function renderHome(){
  renderMatchesList();
  renderPlayersList();
  renderTeamsList();
  renderTournamentsList();
}

function matchScoreSummaryLine(match){
  return match.innings.map(inn=>{
    const team = DB.teams[inn.battingTeam];
    const overs = match.format === 'limited' ? `(${ballsToOversStr(inn.totalBalls)})` : `(${ballsToOversStr(inn.totalBalls)} ov)`;
    return `${team ? team.name : '?'} ${inn.totalRuns}/${inn.totalWickets} ${overs}`;
  }).join('  &bull;  ');
}

function renderMatchesList(){
  const list = document.getElementById('matches-list');
  const matches = Object.values(DB.matches).sort((a,b)=>b.createdAt-a.createdAt);
  if(matches.length === 0){
    list.innerHTML = `<div class="empty-state">
      <div class="icon">&#127951;</div>
      <p class="empty-title">No matches yet</p>
      <p>Start a new match to begin scoring ball by ball.</p>
    </div>`;
    return;
  }
  list.innerHTML = matches.map(m=>{
    const teamA = DB.teams[m.teamA], teamB = DB.teams[m.teamB];
    const statusPill = m.status === 'live' ? '<span class="status-pill status-live">Live</span>' : '<span class="status-pill status-done">Completed</span>';
    return `<div class="match-item" data-match="${m.id}">
      <div class="meta-row">
        <span class="sub">${m.venue || 'Club match'} &middot; ${m.format === 'limited' ? m.oversLimit+' overs' : 'Multi-day'}</span>
        ${statusPill}
      </div>
      <div class="teams">${teamA?.name || '?'} vs ${teamB?.name || '?'}</div>
      <div class="score-line">${matchScoreSummaryLine(m)}</div>
    </div>`;
  }).join('');

  list.querySelectorAll('[data-match]').forEach(el=>{
    el.addEventListener('click', ()=>{
      const match = getMatch(el.getAttribute('data-match'));
      openMatch(match);
    });
  });
}

function renderPlayersList(){
  const list = document.getElementById('players-list');
  const players = Object.values(DB.players).sort((a,b)=>a.name.localeCompare(b.name));
  if(players.length === 0){
    list.innerHTML = `<div class="empty-state"><div class="icon">&#128100;</div><p class="empty-title">No players yet</p><p>Add players to start building rosters.</p></div>`;
    return;
  }
  list.innerHTML = players.map(p=>{
    const team = DB.teams[p.teamId];
    const cs = computeCareerStats(p.id);
    return `<div class="match-item" data-player="${p.id}">
      <div class="teams" style="font-size:16px;">${p.name}</div>
      <div class="sub">${team ? team.name : 'No team'}</div>
      <div class="score-line">Runs ${cs.runs} &middot; Avg ${cs.average} &middot; Wkts ${cs.wickets}</div>
    </div>`;
  }).join('');
  list.querySelectorAll('[data-player]').forEach(el=>{
    el.addEventListener('click', ()=> openPlayerProfile(el.getAttribute('data-player')));
  });
}

function renderTeamsList(){
  const list = document.getElementById('teams-list');
  const teams = Object.values(DB.teams).sort((a,b)=>a.name.localeCompare(b.name));
  if(teams.length === 0){
    list.innerHTML = `<div class="empty-state"><div class="icon">&#127944;</div><p class="empty-title">No teams yet</p><p>Add a team before creating a match.</p></div>`;
    return;
  }
  list.innerHTML = teams.map(t=>{
    const roster = teamPlayers(t.id);
    return `<div class="card" data-team="${t.id}" style="cursor:pointer;">
      <div class="teams" style="font-size:16px; margin-bottom:6px;">${t.name}</div>
      <div class="sub">${roster.length} player${roster.length===1?'':'s'} &middot; tap to view roster</div>
    </div>`;
  }).join('');
  list.querySelectorAll('[data-team]').forEach(el=>{
    el.addEventListener('click', ()=> openTeamRosterModal(el.getAttribute('data-team')));
  });
}

function openTeamRosterModal(teamId){
  const team = DB.teams[teamId];
  const roster = teamPlayers(teamId).sort((a,b)=>a.name.localeCompare(b.name));
  openModal(`
    <h2>${team.name}</h2>
    <div class="player-pick-list">
      ${roster.length ? roster.map(p=>`<div class="player-pick-item" data-rosterplayer="${p.id}">${p.name}</div>`).join('') : '<p style="color:var(--ink-soft); font-size:14px;">No players on this team yet.</p>'}
    </div>
  `);
  document.querySelectorAll('[data-rosterplayer]').forEach(el=>{
    el.addEventListener('click', ()=>{
      closeModal();
      openPlayerProfile(el.getAttribute('data-rosterplayer'));
    });
  });
}

/* ---------------- Add player / team modals ---------------- */

document.getElementById('btn-add-player').addEventListener('click', ()=>{
  const teamOptions = Object.values(DB.teams).map(t=>`<option value="${t.id}">${t.name}</option>`).join('');
  openModal(`
    <h2>Add player</h2>
    <div class="field"><label>Name</label><input type="text" id="np-name" placeholder="Player name"></div>
    <div class="field"><label>Team</label><select id="np-team">${teamOptions || '<option value="">No teams yet</option>'}</select></div>
    <button class="btn btn-leather" id="np-save">Save player</button>
  `);
  document.getElementById('np-save').addEventListener('click', async ()=>{
    const name = document.getElementById('np-name').value.trim();
    const teamId = document.getElementById('np-team').value;
    if(!name){ showToast('Enter a player name'); return; }
    const id = uid('pl');
    DB.players[id] = {id, name, teamId: teamId || null};
    await saveAll();
    closeModal();
    renderPlayersList();
    showToast('Player added');
  });
});

document.getElementById('btn-add-team').addEventListener('click', ()=>{
  openModal(`
    <h2>Add team</h2>
    <div class="field"><label>Team name</label><input type="text" id="nt-name" placeholder="e.g. Riverside CC"></div>
    <button class="btn btn-leather" id="nt-save">Save team</button>
  `);
  document.getElementById('nt-save').addEventListener('click', async ()=>{
    const name = document.getElementById('nt-name').value.trim();
    if(!name){ showToast('Enter a team name'); return; }
    const id = uid('team');
    DB.teams[id] = {id, name};
    await saveAll();
    closeModal();
    renderTeamsList();
    showToast('Team added');
  });
});

/* ---------------- Home tabs ---------------- */

document.querySelectorAll('[data-hometab]').forEach(tab=>{
  tab.addEventListener('click', ()=>{
    document.querySelectorAll('[data-hometab]').forEach(t=>t.classList.remove('active'));
    tab.classList.add('active');
    const which = tab.getAttribute('data-hometab');
    document.getElementById('hometab-matches').style.display = which === 'matches' ? '' : 'none';
    document.getElementById('hometab-players').style.display = which === 'players' ? '' : 'none';
    document.getElementById('hometab-teams').style.display = which === 'teams' ? '' : 'none';
    document.getElementById('hometab-tournaments').style.display = which === 'tournaments' ? '' : 'none';
    if(which === 'tournaments') renderTournamentsList();
  });
});

/* ---------------- NEW MATCH SETUP ---------------- */

document.getElementById('btn-new-match').addEventListener('click', ()=>{
  if(Object.keys(DB.teams).length < 2){
    showToast('Add at least 2 teams first');
    return;
  }
  PENDING_TOURNAMENT_CONTEXT = null; // plain standalone match, no tournament linkage
  populateSetupScreen();
  showScreen('screen-setup');
});

function populateSetupScreen(){
  const teams = Object.values(DB.teams);
  const opts = teams.map(t=>`<option value="${t.id}">${t.name}</option>`).join('');
  const teamASelect = document.getElementById('setup-teamA');
  const teamBSelect = document.getElementById('setup-teamB');
  teamASelect.innerHTML = opts;
  teamBSelect.innerHTML = opts;
  if(teams.length > 1) teamBSelect.value = teams[1].id;

  const ctx = PENDING_TOURNAMENT_CONTEXT;
  const lockingTeams = !!(ctx && ctx.lockTeamA && ctx.lockTeamB);
  teamASelect.disabled = lockingTeams;
  teamBSelect.disabled = lockingTeams;
  if(lockingTeams){
    teamASelect.value = ctx.lockTeamA;
    teamBSelect.value = ctx.lockTeamB;
  }
  refreshTossOptions();
}

function refreshTossOptions(){
  const a = document.getElementById('setup-teamA').value;
  const b = document.getElementById('setup-teamB').value;
  const teamA = DB.teams[a], teamB = DB.teams[b];
  document.getElementById('setup-toss-team').innerHTML =
    `<option value="${a}">${teamA?.name||'Team A'}</option><option value="${b}">${teamB?.name||'Team B'}</option>`;
}
document.getElementById('setup-teamA').addEventListener('change', refreshTossOptions);
document.getElementById('setup-teamB').addEventListener('change', refreshTossOptions);

document.getElementById('setup-format').addEventListener('change', (e)=>{
  document.getElementById('overs-field').style.display = e.target.value === 'limited' ? '' : 'none';
});

document.getElementById('btn-start-match').addEventListener('click', async ()=>{
  const teamA = document.getElementById('setup-teamA').value;
  const teamB = document.getElementById('setup-teamB').value;
  if(teamA === teamB){ showToast('Pick two different teams'); return; }
  if(teamPlayers(teamA).length < 2 || teamPlayers(teamB).length < 2){
    showToast('Each team needs at least 2 players');
    return;
  }
  const ctx = PENDING_TOURNAMENT_CONTEXT;
  const opts = {
    format: document.getElementById('setup-format').value,
    overs: document.getElementById('setup-overs').value,
    teamA, teamB,
    venue: document.getElementById('setup-venue').value.trim(),
    tossTeam: document.getElementById('setup-toss-team').value,
    tossChoice: document.getElementById('setup-toss-choice').value,
    tournamentId: ctx ? ctx.tournamentId : null,
    groupId: ctx ? ctx.groupId : null,
    knockoutRoundId: ctx ? ctx.knockoutRoundId : null
  };
  const match = createMatch(opts);
  if(ctx && ctx.knockoutRoundId){
    const tournament = DB.tournaments[ctx.tournamentId];
    const round = tournament.knockoutRounds.find(r=>r.id === ctx.knockoutRoundId);
    if(round) round.matchId = match.id;
  }
  PENDING_TOURNAMENT_CONTEXT = null;
  await saveAll();
  CURRENT_MATCH_ID = match.id;
  CURRENT_INNINGS_IDX = 0;
  showLineupScreen(match);
});

/* ---------------- LINEUP (openers + first bowler) ---------------- */

function openMatch(match){
  CURRENT_MATCH_ID = match.id;
  CURRENT_INNINGS_IDX = match.innings.length - 1;
  const inn = getCurrentInnings(match);
  if(match.status === 'completed'){
    renderSummaryScreen(match);
    showScreen('screen-summary');
    return;
  }
  if(!inn.currentStrikerId || !inn.currentNonStrikerId || !inn.currentBowlerId){
    showLineupScreen(match);
    return;
  }
  renderLiveScreen(match);
  showScreen('screen-live');
}

function showLineupScreen(match){
  const inn = getCurrentInnings(match);
  const battingPlayers = teamPlayers(inn.battingTeam);
  const bowlingPlayers = teamPlayers(inn.bowlingTeam);
  const battingTeamName = DB.teams[inn.battingTeam].name;
  const bowlingTeamName = DB.teams[inn.bowlingTeam].name;

  document.getElementById('lineup-title').textContent = `Innings ${CURRENT_INNINGS_IDX+1} lineup`;

  const battingOpts = battingPlayers.map(p=>`<option value="${p.id}">${p.name}</option>`).join('');
  const bowlingOpts = bowlingPlayers.map(p=>`<option value="${p.id}">${p.name}</option>`).join('');

  document.getElementById('lineup-content').innerHTML = `
    <div class="card-flat" style="margin-bottom:16px;">
      <div class="section-label" style="margin-bottom:4px;">Batting first</div>
      <div style="font-family:'Fraunces',serif; font-size:18px; font-weight:600;">${battingTeamName}</div>
    </div>
    <div class="field">
      <label>On strike</label>
      <select id="lineup-striker">${battingOpts}</select>
    </div>
    <div class="field">
      <label>Non-striker</label>
      <select id="lineup-nonstriker">${battingOpts}</select>
    </div>
    <div class="field">
      <label>Opening bowler (${bowlingTeamName})</label>
      <select id="lineup-bowler">${bowlingOpts}</select>
    </div>
    <button class="btn btn-leather" id="btn-confirm-lineup" style="margin-top:8px;">Begin innings</button>
  `;

  showScreen('screen-lineup');

  document.getElementById('btn-confirm-lineup').onclick = async ()=>{
    const striker = document.getElementById('lineup-striker').value;
    const nonStriker = document.getElementById('lineup-nonstriker').value;
    const bowler = document.getElementById('lineup-bowler').value;
    if(striker === nonStriker){ showToast('Striker and non-striker must differ'); return; }
    inn.currentStrikerId = striker;
    inn.currentNonStrikerId = nonStriker;
    inn.currentBowlerId = bowler;
    ensureBatterRecord(inn, striker);
    ensureBatterRecord(inn, nonStriker);
    ensureBowlerRecord(inn, bowler);
    await saveAll();
    renderLiveScreen(match);
    showScreen('screen-live');
  };
}

/* ---------------- LIVE SCORING SCREEN ---------------- */

function renderLiveScreen(match){
  const inn = getCurrentInnings(match);
  const battingTeam = DB.teams[inn.battingTeam];
  const bowlingTeam = DB.teams[inn.bowlingTeam];
  document.getElementById('live-title').textContent = `${battingTeam.name} batting`;

  const overs = match.oversLimit ? `${ballsToOversStr(inn.totalBalls)} / ${match.oversLimit}` : ballsToOversStr(inn.totalBalls) + ' ov';
  const runRate = inn.totalBalls > 0 ? ((inn.totalRuns/inn.totalBalls)*6).toFixed(2) : '0.00';

  let targetHtml = '';
  if(inn.target){
    const needed = inn.target - inn.totalRuns;
    const ballsLeft = match.oversLimit ? (match.oversLimit*6 - inn.totalBalls) : null;
    targetHtml = `<div class="target-note">Need ${Math.max(needed,0)} more${ballsLeft!==null ? ` from ${ballsLeft} balls` : ''} to win</div>`;
  }

  const striker = DB.players[inn.currentStrikerId];
  const nonStriker = DB.players[inn.currentNonStrikerId];
  const bowler = DB.players[inn.currentBowlerId];
  const sB = inn.batters[striker.id], nB = inn.batters[nonStriker.id];
  const bw = inn.bowlers[bowler.id];

  const thisOver = currentOverBalls(inn);
  const overDotsHtml = thisOver.map(b=>ballDotHtml(b)).join('') +
    Array.from({length: Math.max(0,6-legalCount(thisOver))}).map(()=>`<div class="ball-dot">&middot;</div>`).join('');

  const shareInfo = getShareInfo(match.id);
  const shareBadgeHtml = shareInfo
    ? `<div style="margin-top:10px; font-family:'JetBrains Mono',monospace; font-size:12px; color:var(--brass-light); display:flex; align-items:center; gap:6px;"><span style="width:6px;height:6px;border-radius:50%;background:var(--brass-light);display:inline-block;"></span>Sharing live &middot; code ${shareInfo.shareCode}</div>`
    : '';

  document.getElementById('live-content').innerHTML = `
    <div class="scoreboard">
      <div class="innings-label">Innings ${CURRENT_INNINGS_IDX+1} &middot; ${bowlingTeam.name} bowling</div>
      <div class="team-name">${battingTeam.name}</div>
      <div class="score-main">
        <span class="runs">${inn.totalRuns}</span><span class="wkts">/${inn.totalWickets}</span>
        <span class="overs">${overs}</span>
      </div>
      <div class="rr-row"><span>RR ${runRate}</span></div>
      ${targetHtml}
      ${shareBadgeHtml}
    </div>

    <div class="partnership-row">
      <div class="batter">
        <div class="name"><span class="strike-dot"></span>${striker.name}</div>
        <div class="figs">${sB.runs} (${sB.balls}) &middot; SR ${strikeRate(sB.runs, sB.balls)}</div>
      </div>
      <div class="batter" style="text-align:right;">
        <div class="name">${nonStriker.name}</div>
        <div class="figs">${nB.runs} (${nB.balls}) &middot; SR ${strikeRate(nB.runs, nB.balls)}</div>
      </div>
    </div>

    <div class="bowler-row">
      <div>
        <div class="name">${bowler.name}</div>
      </div>
      <div class="figs">${bowlerOversStr(bw.ballsBowled)}-${bw.runsConceded}-${bw.wickets}</div>
    </div>

    <div class="over-tracker">
      <div class="label-row"><span class="section-label" style="margin:0;">This over</span><span class="ov-num">Over ${inn.overs.length}</span></div>
      <div class="ball-dots">${overDotsHtml}</div>
    </div>

    <div class="scoring-pad">
      <div class="section-label">Runs off the bat</div>
      <div class="pad-grid">
        <button class="pad-btn" data-run="0">0</button>
        <button class="pad-btn" data-run="1">1</button>
        <button class="pad-btn" data-run="2">2</button>
        <button class="pad-btn" data-run="3">3</button>
        <button class="pad-btn boundary4" data-run="4">4</button>
        <button class="pad-btn" data-run="5">5</button>
        <button class="pad-btn boundary6" data-run="6">6</button>
        <button class="pad-btn" id="btn-more-runs">7+</button>
      </div>
      <div class="section-label">Extras</div>
      <div class="pad-row2">
        <button class="pad-btn-extra" data-extra="wide">Wide</button>
        <button class="pad-btn-extra" data-extra="noball">No ball</button>
        <button class="pad-btn-extra" data-extra="bye">Bye</button>
      </div>
      <div class="pad-row2" style="margin-top:9px;">
        <button class="pad-btn-extra" data-extra="legbye">Leg bye</button>
        <button class="pad-btn-extra" id="btn-swap-strike">Swap strike</button>
        <button class="pad-btn-extra" id="btn-change-bowler">Change bowler</button>
      </div>
      <button class="pad-btn-wicket" id="btn-wicket">Wicket</button>
      <div class="undo-row"><button class="undo-btn" id="btn-undo">&#8634; Undo last ball</button></div>
    </div>

    <div class="divider"></div>
    <div class="section-label">Commentary</div>
    <div class="commentary-log" id="commentary-log">${renderCommentary(inn)}</div>
  `;

  wireLivePadEvents(match, inn);
}

function ballDotHtml(b){
  if(b.type === 'wicket') return `<div class="ball-dot filled wicket">W</div>`;
  if(b.type === 'wide') return `<div class="ball-dot filled extra">wd${b.extraRuns>1?'+'+(b.extraRuns-1):''}</div>`;
  if(b.type === 'noball') return `<div class="ball-dot filled extra">nb${b.runs>0?'+'+b.runs:''}</div>`;
  if(b.type === 'bye') return `<div class="ball-dot filled extra">b${b.extraRuns}</div>`;
  if(b.type === 'legbye') return `<div class="ball-dot filled extra">lb${b.extraRuns}</div>`;
  return `<div class="ball-dot filled runs-${b.runs}">${b.runs}</div>`;
}

function renderCommentary(inn){
  const lines = [];
  inn.overs.forEach((over, oi)=>{
    over.balls.forEach((b, bi)=>{
      const bowler = DB.players[over.bowlerId];
      const batter = DB.players[b.batterId];
      let txt = `${oi+1}.${bi+1} ${bowler?.name||'?'} to ${batter?.name||'?'}: `;
      if(b.type === 'wicket') txt += `OUT (${b.wicketType || 'wicket'})`;
      else if(b.type === 'wide') txt += `wide, ${b.extraRuns} run${b.extraRuns>1?'s':''}`;
      else if(b.type === 'noball') txt += `no ball${b.runs>0?', '+b.runs+' run'+(b.runs>1?'s':''):''}`;
      else if(b.type === 'bye') txt += `${b.extraRuns} bye${b.extraRuns>1?'s':''}`;
      else if(b.type === 'legbye') txt += `${b.extraRuns} leg bye${b.extraRuns>1?'s':''}`;
      else txt += `${b.runs} run${b.runs===1?'':'s'}`;
      lines.push(txt);
    });
  });
  if(lines.length === 0) return '<div class="log-line">No balls bowled yet</div>';
  return lines.reverse().slice(0,30).map(l=>`<div class="log-line">${l}</div>`).join('');
}

function wireLivePadEvents(match, inn){
  document.querySelectorAll('[data-run]').forEach(btn=>{
    btn.addEventListener('click', async ()=>{
      const runs = parseInt(btn.getAttribute('data-run'));
      await handleRunBall(match, inn, runs);
    });
  });
  document.getElementById('btn-more-runs').addEventListener('click', ()=>{
    openModal(`
      <h2>Runs off the bat</h2>
      <div class="pad-grid">
        ${[7,8,9,10,11,12].map(n=>`<button class="pad-btn" data-extrarun="${n}">${n}</button>`).join('')}
      </div>
    `);
    document.querySelectorAll('[data-extrarun]').forEach(b=>{
      b.addEventListener('click', async ()=>{
        const runs = parseInt(b.getAttribute('data-extrarun'));
        closeModal();
        await handleRunBall(match, inn, runs);
      });
    });
  });

  document.querySelectorAll('[data-extra]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const type = btn.getAttribute('data-extra');
      openExtraModal(match, inn, type);
    });
  });

  document.getElementById('btn-wicket').addEventListener('click', ()=>{
    openWicketModal(match, inn);
  });

  document.getElementById('btn-swap-strike').addEventListener('click', async ()=>{
    rotateStrike(inn);
    await saveAll();
    renderLiveScreen(match);
  });

  document.getElementById('btn-change-bowler').addEventListener('click', ()=>{
    openChangeBowlerModal(match, inn);
  });

  const undoBtn = document.getElementById('btn-undo');
  if(!canUndo(match)){
    undoBtn.disabled = true;
    undoBtn.style.opacity = '0.4';
  }
  undoBtn.addEventListener('click', async ()=>{
    const ok = await undoLastBall(match);
    if(ok){
      showToast('Last ball undone');
      pushMatchUpdate(match); // sync the correction to viewers, fire-and-forget
      const restoredInnings = getCurrentInnings(match);
      // If undo crossed back over an innings boundary (e.g. undoing the very
      // first ball of innings 2), the lineup may no longer be set — send the
      // user back to the lineup screen in that case instead of a blank live view.
      if(!restoredInnings.currentStrikerId || !restoredInnings.currentNonStrikerId || !restoredInnings.currentBowlerId){
        showLineupScreen(match);
      } else {
        renderLiveScreen(match);
      }
    }
  });

  document.getElementById('btn-share-match').addEventListener('click', ()=>{
    openShareModal(match);
  });
}

function openShareModal(match){
  const existing = getShareInfo(match.id);
  if(existing){
    openModal(`
      <h2>Sharing this match</h2>
      <p style="font-size:13px; color:var(--ink-soft); margin-top:-8px;">Send this code to anyone who wants to watch live on their own phone. Best shared by copy-paste (WhatsApp, text, etc).</p>
      <div class="card-flat" style="margin-bottom:14px;">
        <div id="share-code-text" style="font-family:'JetBrains Mono',monospace; font-size:14px; word-break:break-all; color:var(--pitch); line-height:1.5;">${existing.shareCode}</div>
        <button class="btn btn-ghost btn-sm" id="btn-copy-share-code" style="margin-top:10px; width:auto;">Copy code</button>
      </div>
      <div class="card-flat" style="text-align:center;">
        <div style="font-family:'JetBrains Mono',monospace; font-size:18px; font-weight:700; color:var(--leather);">${existing.scorerPin}</div>
        <div style="font-size:11px; color:var(--ink-soft); margin-top:4px; letter-spacing:0.5px;">YOUR SCORER PIN &middot; keep this private</div>
      </div>
      <p style="font-size:12px; color:var(--ink-soft); margin-top:12px; margin-bottom:0;">Anyone who opens this code only sees a live, read-only scoreboard — scoring only ever happens from this device.</p>
    `);
    document.getElementById('btn-copy-share-code').addEventListener('click', async ()=>{
      try{
        await navigator.clipboard.writeText(existing.shareCode);
        showToast('Code copied');
      }catch(e){
        showToast('Could not copy — select and copy the code manually');
      }
    });
    return;
  }

  openModal(`
    <h2>Share this match live</h2>
    <p style="font-size:13px; color:var(--ink-soft); margin-top:-8px;">Generates a code others can paste in to watch this match update live on their own phones, every ball.</p>
    <button class="btn btn-leather" id="btn-confirm-share">Start sharing</button>
  `);
  document.getElementById('btn-confirm-share').addEventListener('click', async ()=>{
    document.getElementById('btn-confirm-share').textContent = 'Starting...';
    document.getElementById('btn-confirm-share').disabled = true;
    const result = await startSharingMatch(match);
    if(!result){
      closeModal();
      showToast('Could not start sharing — check your connection and try again');
      return;
    }
    renderLiveScreen(match); // refresh to show the "Sharing live" badge
    openShareModal(match); // re-open now showing the code/pin
  });
}

async function handleRunBall(match, inn, runs){
  pushUndoSnapshot(match);
  recordBall(match, inn, {type:'run', runs});
  maybeRotateForRuns(inn, runs);
  await afterBallUpdate(match, inn);
}

function openExtraModal(match, inn, type){
  if(type === 'wide'){
    openModal(`
      <h2>Wide</h2>
      <p style="font-size:13px; color:var(--ink-soft); margin-top:-8px;">Total runs from this wide (usually 1)</p>
      <div class="pad-grid">${[1,2,3,4,5].map(n=>`<button class="pad-btn" data-wide="${n}">${n}</button>`).join('')}</div>
    `);
    document.querySelectorAll('[data-wide]').forEach(b=>{
      b.addEventListener('click', async ()=>{
        const extraRuns = parseInt(b.getAttribute('data-wide'));
        closeModal();
        pushUndoSnapshot(match);
        recordBall(match, inn, {type:'wide', extraRuns});
        if((extraRuns % 2) === 1 && extraRuns > 1) maybeRotateForRuns(inn, extraRuns-1);
        await afterBallUpdate(match, inn);
      });
    });
  } else if(type === 'noball'){
    openModal(`
      <h2>No ball</h2>
      <p style="font-size:13px; color:var(--ink-soft); margin-top:-8px;">Runs scored off the bat (penalty run added automatically)</p>
      <div class="pad-grid">${[0,1,2,3,4,6].map(n=>`<button class="pad-btn" data-nb="${n}">${n}</button>`).join('')}</div>
    `);
    document.querySelectorAll('[data-nb]').forEach(b=>{
      b.addEventListener('click', async ()=>{
        const runs = parseInt(b.getAttribute('data-nb'));
        closeModal();
        pushUndoSnapshot(match);
        recordBall(match, inn, {type:'noball', runs});
        maybeRotateForRuns(inn, runs);
        await afterBallUpdate(match, inn);
      });
    });
  } else {
    // bye or legbye
    const label = type === 'bye' ? 'Bye' : 'Leg bye';
    openModal(`
      <h2>${label}</h2>
      <div class="pad-grid">${[1,2,3,4].map(n=>`<button class="pad-btn" data-by="${n}">${n}</button>`).join('')}</div>
    `);
    document.querySelectorAll('[data-by]').forEach(b=>{
      b.addEventListener('click', async ()=>{
        const extraRuns = parseInt(b.getAttribute('data-by'));
        closeModal();
        pushUndoSnapshot(match);
        recordBall(match, inn, {type, extraRuns});
        maybeRotateForRuns(inn, extraRuns);
        await afterBallUpdate(match, inn);
      });
    });
  }
}

function openWicketModal(match, inn){
  const bowlingTeamPlayers = teamPlayers(inn.bowlingTeam);
  const battingOnField = [inn.currentStrikerId, inn.currentNonStrikerId].map(id=>DB.players[id]);
  openModal(`
    <h2>How out?</h2>
    <div class="field">
      <label>Dismissal type</label>
      <select id="wk-type">
        <option value="bowled">Bowled</option>
        <option value="caught">Caught</option>
        <option value="lbw">LBW</option>
        <option value="runout">Run out</option>
        <option value="stumped">Stumped</option>
        <option value="hitwicket">Hit wicket</option>
        <option value="retired">Retired</option>
      </select>
    </div>
    <div class="field" id="wk-fielder-field" style="display:none;">
      <label>Fielder (optional)</label>
      <input type="text" id="wk-fielder" placeholder="Fielder name">
    </div>
    <div class="field" id="wk-runout-who" style="display:none;">
      <label>Who got out?</label>
      <select id="wk-dismissed">
        ${battingOnField.map(p=>`<option value="${p.id}">${p.name}</option>`).join('')}
      </select>
    </div>
    <div class="field" id="wk-runout-runs" style="display:none;">
      <label>Runs completed before run out</label>
      <input type="number" id="wk-runs" value="0" min="0" max="3">
    </div>
    <button class="btn btn-leather" id="wk-confirm">Confirm wicket</button>
  `);

  document.getElementById('wk-type').addEventListener('change', (e)=>{
    const t = e.target.value;
    document.getElementById('wk-fielder-field').style.display = (t==='caught'||t==='stumped'||t==='runout') ? '' : 'none';
    document.getElementById('wk-runout-who').style.display = (t==='runout') ? '' : 'none';
    document.getElementById('wk-runout-runs').style.display = (t==='runout') ? '' : 'none';
  });

  document.getElementById('wk-confirm').addEventListener('click', async ()=>{
    const wicketType = document.getElementById('wk-type').value;
    const fielderName = document.getElementById('wk-fielder') ? document.getElementById('wk-fielder').value.trim() : '';
    let dismissedBatterId = inn.currentStrikerId;
    let runsCompleted = 0;
    if(wicketType === 'runout'){
      dismissedBatterId = document.getElementById('wk-dismissed').value;
      runsCompleted = parseInt(document.getElementById('wk-runs').value) || 0;
    }
    closeModal();
    pushUndoSnapshot(match);
    recordBall(match, inn, {type:'wicket', wicketType, fielderName, dismissedBatterId, runs: runsCompleted});
    if(wicketType === 'runout' && runsCompleted % 2 === 1){
      rotateStrike(inn);
    }
    await promptNextBatterIfNeeded(match, inn, dismissedBatterId);
    await afterBallUpdate(match, inn, true);
  });
}

async function promptNextBatterIfNeeded(match, inn, dismissedId){
  const battingPlayers = teamPlayers(inn.battingTeam);
  const fresh = battingPlayers.filter(p => !inn.batters[p.id]);

  const totalOut = inn.totalWickets;
  const allOut = totalOut >= (battingPlayers.length - 1);
  if(allOut){
    return; // innings will be closed in afterBallUpdate
  }

  if(fresh.length === 0){
    showToast('No more batters available');
    return;
  }

  // Replace the dismissed batter's slot with the new batter, keep the other batter as-is
  const remainingOnFieldId = (dismissedId === inn.currentStrikerId) ? inn.currentNonStrikerId : inn.currentStrikerId;

  return new Promise((resolve)=>{
    openModal(`
      <h2>Next batter</h2>
      <div class="player-pick-list">
        ${fresh.map(p=>`<div class="player-pick-item" data-newbatter="${p.id}">${p.name}</div>`).join('')}
      </div>
    `);
    document.querySelectorAll('[data-newbatter]').forEach(el=>{
      el.addEventListener('click', ()=>{
        const newId = el.getAttribute('data-newbatter');
        ensureBatterRecord(inn, newId);
        if(dismissedId === inn.currentStrikerId){
          inn.currentStrikerId = newId;
        } else {
          inn.currentNonStrikerId = newId;
        }
        closeModal();
        resolve();
      });
    });
  });
}

function openChangeBowlerModal(match, inn){
  const bowlingPlayers = teamPlayers(inn.bowlingTeam).filter(p => p.id !== inn.currentBowlerId);
  openModal(`
    <h2>Change bowler</h2>
    <div class="player-pick-list">
      ${bowlingPlayers.map(p=>`<div class="player-pick-item" data-newbowler="${p.id}">${p.name}</div>`).join('')}
    </div>
  `);
  document.querySelectorAll('[data-newbowler]').forEach(el=>{
    el.addEventListener('click', async ()=>{
      inn.currentBowlerId = el.getAttribute('data-newbowler');
      ensureBowlerRecord(inn, inn.currentBowlerId);
      closeModal();
      await saveAll();
      renderLiveScreen(match);
    });
  });
}

async function afterBallUpdate(match, inn, skipBowlerPrompt){
  // Check innings-ending conditions
  const battingPlayers = teamPlayers(inn.battingTeam);
  const allOut = inn.totalWickets >= (battingPlayers.length - 1);
  const oversUp = match.oversLimit ? (inn.totalBalls >= match.oversLimit * 6) : false;
  const targetReached = inn.target ? inn.totalRuns >= inn.target : false;

  await saveAll();
  pushMatchUpdate(match); // fire-and-forget sync to viewers, doesn't block scoring

  if(allOut || oversUp || targetReached){
    await closeInningsFlow(match, inn);
    return;
  }

  if(isOverComplete(inn) && !skipBowlerPrompt){
    rotateStrike(inn); // strike rotates at end of over
    await saveAll();
    pushMatchUpdate(match);
    openChangeBowlerModalForced(match, inn);
    return;
  }

  renderLiveScreen(match);
}

function openChangeBowlerModalForced(match, inn){
  const bowlingPlayers = teamPlayers(inn.bowlingTeam).filter(p => p.id !== inn.currentBowlerId);
  openModal(`
    <h2>Over complete &mdash; next bowler</h2>
    <div class="player-pick-list">
      ${bowlingPlayers.map(p=>`<div class="player-pick-item" data-newbowler2="${p.id}">${p.name}</div>`).join('')}
    </div>
  `);
  document.querySelectorAll('[data-newbowler2]').forEach(el=>{
    el.addEventListener('click', async ()=>{
      inn.currentBowlerId = el.getAttribute('data-newbowler2');
      ensureBowlerRecord(inn, inn.currentBowlerId);
      closeModal();
      await saveAll();
      renderLiveScreen(match);
    });
  });
}

async function closeInningsFlow(match, inn){
  inn.closed = true;
  if(match.format === 'limited' && match.innings.length === 1){
    // start 2nd innings
    inn.target = null; // first innings has no target
    const battingTeam2 = inn.bowlingTeam;
    const bowlingTeam2 = inn.battingTeam;
    const newInn = newInnings(battingTeam2, bowlingTeam2);
    newInn.target = inn.totalRuns + 1;
    match.innings.push(newInn);
    CURRENT_INNINGS_IDX = match.innings.length - 1;
    await saveAll();
    pushMatchUpdate(match);
    showToast(`Innings complete — target ${newInn.target}`);
    showLineupScreen(match);
  } else if(match.format === 'multiday' && match.innings.length < 2){
    const battingTeam2 = inn.bowlingTeam;
    const bowlingTeam2 = inn.battingTeam;
    const newInn = newInnings(battingTeam2, bowlingTeam2);
    match.innings.push(newInn);
    CURRENT_INNINGS_IDX = match.innings.length - 1;
    await saveAll();
    pushMatchUpdate(match);
    showToast('Innings complete');
    showLineupScreen(match);
  } else {
    match.status = 'completed';
    await saveAll();
    pushMatchUpdate(match);
    showToast('Match completed');
    renderSummaryScreen(match);
    showScreen('screen-summary');
  }
}

document.getElementById('btn-end-innings').addEventListener('click', async ()=>{
  const match = getMatch(CURRENT_MATCH_ID);
  const inn = getCurrentInnings(match);
  openModal(`
    <h2>End innings now?</h2>
    <p style="font-size:14px; color:var(--ink-soft); margin-top:-8px;">This will close the current innings early (e.g. declaration).</p>
    <button class="btn btn-leather" id="confirm-end-innings">Yes, end innings</button>
    <div style="height:8px;"></div>
    <button class="btn btn-ghost" id="cancel-end-innings">Cancel</button>
  `);
  document.getElementById('confirm-end-innings').addEventListener('click', async ()=>{
    closeModal();
    await closeInningsFlow(match, inn);
  });
  document.getElementById('cancel-end-innings').addEventListener('click', closeModal);
});

/* ============================================================
   TOURNAMENT ENGINE
   ============================================================

Tournament object:
  id, name, createdAt,
  pointsConfig: {win, tie, noResult, loss}   -- custom point values
  groups: [ { id, name, teamIds: [teamId,...], advanceCount } , ... ]
  knockoutRounds: [ { id, name, matchId|null, teamA, teamB, winnerAdvancesToRoundId|null } , ... ]
     -- manually created by the user each round; teamA/teamB can be null
        until the user assigns who plays (e.g. "winner of SF1")
  status: 'active' | 'completed'

A match links back via match.tournamentId, match.groupId (if group match),
match.knockoutRoundId (if knockout match).
================================================================= */

function createTournament(opts){
  const id = uid('tourn');
  const tournament = {
    id,
    name: opts.name,
    createdAt: Date.now(),
    pointsConfig: {
      win: opts.win,
      tie: opts.tie,
      noResult: opts.noResult,
      loss: opts.loss
    },
    groups: [],
    knockoutRounds: [],
    status: 'active'
  };
  DB.tournaments[id] = tournament;
  return tournament;
}

function addGroupToTournament(tournament, name, teamIds, advanceCount){
  const group = { id: uid('grp'), name, teamIds: teamIds.slice(), advanceCount: parseInt(advanceCount) || 1 };
  tournament.groups.push(group);
  return group;
}

function addKnockoutRound(tournament, name){
  const round = { id: uid('kor'), name, matchId: null, teamA: null, teamB: null };
  tournament.knockoutRounds.push(round);
  return round;
}

function tournamentMatches(tournamentId){
  return Object.values(DB.matches).filter(m => m.tournamentId === tournamentId);
}

function groupMatches(tournamentId, groupId){
  return Object.values(DB.matches).filter(m => m.tournamentId === tournamentId && m.groupId === groupId);
}

/* ---------------- Result determination for a completed match ---------------- */

// Returns {result: 'win'|'tie'|'noresult', winnerTeamId|null} from a completed match.
// A 'live'/in-progress match returns null (not yet decided).
function matchResult(match){
  if(match.status !== 'completed') return null;
  if(match.innings.length < 2){
    // Only one innings ever happened (e.g. abandoned) — treat as no result
    return {result: 'noresult', winnerTeamId: null};
  }
  const inn1 = match.innings[0], inn2 = match.innings[1];
  if(inn2.totalRuns > inn1.totalRuns) return {result:'win', winnerTeamId: inn2.battingTeam};
  if(inn2.totalRuns < inn1.totalRuns) return {result:'win', winnerTeamId: inn1.battingTeam};
  return {result:'tie', winnerTeamId: null};
}

/* ---------------- Net Run Rate ----------------
Standard formula:
  NRR = (total runs scored / total overs faced) - (total runs conceded / total overs bowled)
Across all of a team's matches in the group. The "all out before overs complete"
rule: if a team is bowled out, their overs faced/bowled for that innings counts
as the FULL allotted overs for the match (not the actual balls bowled), per
standard NRR convention. For multi-day/no-overs-limit matches we fall back to
actual balls faced, since there's no allotted-overs concept to apply.
================================================================= */

function teamInningsOversForNRR(match, innings, isAllOut){
  if(match.oversLimit && isAllOut){
    return match.oversLimit; // full allotted overs credited/charged
  }
  return innings.totalBalls / 6;
}

function computeNRR(teamId, tournamentId, groupId){
  const matches = groupMatches(tournamentId, groupId).filter(m=>{
    return (m.teamA === teamId || m.teamB === teamId) && m.status === 'completed';
  });

  let runsScored = 0, oversFaced = 0, runsConceded = 0, oversBowled = 0;

  matches.forEach(m=>{
    m.innings.forEach(inn=>{
      const battingTeamPlayers = teamPlayers(inn.battingTeam).length;
      const isAllOut = inn.totalWickets >= (battingTeamPlayers - 1) && battingTeamPlayers > 1;
      const overs = teamInningsOversForNRR(m, inn, isAllOut);
      if(inn.battingTeam === teamId){
        runsScored += inn.totalRuns;
        oversFaced += overs;
      } else if(inn.bowlingTeam === teamId){
        runsConceded += inn.totalRuns;
        oversBowled += overs;
      }
    });
  });

  if(oversFaced === 0 || oversBowled === 0) return 0;
  const nrr = (runsScored / oversFaced) - (runsConceded / oversBowled);
  return nrr;
}

/* ---------------- Points table ---------------- */

function computeGroupStandings(tournament, group){
  const rows = group.teamIds.map(teamId=>{
    let played=0, won=0, lost=0, tied=0, noResult=0, points=0;
    const matches = groupMatches(tournament.id, group.id).filter(m => m.teamA === teamId || m.teamB === teamId);
    matches.forEach(m=>{
      const res = matchResult(m);
      if(!res) return; // still live, doesn't count yet
      played += 1;
      if(res.result === 'tie'){
        tied += 1;
        points += tournament.pointsConfig.tie;
      } else if(res.result === 'noresult'){
        noResult += 1;
        points += tournament.pointsConfig.noResult;
      } else if(res.winnerTeamId === teamId){
        won += 1;
        points += tournament.pointsConfig.win;
      } else {
        lost += 1;
        points += tournament.pointsConfig.loss;
      }
    });
    const nrr = computeNRR(teamId, tournament.id, group.id);
    return {teamId, played, won, lost, tied, noResult, points, nrr};
  });

  rows.sort((a,b)=>{
    if(b.points !== a.points) return b.points - a.points;
    return b.nrr - a.nrr;
  });
  return rows;
}

/* ---------------- Tournament-scoped leaderboards ---------------- */

function computeTournamentLeaderboards(tournamentId){
  const matches = tournamentMatches(tournamentId);
  const batting = {}; // playerId -> {runs, balls, fours, sixes, dismissals, innings, fifties, hundreds, highScore}
  const bowling = {}; // playerId -> {wickets, ballsBowled, runsConceded, innings}

  function ensureBat(pid){
    if(!batting[pid]) batting[pid] = {runs:0, balls:0, fours:0, sixes:0, dismissals:0, innings:0, fifties:0, hundreds:0, highScore:0};
    return batting[pid];
  }
  function ensureBowl(pid){
    if(!bowling[pid]) bowling[pid] = {wickets:0, ballsBowled:0, runsConceded:0, innings:0};
    return bowling[pid];
  }

  matches.forEach(m=>{
    m.innings.forEach(inn=>{
      Object.keys(inn.batters).forEach(pid=>{
        const b = inn.batters[pid];
        if(b.balls === 0 && !b.out) return;
        const rec = ensureBat(pid);
        rec.runs += b.runs;
        rec.balls += b.balls;
        rec.fours += b.fours;
        rec.sixes += b.sixes;
        rec.innings += 1;
        if(b.out) rec.dismissals += 1;
        if(b.runs > rec.highScore) rec.highScore = b.runs;
        if(b.runs >= 100) rec.hundreds += 1;
        else if(b.runs >= 50) rec.fifties += 1;
      });
      Object.keys(inn.bowlers).forEach(pid=>{
        const bw = inn.bowlers[pid];
        if(bw.ballsBowled === 0) return;
        const rec = ensureBowl(pid);
        rec.wickets += bw.wickets;
        rec.ballsBowled += bw.ballsBowled;
        rec.runsConceded += bw.runsConceded;
        rec.innings += 1;
      });
    });
  });

  const topScorers = Object.keys(batting).map(pid=>({playerId:pid, ...batting[pid]}))
    .sort((a,b)=> b.runs - a.runs);

  const topWicketTakers = Object.keys(bowling).map(pid=>({playerId:pid, ...bowling[pid]}))
    .sort((a,b)=> b.wickets - a.wickets);

  const bestAverage = Object.keys(batting).map(pid=>{
    const b = batting[pid];
    const avg = b.dismissals > 0 ? b.runs / b.dismissals : null;
    return {playerId:pid, ...b, average: avg};
  }).filter(r => r.innings >= 1).sort((a,b)=>{
    const av = a.average === null ? -Infinity : a.average;
    const bv = b.average === null ? -Infinity : b.average;
    return bv - av;
  });

  const bestStrikeRate = Object.keys(batting).map(pid=>{
    const b = batting[pid];
    const sr = b.balls > 0 ? (b.runs/b.balls)*100 : 0;
    return {playerId:pid, ...b, sr};
  }).filter(r=>r.balls >= 1).sort((a,b)=> b.sr - a.sr);

  const bestEconomy = Object.keys(bowling).map(pid=>{
    const bw = bowling[pid];
    const econ = bw.ballsBowled > 0 ? bw.runsConceded/(bw.ballsBowled/6) : Infinity;
    return {playerId:pid, ...bw, economy: econ};
  }).filter(r=>r.ballsBowled >= 6).sort((a,b)=> a.economy - b.economy);

  const mostSixes = Object.keys(batting).map(pid=>({playerId:pid, ...batting[pid]})).sort((a,b)=> b.sixes - a.sixes);
  const mostFours = Object.keys(batting).map(pid=>({playerId:pid, ...batting[pid]})).sort((a,b)=> b.fours - a.fours);
  const mostCenturies = Object.keys(batting).map(pid=>({playerId:pid, ...batting[pid]})).sort((a,b)=> b.hundreds - a.hundreds);
  const mostFifties = Object.keys(batting).map(pid=>({playerId:pid, ...batting[pid]})).sort((a,b)=> b.fifties - a.fifties);

  return {topScorers, topWicketTakers, bestAverage, bestStrikeRate, bestEconomy, mostSixes, mostFours, mostCenturies, mostFifties};
}

/* ============================================================
   TOURNAMENT UI
   ============================================================ */

function renderTournamentsList(){
  const list = document.getElementById('tournaments-list');
  if(!list) return;
  const tournaments = Object.values(DB.tournaments).sort((a,b)=>b.createdAt-a.createdAt);
  if(tournaments.length === 0){
    list.innerHTML = `<div class="empty-state">
      <div class="icon">&#127942;</div>
      <p class="empty-title">No tournaments yet</p>
      <p>Create one to organise group-stage matches, a points table, and knockouts.</p>
    </div>`;
    return;
  }
  list.innerHTML = tournaments.map(t=>{
    const totalGroupMatches = t.groups.reduce((sum,g)=> sum + groupMatches(t.id, g.id).length, 0);
    const totalTeams = new Set(t.groups.flatMap(g=>g.teamIds)).size;
    return `<div class="match-item" data-tournament="${t.id}">
      <div class="meta-row">
        <span class="sub">${t.groups.length} group${t.groups.length===1?'':'s'} &middot; ${totalTeams} teams</span>
        <span class="status-pill ${t.status==='active'?'status-live':'status-done'}">${t.status==='active'?'Active':'Completed'}</span>
      </div>
      <div class="teams">${t.name}</div>
      <div class="score-line">${totalGroupMatches} match${totalGroupMatches===1?'':'es'} played &middot; ${t.knockoutRounds.length} knockout fixture${t.knockoutRounds.length===1?'':'s'}</div>
    </div>`;
  }).join('');
  list.querySelectorAll('[data-tournament]').forEach(el=>{
    el.addEventListener('click', ()=> openTournamentDetail(el.getAttribute('data-tournament')));
  });
}

/* ---------------- Tournament creation ---------------- */

let TOURNAMENT_DRAFT = null; // {name, win, tie, noResult, loss, groups:[{name, teamIds, advanceCount}]}

document.getElementById('btn-add-tournament').addEventListener('click', ()=>{
  if(Object.keys(DB.teams).length < 2){
    showToast('Add at least 2 teams first');
    return;
  }
  TOURNAMENT_DRAFT = {name:'', win:2, tie:1, noResult:1, loss:0, groups:[]};
  renderTournamentSetupScreen();
  showScreen('screen-tournament-setup');
});

function renderTournamentSetupScreen(){
  const allTeams = Object.values(DB.teams).sort((a,b)=>a.name.localeCompare(b.name));
  const draft = TOURNAMENT_DRAFT;

  document.getElementById('tournament-setup-content').innerHTML = `
    <div class="field">
      <label>Tournament name</label>
      <input type="text" id="ts-name" placeholder="e.g. Summer Cup 2026" value="${draft.name}">
    </div>

    <div class="section-label">Points system</div>
    <div class="card-flat" style="margin-bottom:16px;">
      <div class="field-row">
        <div class="field"><label>Win</label><input type="number" id="ts-win" value="${draft.win}"></div>
        <div class="field"><label>Tie</label><input type="number" id="ts-tie" value="${draft.tie}"></div>
      </div>
      <div class="field-row">
        <div class="field"><label>No result</label><input type="number" id="ts-noresult" value="${draft.noResult}"></div>
        <div class="field"><label>Loss</label><input type="number" id="ts-loss" value="${draft.loss}"></div>
      </div>
    </div>

    <div class="section-label">Groups</div>
    <div id="ts-groups-list"></div>
    <button class="btn btn-ghost" id="ts-add-group" style="margin-bottom:18px;">+ Add group</button>

    <button class="btn btn-leather" id="ts-create" style="margin-top:4px;">Create tournament</button>
  `;

  renderDraftGroupsList(allTeams);

  document.getElementById('ts-add-group').addEventListener('click', ()=>{
    draft.groups.push({name:`Group ${String.fromCharCode(65+draft.groups.length)}`, teamIds:[], advanceCount:2});
    renderDraftGroupsList(allTeams);
  });

  document.getElementById('ts-create').addEventListener('click', async ()=>{
    draft.name = document.getElementById('ts-name').value.trim();
    if(!draft.name){ showToast('Enter a tournament name'); return; }
    if(draft.groups.length === 0){ showToast('Add at least one group'); return; }
    for(const g of draft.groups){
      if(g.teamIds.length < 2){ showToast(`"${g.name}" needs at least 2 teams`); return; }
    }
    const win = parseFloat(document.getElementById('ts-win').value);
    const tie = parseFloat(document.getElementById('ts-tie').value);
    const noResult = parseFloat(document.getElementById('ts-noresult').value);
    const loss = parseFloat(document.getElementById('ts-loss').value);
    if([win,tie,noResult,loss].some(v=>isNaN(v))){ showToast('Points values must be numbers'); return; }

    const tournament = createTournament({name: draft.name, win, tie, noResult, loss});
    draft.groups.forEach(g=>{
      addGroupToTournament(tournament, g.name, g.teamIds, g.advanceCount);
    });
    await saveAll();
    TOURNAMENT_DRAFT = null;
    showToast('Tournament created');
    openTournamentDetail(tournament.id);
  });
}

function renderDraftGroupsList(allTeams){
  const draft = TOURNAMENT_DRAFT;
  const container = document.getElementById('ts-groups-list');
  if(draft.groups.length === 0){
    container.innerHTML = `<p style="font-size:13px; color:var(--ink-soft); margin:0 0 12px;">No groups yet — add one below.</p>`;
    return;
  }
  container.innerHTML = draft.groups.map((g, gi)=>{
    return `<div class="card" data-group-idx="${gi}">
      <div class="field">
        <label>Group name</label>
        <input type="text" class="ts-group-name" data-gi="${gi}" value="${g.name}">
      </div>
      <div class="field">
        <label>Teams in this group</label>
        <div class="player-pick-list" style="max-height:180px;">
          ${allTeams.map(t=>`
            <label class="player-pick-item" style="cursor:pointer;">
              <span>${t.name}</span>
              <input type="checkbox" class="ts-group-team" data-gi="${gi}" data-team="${t.id}" ${g.teamIds.includes(t.id)?'checked':''} style="width:18px; height:18px;">
            </label>
          `).join('')}
        </div>
      </div>
      <div class="field">
        <label>Teams advancing to knockout</label>
        <input type="number" class="ts-group-advance" data-gi="${gi}" value="${g.advanceCount}" min="1">
      </div>
      <button class="btn btn-ghost btn-sm ts-remove-group" data-gi="${gi}" style="width:auto; color:var(--leather); border-color:var(--leather);">Remove group</button>
    </div>`;
  }).join('');

  container.querySelectorAll('.ts-group-name').forEach(el=>{
    el.addEventListener('input', (e)=>{ draft.groups[parseInt(el.dataset.gi)].name = e.target.value; });
  });
  container.querySelectorAll('.ts-group-team').forEach(el=>{
    el.addEventListener('change', (e)=>{
      const gi = parseInt(el.dataset.gi), teamId = el.dataset.team;
      const g = draft.groups[gi];
      if(e.target.checked){
        if(!g.teamIds.includes(teamId)) g.teamIds.push(teamId);
      } else {
        g.teamIds = g.teamIds.filter(id=>id!==teamId);
      }
    });
  });
  container.querySelectorAll('.ts-group-advance').forEach(el=>{
    el.addEventListener('input', (e)=>{ draft.groups[parseInt(el.dataset.gi)].advanceCount = parseInt(e.target.value)||1; });
  });
  container.querySelectorAll('.ts-remove-group').forEach(el=>{
    el.addEventListener('click', ()=>{
      draft.groups.splice(parseInt(el.dataset.gi), 1);
      renderDraftGroupsList(allTeams);
    });
  });
}

/* ---------------- Tournament detail screen ---------------- */

let CURRENT_TOURNAMENT_ID = null;
let TOURNAMENT_DETAIL_TAB = 'standings';

function openTournamentDetail(tournamentId){
  CURRENT_TOURNAMENT_ID = tournamentId;
  TOURNAMENT_DETAIL_TAB = 'standings';
  renderTournamentDetail();
  showScreen('screen-tournament-detail');
}

function renderTournamentDetail(){
  const tournament = DB.tournaments[CURRENT_TOURNAMENT_ID];
  if(!tournament) return;
  document.getElementById('tournament-detail-title').textContent = tournament.name;

  const tabs = ['standings','fixtures','leaderboards','knockout'];
  const tabLabels = {standings:'Table', fixtures:'Fixtures', leaderboards:'Leaders', knockout:'Knockout'};

  const tabsHtml = `<div class="tabs">${tabs.map(t=>`<div class="tab ${TOURNAMENT_DETAIL_TAB===t?'active':''}" data-tdtab="${t}">${tabLabels[t]}</div>`).join('')}</div>`;

  let bodyHtml = '';
  if(TOURNAMENT_DETAIL_TAB === 'standings') bodyHtml = renderStandingsTab(tournament);
  else if(TOURNAMENT_DETAIL_TAB === 'fixtures') bodyHtml = renderFixturesTab(tournament);
  else if(TOURNAMENT_DETAIL_TAB === 'leaderboards') bodyHtml = renderLeaderboardsTab(tournament);
  else if(TOURNAMENT_DETAIL_TAB === 'knockout') bodyHtml = renderKnockoutTab(tournament);

  document.getElementById('tournament-detail-content').innerHTML = tabsHtml + bodyHtml;

  document.querySelectorAll('[data-tdtab]').forEach(el=>{
    el.addEventListener('click', ()=>{
      TOURNAMENT_DETAIL_TAB = el.getAttribute('data-tdtab');
      renderTournamentDetail();
    });
  });

  wireTournamentDetailActions(tournament);
}

function renderStandingsTab(tournament){
  if(tournament.groups.length === 0){
    return `<div class="empty-state"><p>No groups configured.</p></div>`;
  }
  return tournament.groups.map(g=>{
    const standings = computeGroupStandings(tournament, g);
    const advanceCount = g.advanceCount;
    return `
      <div class="section-label">${g.name}</div>
      <div class="card" style="padding:0; overflow:hidden; margin-bottom:18px;">
        <div class="table-wrap">
        <table class="stats-table">
          <thead><tr><th>Team</th><th>P</th><th>W</th><th>L</th><th>T</th><th>NR</th><th>NRR</th><th>Pts</th></tr></thead>
          <tbody>
          ${standings.map((row, idx)=>{
            const team = DB.teams[row.teamId];
            const qualifies = idx < advanceCount;
            return `<tr style="${qualifies ? 'background:rgba(201,162,39,0.08);' : ''}">
              <td class="name-cell">${team ? team.name : '?'}${qualifies ? ' <span style=\"color:var(--brass);\">&#9670;</span>' : ''}</td>
              <td>${row.played}</td><td>${row.won}</td><td>${row.lost}</td><td>${row.tied}</td><td>${row.noResult}</td>
              <td>${row.nrr >= 0 ? '+' : ''}${row.nrr.toFixed(3)}</td>
              <td style="font-weight:700;">${row.points}</td>
            </tr>`;
          }).join('')}
          </tbody>
        </table>
        </div>
        <div style="padding:8px 12px; font-size:11px; color:var(--ink-soft); border-top:1px solid var(--paper-dim);">&#9670; top ${advanceCount} advance to knockout</div>
      </div>
    `;
  }).join('');
}

function renderFixturesTab(tournament){
  const groupsHtml = tournament.groups.map(g=>{
    const matches = groupMatches(tournament.id, g.id);
    return `
      <div class="section-label">${g.name} fixtures</div>
      <div id="fixtures-for-${g.id}">
        ${matches.length === 0 ? `<p style="font-size:13px; color:var(--ink-soft);">No matches yet.</p>` : matches.map(m=>fixtureRowHtml(m)).join('')}
      </div>
      <button class="btn btn-ghost btn-sm tf-add-fixture" data-group="${g.id}" style="width:auto; margin-bottom:18px;">+ Add fixture</button>
    `;
  }).join('');
  return groupsHtml;
}

function fixtureRowHtml(m){
  const teamA = DB.teams[m.teamA], teamB = DB.teams[m.teamB];
  const statusPill = m.status === 'live' ? '<span class="status-pill status-live">Live</span>' : '<span class="status-pill status-done">Done</span>';
  return `<div class="match-item" data-fixture-match="${m.id}" style="padding:12px 14px;">
    <div class="meta-row"><span class="sub">${matchScoreSummaryLine(m)}</span>${statusPill}</div>
    <div class="teams" style="font-size:15px;">${teamA?.name||'?'} vs ${teamB?.name||'?'}</div>
  </div>`;
}

function renderLeaderboardsTab(tournament){
  const lb = computeTournamentLeaderboards(tournament.id);
  if(Object.values(lb).every(arr=>arr.length===0)){
    return `<div class="empty-state"><p>No completed innings yet — leaderboards fill in as matches are played.</p></div>`;
  }

  function leaderTable(title, rows, columns){
    const top = rows.slice(0,5);
    if(top.length === 0) return '';
    return `
      <div class="section-label">${title}</div>
      <div class="card" style="padding:0; overflow:hidden; margin-bottom:16px;">
        <div class="table-wrap">
        <table class="stats-table">
          <thead><tr><th>Player</th>${columns.map(c=>`<th>${c.label}</th>`).join('')}</tr></thead>
          <tbody>
          ${top.map(r=>{
            const p = DB.players[r.playerId];
            return `<tr><td class="name-cell">${p?p.name:'?'}</td>${columns.map(c=>`<td>${c.value(r)}</td>`).join('')}</tr>`;
          }).join('')}
          </tbody>
        </table>
        </div>
      </div>
    `;
  }

  return [
    leaderTable('Top run scorers', lb.topScorers, [{label:'Runs', value:r=>r.runs}, {label:'Inn', value:r=>r.innings}]),
    leaderTable('Top wicket takers', lb.topWicketTakers, [{label:'Wkts', value:r=>r.wickets}, {label:'Econ', value:r=>economyRate(r.runsConceded, r.ballsBowled)}]),
    leaderTable('Best batting average', lb.bestAverage, [{label:'Avg', value:r=>r.average===null?'-':r.average.toFixed(2)}, {label:'Runs', value:r=>r.runs}]),
    leaderTable('Best strike rate', lb.bestStrikeRate, [{label:'SR', value:r=>r.sr.toFixed(1)}, {label:'Runs', value:r=>r.runs}]),
    leaderTable('Best economy rate', lb.bestEconomy, [{label:'Econ', value:r=>r.economy.toFixed(2)}, {label:'Wkts', value:r=>r.wickets}]),
    leaderTable('Most sixes', lb.mostSixes, [{label:'6s', value:r=>r.sixes}]),
    leaderTable('Most fours', lb.mostFours, [{label:'4s', value:r=>r.fours}]),
    leaderTable('Most centuries', lb.mostCenturies, [{label:'100s', value:r=>r.hundreds}]),
    leaderTable('Most fifties', lb.mostFifties, [{label:'50s', value:r=>r.fifties}])
  ].join('');
}

function renderKnockoutTab(tournament){
  const roundsHtml = tournament.knockoutRounds.map(r=>{
    const teamAName = r.teamA ? (DB.teams[r.teamA]?.name || '?') : 'TBD';
    const teamBName = r.teamB ? (DB.teams[r.teamB]?.name || '?') : 'TBD';
    const match = r.matchId ? DB.matches[r.matchId] : null;
    let statusHtml = '';
    if(match){
      statusHtml = `<div class="score-line">${matchScoreSummaryLine(match)}</div>`;
    }
    return `<div class="card" data-knockout-round="${r.id}">
      <div class="section-label" style="margin-bottom:6px;">${r.name}</div>
      <div class="teams" style="font-size:16px;">${teamAName} vs ${teamBName}</div>
      ${statusHtml}
      <div class="fab-row">
        ${!match && r.teamA && r.teamB ? `<button class="btn btn-leather btn-sm ko-start-match" data-round="${r.id}">Start match</button>` : ''}
        ${match && match.status === 'live' ? `<button class="btn btn-ghost btn-sm ko-resume-match" data-matchid="${match.id}">Resume scoring</button>` : ''}
        ${match && match.status === 'completed' ? `<button class="btn btn-ghost btn-sm ko-view-match" data-matchid="${match.id}">View scorecard</button>` : ''}
        <button class="btn btn-ghost btn-sm ko-edit-teams" data-round="${r.id}">Set teams</button>
      </div>
    </div>`;
  }).join('');

  return `
    ${tournament.knockoutRounds.length === 0 ? `<div class="empty-state"><p>No knockout fixtures yet. Once your groups finish, add rounds here and pick who plays each one.</p></div>` : roundsHtml}
    <button class="btn btn-ghost" id="ko-add-round" style="margin-top:6px;">+ Add knockout round</button>
  `;
}

function wireTournamentDetailActions(tournament){
  // Fixtures tab: add fixture (links a new match to this group)
  document.querySelectorAll('.tf-add-fixture').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const groupId = btn.getAttribute('data-group');
      const group = tournament.groups.find(g=>g.id===groupId);
      openFixtureTeamPicker(tournament, group);
    });
  });

  // Fixtures tab: tap an existing fixture to resume/view it
  document.querySelectorAll('[data-fixture-match]').forEach(el=>{
    el.addEventListener('click', ()=>{
      const match = DB.matches[el.getAttribute('data-fixture-match')];
      if(match) openMatch(match);
    });
  });

  // Knockout: add round
  const addRoundBtn = document.getElementById('ko-add-round');
  if(addRoundBtn){
    addRoundBtn.addEventListener('click', async ()=>{
      openModal(`
        <h2>New knockout round</h2>
        <div class="field"><label>Round name</label><input type="text" id="kor-name" placeholder="e.g. Semi Final 1"></div>
        <button class="btn btn-leather" id="kor-save">Add round</button>
      `);
      document.getElementById('kor-save').addEventListener('click', async ()=>{
        const name = document.getElementById('kor-name').value.trim();
        if(!name){ showToast('Enter a round name'); return; }
        addKnockoutRound(tournament, name);
        await saveAll();
        closeModal();
        renderTournamentDetail();
      });
    });
  }

  // Knockout: set teams for a round
  document.querySelectorAll('.ko-edit-teams').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const round = tournament.knockoutRounds.find(r=>r.id===btn.getAttribute('data-round'));
      openKnockoutTeamPicker(tournament, round);
    });
  });

  // Knockout: start match for a round
  document.querySelectorAll('.ko-start-match').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const round = tournament.knockoutRounds.find(r=>r.id===btn.getAttribute('data-round'));
      PENDING_TOURNAMENT_CONTEXT = {
        tournamentId: tournament.id, groupId: null, knockoutRoundId: round.id,
        lockTeamA: round.teamA, lockTeamB: round.teamB
      };
      populateSetupScreen();
      showScreen('screen-setup');
    });
  });

  document.querySelectorAll('.ko-resume-match, .ko-view-match').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const match = DB.matches[btn.getAttribute('data-matchid')];
      if(match) openMatch(match);
    });
  });
}

function openFixtureTeamPicker(tournament, group){
  const teams = group.teamIds.map(id=>DB.teams[id]).filter(Boolean);
  openModal(`
    <h2>New fixture &mdash; ${group.name}</h2>
    <div class="field">
      <label>Team A</label>
      <select id="fx-teamA">${teams.map(t=>`<option value="${t.id}">${t.name}</option>`).join('')}</select>
    </div>
    <div class="field">
      <label>Team B</label>
      <select id="fx-teamB">${teams.map(t=>`<option value="${t.id}">${t.name}</option>`).join('')}</select>
    </div>
    <button class="btn btn-leather" id="fx-save">Set up match</button>
  `);
  if(teams.length > 1) document.getElementById('fx-teamB').value = teams[1].id;

  document.getElementById('fx-save').addEventListener('click', ()=>{
    const teamA = document.getElementById('fx-teamA').value;
    const teamB = document.getElementById('fx-teamB').value;
    if(teamA === teamB){ showToast('Pick two different teams'); return; }
    closeModal();
    PENDING_TOURNAMENT_CONTEXT = {
      tournamentId: tournament.id, groupId: group.id, knockoutRoundId: null,
      lockTeamA: teamA, lockTeamB: teamB
    };
    populateSetupScreen();
    showScreen('screen-setup');
  });
}

function openKnockoutTeamPicker(tournament, round){
  // Offer all teams across all groups, since knockout entrants usually come from group winners
  const allTeams = new Set(tournament.groups.flatMap(g=>g.teamIds));
  const teamOptions = Array.from(allTeams).map(id=>DB.teams[id]).filter(Boolean);
  openModal(`
    <h2>${round.name} &mdash; set teams</h2>
    <div class="field">
      <label>Team A</label>
      <select id="korp-teamA">
        <option value="">TBD</option>
        ${teamOptions.map(t=>`<option value="${t.id}" ${round.teamA===t.id?'selected':''}>${t.name}</option>`).join('')}
      </select>
    </div>
    <div class="field">
      <label>Team B</label>
      <select id="korp-teamB">
        <option value="">TBD</option>
        ${teamOptions.map(t=>`<option value="${t.id}" ${round.teamB===t.id?'selected':''}>${t.name}</option>`).join('')}
      </select>
    </div>
    <button class="btn btn-leather" id="korp-save">Save</button>
  `);
  document.getElementById('korp-save').addEventListener('click', async ()=>{
    const a = document.getElementById('korp-teamA').value || null;
    const b = document.getElementById('korp-teamB').value || null;
    if(a && b && a === b){ showToast('Pick two different teams'); return; }
    round.teamA = a;
    round.teamB = b;
    await saveAll();
    closeModal();
    renderTournamentDetail();
  });
}

/* ============================================================
   MATCH SUMMARY / FULL SCORECARD
   ============================================================ */

function renderSummaryScreen(match){
  const teamA = DB.teams[match.teamA], teamB = DB.teams[match.teamB];
  let resultHtml = '';
  if(match.status === 'completed' && match.innings.length >= 2){
    const inn1 = match.innings[0], inn2 = match.innings[1];
    const team1 = DB.teams[inn1.battingTeam], team2 = DB.teams[inn2.battingTeam];
    if(inn2.totalRuns >= (inn2.target||Infinity)){
      const wktsLeft = teamPlayers(inn2.battingTeam).length - 1 - inn2.totalWickets;
      resultHtml = `<div class="card-flat" style="text-align:center; font-weight:600; font-family:'Fraunces',serif; font-size:16px;">${team2.name} won by ${wktsLeft} wicket${wktsLeft===1?'':'s'}</div>`;
    } else if(inn2.totalRuns < inn1.totalRuns){
      const margin = inn1.totalRuns - inn2.totalRuns;
      resultHtml = `<div class="card-flat" style="text-align:center; font-weight:600; font-family:'Fraunces',serif; font-size:16px;">${team1.name} won by ${margin} run${margin===1?'':'s'}</div>`;
    } else if(inn2.totalRuns === inn1.totalRuns){
      resultHtml = `<div class="card-flat" style="text-align:center; font-weight:600; font-family:'Fraunces',serif; font-size:16px;">Match tied</div>`;
    }
  }

  const inningsHtml = match.innings.map((inn, idx)=>{
    const teamName = DB.teams[inn.battingTeam].name;
    return `
      <div class="section-label">Innings ${idx+1} &mdash; ${teamName}</div>
      <div class="card" style="padding:0; overflow:hidden;">
        <div class="table-wrap">
        <table class="stats-table">
          <thead><tr><th>Batter</th><th>R</th><th>B</th><th>4s</th><th>6s</th><th>SR</th></tr></thead>
          <tbody>
          ${inn.battingOrder.map(pid=>{
            const p = DB.players[pid]; const b = inn.batters[pid];
            const dismissalText = b.out ? dismissalLabel(inn, b, pid) : 'not out';
            return `<tr>
              <td class="name-cell">${p.name}<br><span style="font-family:'Inter',sans-serif; font-weight:400; font-size:11px; color:var(--ink-soft);">${dismissalText}</span></td>
              <td>${b.runs}</td><td>${b.balls}</td><td>${b.fours}</td><td>${b.sixes}</td><td>${strikeRate(b.runs,b.balls)}</td>
            </tr>`;
          }).join('')}
          </tbody>
        </table>
        </div>
        <div style="padding:10px 12px; font-size:13px; font-family:'JetBrains Mono',monospace; border-top:1px solid var(--paper-dim); display:flex; justify-content:space-between;">
          <span>Extras</span><span>${computeExtras(inn)}</span>
        </div>
        <div style="padding:10px 12px; font-weight:700; font-family:'Fraunces',serif; border-top:1px solid var(--paper-dim); display:flex; justify-content:space-between;">
          <span>Total</span><span>${inn.totalRuns}/${inn.totalWickets} (${ballsToOversStr(inn.totalBalls)} ov)</span>
        </div>
      </div>
      <div class="section-label">Bowling</div>
      <div class="card" style="padding:0; overflow:hidden; margin-bottom:18px;">
        <div class="table-wrap">
        <table class="stats-table">
          <thead><tr><th>Bowler</th><th>O</th><th>R</th><th>W</th><th>Econ</th></tr></thead>
          <tbody>
          ${Object.keys(inn.bowlers).map(pid=>{
            const p = DB.players[pid]; const bw = inn.bowlers[pid];
            return `<tr><td class="name-cell">${p.name}</td><td>${bowlerOversStr(bw.ballsBowled)}</td><td>${bw.runsConceded}</td><td>${bw.wickets}</td><td>${economyRate(bw.runsConceded, bw.ballsBowled)}</td></tr>`;
          }).join('')}
          </tbody>
        </table>
        </div>
      </div>
    `;
  }).join('');

  document.getElementById('summary-content').innerHTML = `
    <div class="card-flat" style="margin-bottom:14px;">
      <div class="teams" style="font-size:18px;">${teamA.name} vs ${teamB.name}</div>
      <div class="sub">${match.venue || 'Club match'} &middot; ${match.format === 'limited' ? match.oversLimit+' overs' : 'Multi-day'}</div>
    </div>
    ${resultHtml}
    <div style="height:6px;"></div>
    ${inningsHtml}
    ${match.status === 'live' ? `<button class="btn btn-leather" id="btn-resume-match">Resume scoring</button>` : ''}
  `;

  if(match.status === 'live'){
    document.getElementById('btn-resume-match').addEventListener('click', ()=>{
      CURRENT_INNINGS_IDX = match.innings.length - 1;
      renderLiveScreen(match);
      showScreen('screen-live');
    });
  }
}

function dismissalLabel(inn, b, pid){
  if(b.outType === 'runout') return 'run out' + (b.outFielder ? ` (${b.outFielder})` : '');
  if(b.outType === 'caught') return 'c ' + (b.outFielder || '?') + ' b ' + (DB.players[b.outBowlerId]?.name || '?');
  if(b.outType === 'stumped') return 'st ' + (b.outFielder || '?') + ' b ' + (DB.players[b.outBowlerId]?.name || '?');
  if(b.outType === 'bowled') return 'b ' + (DB.players[b.outBowlerId]?.name || '?');
  if(b.outType === 'lbw') return 'lbw b ' + (DB.players[b.outBowlerId]?.name || '?');
  if(b.outType === 'hitwicket') return 'hit wicket b ' + (DB.players[b.outBowlerId]?.name || '?');
  if(b.outType === 'retired') return 'retired';
  return b.outType || 'out';
}

function computeExtras(inn){
  let wides=0, nb=0, byes=0, lb=0;
  inn.overs.forEach(o=>o.balls.forEach(b=>{
    if(b.type==='wide') wides += b.extraRuns;
    if(b.type==='noball') nb += 1;
    if(b.type==='bye') byes += b.extraRuns;
    if(b.type==='legbye') lb += b.extraRuns;
  }));
  const total = wides+nb+byes+lb;
  return `${total} (b ${byes}, lb ${lb}, w ${wides}, nb ${nb})`;
}

/* ============================================================
   PLAYER PROFILE
   ============================================================ */

function openPlayerProfile(playerId){
  showScreen('screen-player');
  const p = DB.players[playerId];
  const team = DB.teams[p.teamId];
  const cs = computeCareerStats(playerId);
  const initials = p.name.split(' ').map(w=>w[0]).slice(0,2).join('').toUpperCase();

  // recent innings across matches
  const recent = [];
  Object.values(DB.matches).sort((a,b)=>b.createdAt-a.createdAt).forEach(m=>{
    m.innings.forEach((inn, idx)=>{
      if(inn.batters[playerId] && (inn.batters[playerId].balls>0 || inn.batters[playerId].out)){
        const opp = DB.teams[inn.bowlingTeam].name;
        recent.push({opp, runs: inn.batters[playerId].runs, balls: inn.batters[playerId].balls, out: inn.batters[playerId].out});
      }
    });
  });

  document.getElementById('player-content').innerHTML = `
    <div class="player-hero">
      <div class="avatar">${initials}</div>
      <div class="pname">${p.name}</div>
      <div class="pteam">${team ? team.name : 'No team'}</div>
    </div>

    <div class="section-label">Batting career</div>
    <div class="stat-grid">
      <div class="stat-box"><div class="stat-label">Runs</div><div class="stat-value">${cs.runs}</div></div>
      <div class="stat-box"><div class="stat-label">Average</div><div class="stat-value">${cs.average}</div></div>
      <div class="stat-box"><div class="stat-label">Strike rate</div><div class="stat-value">${cs.strikeRate}</div></div>
      <div class="stat-box"><div class="stat-label">High score</div><div class="stat-value">${cs.highScore}</div></div>
      <div class="stat-box"><div class="stat-label">50s / 100s</div><div class="stat-value">${cs.fifties} / ${cs.hundreds}</div></div>
      <div class="stat-box"><div class="stat-label">Innings</div><div class="stat-value">${cs.innings}</div></div>
    </div>

    <div class="section-label">Bowling career</div>
    <div class="stat-grid">
      <div class="stat-box"><div class="stat-label">Wickets</div><div class="stat-value">${cs.wickets}</div></div>
      <div class="stat-box"><div class="stat-label">Average</div><div class="stat-value">${cs.bowlAverage}</div></div>
      <div class="stat-box"><div class="stat-label">Economy</div><div class="stat-value">${cs.economy}</div></div>
      <div class="stat-box"><div class="stat-label">Best bowling</div><div class="stat-value">${cs.bestBowling}</div></div>
    </div>

    <div class="section-label">Recent innings</div>
    <div class="card" style="padding:0; overflow:hidden;">
      <div class="table-wrap">
      <table class="stats-table">
        <thead><tr><th>Vs</th><th>Runs</th><th>Balls</th><th>SR</th></tr></thead>
        <tbody>
        ${recent.length ? recent.slice(0,10).map(r=>`<tr><td class="name-cell">${r.opp}</td><td>${r.runs}${r.out?'':'*'}</td><td>${r.balls}</td><td>${strikeRate(r.runs,r.balls)}</td></tr>`).join('') : '<tr><td colspan="4" style="color:var(--ink-soft); font-family:Inter,sans-serif;">No innings recorded yet</td></tr>'}
        </tbody>
      </table>
      </div>
    </div>
  `;
}

/* ============================================================
   APP INIT
   ============================================================ */

async function initApp(){
  await loadAll();
  seedDemoDataIfEmpty();
  await saveAll();
  renderHome();
  showScreen('screen-home');
}

initApp();
