/*
 *   1. Read every data file first (so a corrupt file stops the run BEFORE anything is sent or changed).
 *   2. Fetch the live vehicles and stops from both operators.
 *   3. Record every vehicle in the detailed history (data/history/YYYY-MM.json).
 *   4. Update data/last-seen.json.
 *      Also record each vehicle's position (data/positions/YYYY-MM-DD.json)
 *      and the trips each route was seen on (data/trips/YYYY-MM-DD.json).
 *   5. Send Discord alerts for rare vehicles / vehicles on an unusual route.
 *   6. Write the files and push them to git.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const Common = require("./common.js");
const store = require("./history-store.js");


// ============================================================
// Settings
// ============================================================

const RARE_VEHICLES = new Set([
  "transmixt:41",
  "transmixt:36",
  "ani-tour:8",
  "transmixt:79",
  "transmixt:81",
  "transmixt:53",
  "transmixt:62",
  "transmixt:123",
  "transmixt:133",
  "transmixt:145"
]);

const TARGET_ROUTES = [];

// check times
const ACTIVE_FROM = "05:00";
const ACTIVE_UNTIL = "23:59";

const STATE_FILE = "data/rare-bus-state.json";
const LAST_SEEN_FILE = "data/last-seen.json";

// One file per day: data/positions/YYYY-MM-DD.json
// plus data/positions/index.json = { days: ["2026-11-06", ...] }
const POSITIONS_DIR = "data/positions";
const POSITIONS_INDEX_FILE = `${POSITIONS_DIR}/index.json`;

// One file per day: data/trips/YYYY-MM-DD.json
// plus data/trips/index.json = { days: ["2026-12-20", ...] }
const TRIPS_DIR = "data/trips";
const TRIPS_INDEX_FILE = `${TRIPS_DIR}/index.json`;


// ============================================================
// Files
// ============================================================

function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback;
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function loadMeta() {
  try {
    return {
      vehicles: readJson("data/vehicles.json", {}),
      routes: readJson("data/routes.json", {})
    };
  } catch (err) {
    console.warn("Could not load vehicles.json / routes.json:", err.message);
    return { vehicles: {}, routes: {} };
  }
}


// ============================================================
// Position history (data/positions/YYYY-MM-DD.json)
//
// { "operator:id": [ [time, lat, lng, route, destination, delaySeconds, tripId], ... ] }
// Coordinates are rounded to 5 decimals (about 1 m). A point is only added
// when the bus moved or changed route/destination since its previous point.
// ============================================================

function toLatLng(position) {
  if (!position) return null;
  const [lat, lng] = position;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5];
}

function recordPositions(positions, buses, time) {
  for (const bus of buses) {
    const point = toLatLng(Common.getPosition(bus));
    if (!point) continue;

    const destination = bus.destination === "Unknown" ? "" : bus.destination;
    const tripId = bus.tripId == null ? "" : String(bus.tripId);

    const list = (positions[bus.key] ??= []);
    const last = list[list.length - 1];

    if (last && last[1] === point[0] && last[2] === point[1] &&
        last[3] === bus.routeIndicative && (last[4] ?? "") === destination &&
        (last[6] ?? "") === tripId) continue;

    const delay = Number.isFinite(Number(bus.delaySeconds)) ? Math.round(Number(bus.delaySeconds)) : null;

    list.push([time, point[0], point[1], bus.routeIndicative, destination, delay, tripId]);
  }
}


// ============================================================
// Trips (data/trips/YYYY-MM-DD.json)
//
// { "operator:route": { "tripId": { first, last, pings, vehicles[], destination } } }
// ============================================================

function recordTrips(trips, buses, time) {
  for (const bus of buses) {
    if (bus.tripId == null || bus.tripId === "") continue;

    const route = (trips[`${bus.operator}:${bus.routeIndicative}`] ??= {});
    const trip = (route[bus.tripId] ??= {
      first: time,
      last: time,
      pings: 0,
      vehicles: [],
      destination: ""
    });

    trip.last = time;
    trip.pings++;
    if (!trip.vehicles.includes(bus.id)) trip.vehicles.push(bus.id);
    if (bus.destination !== "Unknown") trip.destination = bus.destination;
  }
}


// ============================================================
// Alert state (data/rare-bus-state.json)
// ============================================================

function loadAlertState(date) {
  try {
    const saved = readJson(STATE_FILE, null);
    if (saved?.date === date) return saved.buses ?? {};
  } catch (err) {
    console.warn("Could not read alert state, starting fresh:", err.message);
  }
  return {};
}

// Older state files stored just the route string instead of an object
const routeOf = entry => (entry == null ? undefined : String(entry.route ?? entry));


// ============================================================
// deals with duplicates
// ============================================================

function resolveDuplicates(buses, previousRouteOf) {
  const groups = new Map();

  for (const bus of buses) {
    if (!groups.has(bus.key)) groups.set(bus.key, []);
    groups.get(bus.key).push(bus);
  }

  return [...groups.entries()].map(([key, entries]) => {
    if (entries.length === 1) return entries[0];

    console.log(`Duplicate API entries for ${key}: ${entries.map(e => e.routeIndicative).join(", ")}`);

    const previous = previousRouteOf(key);
    const changed = previous !== undefined && entries.find(e => e.routeIndicative !== previous);
    return changed || entries[0];
  });
}


// ============================================================
// Discord alerts
// ============================================================

async function sendDiscord(webhookUrl, content) {
  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error(`Discord HTTP ${response.status}`);

    console.log(`Discord notification sent: ${content}`);
    return true;
  } catch (err) {
    console.error(`Failed to send Discord notification: ${err.message}`);
    return false;
  }
}

async function sendAlerts(buses, previousState, webhookUrl) {
  const state = { ...previousState };

  for (const bus of buses) {
    const isRare =
      RARE_VEHICLES.has(bus.key) ||
      (!bus.unknownPlate && RARE_VEHICLES.has(bus.licensePlate));

    const isTargetRoute =
      TARGET_ROUTES.length === 0 || TARGET_ROUTES.includes(String(bus.routeId));

    const isUnusual =
      bus.assignedRoutes.length > 0 && !bus.assignedRoutes.map(String).includes(bus.routeIndicative);

    const previousRoute = routeOf(previousState[bus.key]);
    const routeChanged = previousRoute !== bus.routeIndicative;

    // One message at most, even if the bus is both rare and unusual
    const shouldNotify = routeChanged && ((isRare && isTargetRoute) || isUnusual);

    if (shouldNotify) {
      const plate = bus.unknownPlate ? `Vehicle ${bus.id}` : bus.licensePlate;
      const model = bus.unknownModel ? "Unknown Model" : bus.model;

      const sent = await sendDiscord(webhookUrl, `${plate} (${model}) e pe linia ${bus.routeIndicative}`);

      if (!sent) continue;
    }

    if (isRare || isUnusual || previousState[bus.key]) {
      state[bus.key] = { route: bus.routeIndicative, rare: isRare, unusual: isUnusual };
    }
  }

  return state;
}


// ============================================================
// Git
// ============================================================

const git = (...args) => execFileSync("git", args, { stdio: "inherit" });

function hasStagedChanges(paths) {
  try {
    execFileSync("git", ["diff", "--cached", "--quiet", "--", ...paths]);
    return false;  // exit code 0 = no differences
  } catch {
    return true;   // exit code 1 = there are differences
  }
}

function persistToGit(paths, message) {
  git("config", "user.name", "github-actions[bot]");
  git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
  git("add", ...paths);

  if (!hasStagedChanges(paths)) {
    console.log("Git reports no changes.");
    return;
  }

  git("commit", "-m", message);

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      git("push", "origin", "HEAD:main");
      console.log("Pushed to main.");
      return;
    } catch (err) {
      if (attempt === 3) throw err;
      console.log(`Push attempt ${attempt} failed, rebasing and retrying...`);
      git("fetch", "origin", "main");
      git("rebase", "origin/main");
    }
  }
}


// ============================================================
// Main
// ============================================================

async function run(now = new Date()) {
  const date = Common.bucharestDate(now);
  const time = Common.bucharestTime(now);
  const minutes = Common.toMinutes(time);

  if (minutes < Common.toMinutes(ACTIVE_FROM) || minutes >= Common.toMinutes(ACTIVE_UNTIL)) {
    console.log(`Skipping: outside active bus hours (${time} Europe/Bucharest).`);
    return;
  }

  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) {
    console.error("Missing DISCORD_WEBHOOK_URL environment variable.");
    process.exit(1);
  }

  console.log(`Bus checker running at ${time} Europe/Bucharest (${date}).`);

  // 1. Read everything first. If a file is corrupt this throws before anything is sent.
  const { vehicles, routes } = loadMeta();
  const alertState = loadAlertState(date);
  const lastSeen = readJson(LAST_SEEN_FILE, {});
  const month = store.monthOf(date);
  const history = store.loadMonth(month);
  const positionsFile = `${POSITIONS_DIR}/${date}.json`;
  const positions = readJson(positionsFile, {});
  const positionsIndex = readJson(POSITIONS_INDEX_FILE, { days: [] });
  const tripsFile = `${TRIPS_DIR}/${date}.json`;
  const trips = readJson(tripsFile, {});
  const tripsIndex = readJson(TRIPS_INDEX_FILE, { days: [] });

  // 2. Fetch
  const [{ buses, failed }, { stops, patterns }] = await Promise.all([
    Common.fetchAllVehicles(),
    Common.fetchStops()
  ]);

  if (failed.length === Common.API_URLS.length) {
    console.error("Every API failed. Nothing recorded this run.");
    return;
  }

  const ctx = { vehicles, routes, stops, patterns };
  const enriched = buses
    .filter(bus => bus.vehicleId != null)
    .map(bus => Common.enrichVehicle(bus, ctx));

  const current = resolveDuplicates(enriched, key => routeOf(alertState[key]));
  console.log(`${current.length} vehicles running.`);

  // 3 + 4. History and last seen
  for (const bus of current) {
    store.recordSighting(history, {
      date,
      time,
      key: bus.key,
      route: bus.routeIndicative,
      destination: bus.destination === "Unknown" ? "" : bus.destination,
      tripId: bus.tripId == null ? "" : String(bus.tripId)
    });

    (lastSeen[bus.operator] ??= {})[bus.id] = { date, time, route: bus.routeIndicative };
  }

  // 3b. Positions
  recordPositions(positions, current, time);

  if (Object.keys(positions).length > 0 && !positionsIndex.days.includes(date)) {
    positionsIndex.days.push(date);
    positionsIndex.days.sort();
  }

  // 3c. Trips
  recordTrips(trips, current, time);

  if (Object.keys(trips).length > 0 && !tripsIndex.days.includes(date)) {
    tripsIndex.days.push(date);
    tripsIndex.days.sort();
  }

  // 5. Alerts
  const newAlertState = await sendAlerts(current, alertState, webhookUrl);

  // 6. Write + push
  store.saveMonth(month, history);
  writeJson(LAST_SEEN_FILE, lastSeen);
  writeJson(STATE_FILE, { date, buses: newAlertState });
  writeJson(positionsFile, positions);
  writeJson(POSITIONS_INDEX_FILE, positionsIndex);
  writeJson(tripsFile, trips);
  writeJson(TRIPS_INDEX_FILE, tripsIndex);

  persistToGit(
    [STATE_FILE, LAST_SEEN_FILE, store.HISTORY_DIR, POSITIONS_DIR, TRIPS_DIR],
    "Update bus data [skip ci]"
  );

  console.log("Bus checker completed successfully.");
}


module.exports = { resolveDuplicates, sendAlerts, recordPositions, recordTrips, run };

if (require.main === module) {
  run().catch(err => {
    console.error("Bus checker failed:", err);
    process.exit(1);
  });
}
