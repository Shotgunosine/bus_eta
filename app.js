// === Config ===
// Each bus card shows arrivals at one or more stops.
//   routes:      only show these routes (optional)
//   departingFrom: hide trips whose destination is this place, i.e. buses
//                that are arriving to end their trip here (optional)
const BUS_CARDS = [
  { domId: "bus-1002503", title: "South Dakota Av NE + Emerson St NE",
    stops: [{ id: "1002503" }] },
  { domId: "bus-1002551", title: "Gallatin St NE + Sargent Rd NE",
    stops: [{ id: "1002551" }] },
  { domId: "bus-fort-totten", title: "Fort Totten",
    stops: [{ id: "1003233", label: "Bay E" }, { id: "1003437", label: "Bay J" }],
    routes: ["D30", "P32", "P35"], departingFrom: "Fort Totten", limit: 8 },
];
const ALERT_LINES = ["RD"];
const RAIL_CARDS = [
  { code: "B06", domId: "rail-b06", title: "Fort Totten (Red)", lines: ["RD"] },
  { code: "E06", domId: "rail-e06", title: "Fort Totten (Green/Yellow)", lines: ["GR", "YL"] },
];
const REFRESH_MS = 30_000;

// WMATA endpoints (JSON)
const WMATA = {
  busPredictions: (stopId) =>
    `https://api.wmata.com/NextBusService.svc/json/jPredictions?StopID=${encodeURIComponent(stopId)}`,
  railPredictions: (stationCode) =>
    `https://api.wmata.com/StationPrediction.svc/json/GetPrediction/${encodeURIComponent(stationCode)}`,
  // Fallback sources, used when busPredictions fails
  busTripUpdates: "https://api.wmata.com/gtfs/bus-gtfsrt-tripupdates.pb",
  railIncidents: "https://api.wmata.com/Incidents.svc/json/Incidents",
  busStopSchedule: (stopId) =>
    `https://api.wmata.com/Bus.svc/json/jStopSchedule?StopID=${encodeURIComponent(stopId)}`,
};

// If you hit CORS errors, set PROXY_BASE in README instructions and uncomment this:
// const PROXY_BASE = "https://YOUR-WORKER.example.workers.dev"; // no trailing slash
// const withProxy = (url) => `${PROXY_BASE}/?url=${encodeURIComponent(url)}`;
const withProxy = (url) => url;

// === Helpers ===
const $ = (sel, root = document) => root.querySelector(sel);

function getUrlParam(name) {
  return new URLSearchParams(window.location.search).get(name);
}

function nowStamp() {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function setCardStatus(card, text) {
  const el = $("[data-status]", card);
  if (el) el.textContent = text;
}
function setCardUpdated(card) {
  const el = $("[data-updated]", card);
  if (el) el.textContent = `Updated ${nowStamp()}`;
}

function getApiKey() {
  return localStorage.getItem("wmata_api_key") || "";
}
function setApiKey(key) {
  localStorage.setItem("wmata_api_key", key);
}
function clearApiKey() {
  localStorage.removeItem("wmata_api_key");
}

async function wmataFetchJson(url, apiKey) {
  const res = await fetch(withProxy(url), {
    headers: {
      // WMATA expects api_key header in many examples; this works broadly.
      api_key: apiKey,
    },
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} ${res.statusText}${txt ? ` — ${txt.slice(0, 180)}` : ""}`);
  }
  return res.json();
}

function renderList(card, rows) {
  const ul = $("[data-list]", card);
  ul.innerHTML = "";
  if (!rows.length) {
    const li = document.createElement("li");
    li.innerHTML = `<span>No predictions</span><span class="tag">—</span>`;
    ul.appendChild(li);
    return;
  }

  for (const r of rows) {
    const li = document.createElement("li");
    li.innerHTML = `<span>${escapeHtml(r.primary)}</span><span class="tag">${escapeHtml(
      r.secondary
    )}</span>`;
    ul.appendChild(li);
  }
}

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// === GTFS-RT fallback ===
// Minimal protobuf reader: returns [fieldNumber, value] pairs, where value is a
// Number for varints and a Uint8Array for length-delimited fields.
function pbFields(buf) {
  const out = [];
  let i = 0;
  const varint = () => {
    let r = 0, mul = 1, c;
    do { c = buf[i++]; r += (c & 0x7f) * mul; mul *= 128; } while (c & 0x80);
    return r;
  };
  while (i < buf.length) {
    const key = varint();
    const field = Math.floor(key / 8), wire = key & 7;
    if (wire === 0) out.push([field, varint()]);
    else if (wire === 2) { const n = varint(); out.push([field, buf.subarray(i, i + n)]); i += n; }
    else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new Error(`Unsupported protobuf wire type ${wire}`);
  }
  return out;
}
const pbText = (b) => new TextDecoder().decode(b);

// Parse a GTFS-RT FeedMessage into arrivals keyed by stop_id.
function parseTripUpdates(buf, stopIds) {
  const wanted = new Set(stopIds);
  const byStop = new Map(stopIds.map((id) => [id, []]));
  for (const [f, entity] of pbFields(buf)) {
    if (f !== 2) continue; // FeedMessage.entity
    for (const [f2, tu] of pbFields(entity)) {
      if (f2 !== 3) continue; // FeedEntity.trip_update
      const trip = {};
      const stus = [];
      for (const [f3, v] of pbFields(tu)) {
        if (f3 === 1) {
          // TripDescriptor
          for (const [k, x] of pbFields(v)) {
            if (k === 2) trip.startTime = pbText(x);
            else if (k === 5) trip.routeId = pbText(x);
            else if (k === 6) trip.directionId = x;
          }
        } else if (f3 === 2) stus.push(v);
      }
      for (const stu of stus) {
        let stopId = null, time = null;
        for (const [k, x] of pbFields(stu)) {
          if (k === 4) stopId = pbText(x);
          else if ((k === 2 || (k === 3 && time == null)) && x.length) {
            // arrival (2) preferred over departure (3); StopTimeEvent.time = field 2
            for (const [e, t] of pbFields(x)) if (e === 2) time = t;
          }
        }
        if (stopId && wanted.has(stopId) && time) byStop.get(stopId).push({ ...trip, time });
      }
    }
  }
  return byStop;
}

// Destinations aren't in GTFS-RT, so look them up from the stop's schedule.
// Cached per stop per day.
const headsignCache = new Map();
async function getHeadsigns(stopId, apiKey) {
  const day = new Date().toDateString();
  const cached = headsignCache.get(stopId);
  if (cached && cached.day === day) return cached;

  const data = await wmataFetchJson(WMATA.busStopSchedule(stopId), apiKey);
  const byTrip = new Map(); // "route|HH:MM:SS" -> headsign
  const byDir = new Map(); // "route|direction" -> headsign
  for (const a of data?.ScheduleArrivals || []) {
    const start = (a.StartTime || "").slice(11, 19);
    if (a.TripHeadsign) {
      byTrip.set(`${a.RouteID}|${start}`, a.TripHeadsign);
      if (!byDir.has(`${a.RouteID}|${a.DirectionNum}`))
        byDir.set(`${a.RouteID}|${a.DirectionNum}`, a.TripHeadsign);
    }
  }
  const entry = { day, byTrip, byDir };
  headsignCache.set(stopId, entry);
  return entry;
}

function titleCase(s) {
  return String(s).toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

// One feed download per refresh, shared by every bus card.
let tripUpdatesPromise = null;
function getTripUpdates(apiKey) {
  if (!tripUpdatesPromise) {
    tripUpdatesPromise = fetch(withProxy(WMATA.busTripUpdates), { headers: { api_key: apiKey } })
      .then(async (res) => {
        if (!res.ok) throw new Error(`GTFS-RT HTTP ${res.status} ${res.statusText}`);
        return parseTripUpdates(
          new Uint8Array(await res.arrayBuffer()),
          BUS_CARDS.flatMap((c) => c.stops.map((s) => s.id))
        );
      })
      .finally(() => setTimeout(() => (tripUpdatesPromise = null), 5_000));
  }
  return tripUpdatesPromise;
}

// Arrivals for one stop from the GTFS-RT feed: [{ routeId, dest, guessed, time }]
async function gtfsRtArrivals(stopId, apiKey) {
  const [byStop, headsigns] = await Promise.all([
    getTripUpdates(apiKey),
    getHeadsigns(stopId, apiKey).catch((err) => {
      console.warn(`Stop schedule unavailable for ${stopId}:`, err);
      return { byTrip: new Map(), byDir: new Map() };
    }),
  ]);
  return (byStop.get(stopId) || []).map((a) => {
    // Exact match on this trip's start time; otherwise guess from the
    // route + direction, and say so.
    const exact = headsigns.byTrip.get(`${a.routeId}|${a.startTime}`);
    const guess = headsigns.byDir.get(`${a.routeId}|${a.directionId}`);
    return {
      routeId: a.routeId,
      dest: exact ? titleCase(exact) : guess ? titleCase(guess) : "",
      guessed: !exact && !!guess,
      time: a.time,
    };
  });
}

// Arrivals for one stop from NextBus predictions (throws if the API fails).
async function nextBusArrivals(stopId, apiKey) {
  const data = await wmataFetchJson(WMATA.busPredictions(stopId), apiKey);
  const nowSec = Date.now() / 1000;
  return (data?.Predictions || []).map((p) => ({
    routeId: p.RouteID,
    dest: p.DirectionText || "",
    guessed: false,
    time: nowSec + (Number(p.Minutes) || 0) * 60,
  }));
}

function arrivalRow(a, label, nowSec) {
  const dest = a.dest
    ? `${a.dest}${a.guessed ? " (guessed)" : ""}`
    : "destination unknown";
  const min = Math.max(0, Math.floor((a.time - nowSec) / 60));
  return {
    primary: `${a.routeId || "Bus"} → ${dest}`,
    secondary: `${min === 0 ? "Due" : `${min} min`}${label ? ` · ${label}` : ""}`,
  };
}

// === Data loaders ===
async function loadBus({ domId, title, stops, routes, departingFrom, limit = 6 }, apiKey) {
  const card = document.getElementById(domId);
  if (!card) {
    console.error(`Missing element #${domId} in index.html`);
    return;
  }
  setCardStatus(card, "Loading…");

  // Try NextBus for every stop; if any fails, use GTFS-RT for the whole card.
  let source = "nextbus";
  let perStop;
  try {
    perStop = await Promise.all(stops.map((s) => nextBusArrivals(s.id, apiKey)));
  } catch (err) {
    console.warn(`NextBus predictions failed for ${domId}; using GTFS-RT feed.`, err);
    source = "gtfsrt";
    perStop = await Promise.all(stops.map((s) => gtfsRtArrivals(s.id, apiKey)));
  }

  const nowSec = Date.now() / 1000;
  const skipDest = departingFrom?.toLowerCase();
  const rows = perStop
    .flatMap((arrivals, i) => arrivals.map((a) => ({ a, label: stops[i].label })))
    .filter(({ a }) => !routes || routes.includes(a.routeId))
    .filter(({ a }) => !skipDest || !a.dest.toLowerCase().includes(skipDest))
    .filter(({ a }) => a.time >= nowSec - 30)
    .sort((x, y) => x.a.time - y.a.time)
    .slice(0, limit)
    .map(({ a, label }) => arrivalRow(a, label, nowSec));

  renderList(card, rows);
  setCardStatus(card, source === "gtfsrt" ? `${title} · realtime feed` : title);
  setCardUpdated(card);
}

async function loadRailAlerts(apiKey) {
  const banner = document.getElementById("rail-alerts");
  const data = await wmataFetchJson(WMATA.railIncidents, apiKey);
  const alerts = (data?.Incidents || []).filter((inc) =>
    String(inc.LinesAffected || "")
      .split(/[;,\s]+/)
      .some((l) => ALERT_LINES.includes(l))
  );
  const ul = $("[data-alerts]", banner);
  ul.innerHTML = "";
  for (const inc of alerts) {
    const li = document.createElement("li");
    li.textContent = inc.Description || inc.IncidentType || "Service alert";
    ul.appendChild(li);
  }
  banner.hidden = alerts.length === 0;
}

async function loadRail({ code, domId, title, lines }, apiKey) {
  const card = document.getElementById(domId);
  if (!card) {
    console.error(`Missing element #${domId} in index.html`);
    return;
  }

  // Optional: keep the <h2> synced
  const h2 = card.querySelector("h2");
  if (h2 && title) h2.textContent = `Rail — ${title}`;

  setCardStatus(card, "Loading…");

  const data = await wmataFetchJson(WMATA.railPredictions(code), apiKey);

  let trains = Array.isArray(data?.Trains) ? data.Trains : [];

  // Filter to the requested lines (RD / GR / YL)
  if (Array.isArray(lines) && lines.length) {
    trains = trains.filter((t) => lines.includes(t.Line));
  }

  const rows = trains.slice(0, 18).map((t) => ({
    primary: `${t.Line || "—"} → ${t.DestinationName || t.Destination || "—"}`,
    secondary: t.Min != null ? `${t.Min}` : "—", // often "BRD", "ARR", "1", etc.
  }));

  renderList(card, rows);
  setCardStatus(card, "Fort Totten");
  setCardUpdated(card);
}

async function refreshAll() {
  const status = $("#globalStatus");
  const apiKey = getApiKey();

  if (!apiKey) {
    status.textContent = "Add your WMATA API key to load predictions.";
    // Clear cards to avoid stale data
    const cards = [
      ...BUS_CARDS.map((c) => document.getElementById(c.domId)),
      ...RAIL_CARDS.map((rc) => document.getElementById(rc.domId)),
    ];
    for (const card of cards) {
      if (!card) continue;
      setCardStatus(card, "No API key");
      renderList(card, []);
    }
    return;
  }

  status.textContent = "Refreshing…";
  const jobs = [
    ...BUS_CARDS.map((c) => [document.getElementById(c.domId), loadBus(c, apiKey)]),
    ...RAIL_CARDS.map((rc) => [document.getElementById(rc.domId), loadRail(rc, apiKey)]),
    [null, loadRailAlerts(apiKey)],
  ];
  const results = await Promise.allSettled(jobs.map(([, p]) => p));
  const errors = [];
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error(r.reason);
      errors.push(r.reason);
      const card = jobs[i][0];
      if (card) setCardStatus(card, `Error: ${r.reason?.message || r.reason}`);
    }
  });
  status.textContent = errors.length
    ? `Last refresh: ${nowStamp()} — ${errors.length} source(s) failed` +
      " (If this is a CORS error, use the optional proxy in README.)"
    : `Last refresh: ${nowStamp()}`;
}

// === UI wiring ===
function initKeyUI() {
  const card = document.getElementById("api-key-card");
  const input = $("#apiKey");
  const status = $("#keyStatus");

  const urlKey = getUrlParam("key");
  const storedKey = getApiKey();

  // If key is provided via URL, trust it
  if (urlKey) {
    setApiKey(urlKey);
    input.value = urlKey;
    status.textContent = "API key loaded from URL.";
    card.style.display = "none"; // hide key UI
    return;
  }

  // Otherwise fall back to localStorage
  if (storedKey) {
    input.value = storedKey;
    status.textContent = "API key loaded from localStorage.";
  } else {
    status.textContent = "No key saved yet.";
  }

  $("#saveKey").addEventListener("click", () => {
    const k = input.value.trim();
    if (!k) {
      status.textContent = "Paste a key first.";
      return;
    }
    setApiKey(k);
    status.textContent = "Saved.";
    refreshAll();
  });

  $("#clearKey").addEventListener("click", () => {
    clearApiKey();
    input.value = "";
    status.textContent = "Cleared.";
    refreshAll();
  });
}

let timer = null;
function initRefreshUI() {
  $("#refreshNow").addEventListener("click", refreshAll);

  const auto = $("#autoRefresh");
  const setTimer = () => {
    if (timer) clearInterval(timer);
    if (auto.checked) timer = setInterval(refreshAll, REFRESH_MS);
  };
  auto.addEventListener("change", setTimer);
  setTimer();
}

document.addEventListener("DOMContentLoaded", () => {
  initKeyUI();
  initRefreshUI();
  refreshAll();
});
