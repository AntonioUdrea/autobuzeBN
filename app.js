// Needs common.js loaded first: <script src="common.js"></script>
const {
  API_URLS, OPERATOR_NAMES, escapeHtml, naturalCompare, describeDelay,
  getPosition, loadLocalData, fetchAllVehicles, fetchStops, enrichVehicle
} = Common;

const REFRESH_MS = 10_000;

// ============================================================
// State
// ============================================================

const ctx = { vehicles: {}, routes: {}, stops: {}, patterns: {} };

let allVehicles = [];
let lastWarning = "";
let isRefreshing = false;
let refreshTimer = null;

const markers = new Map();        // vehicle.key -> Leaflet marker
const warnedRoutes = new Set();
const tourByTrip = new Map();     // "operator|tripId" -> { routeId, tour }

const $ = id => document.getElementById(id);


// ============================================================
// Map
// ============================================================

const map = L.map("map").setView([47.133, 24.500], 13);

const markerBus = L.icon({
  iconUrl: "markerBus.png",
  iconSize: [75, 65],
  iconAnchor: [35, 32],
  popupAnchor: [0, -32]
});

L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: "&copy; OpenStreetMap contributors"
}).addTo(map);


// ============================================================
// Popup + markers
// ============================================================

function delayText(seconds) {
  const { kind, minutes } = describeDelay(seconds);
  if (kind === "early") return `${minutes} min în avans`;
  if (kind === "late") return `${minutes} min întârziere`;
  return "La timp";
}

// Reads data/schedules.json. The map still works if this fails.
async function loadTours() {
  try {
    const response = await fetch("data/schedules.json", { cache: "no-store" });
    if (!response.ok) return;

    for (const [operator, routes] of Object.entries(await response.json())) {
      for (const [routeId, route] of Object.entries(routes)) {
        for (const tours of Object.values(route.calendars)) {
          for (const [tour, trips] of Object.entries(tours)) {
            for (const t of trips) tourByTrip.set(`${operator}|${t.trip}`, { routeId, tour });
          }
        }
      }
    }
  } catch (error) {
    console.warn("Could not load schedules.json:", error);
  }
}

// "Grafic: 1D" link, or nothing when the trip has no tour
function tourRow(v) {
  const found = tourByTrip.get(`${v.operator}|${v.tripId}`);
  if (!found) return "";

  const query = new URLSearchParams({
    route: `${v.operator}|${found.routeId}`,
    tab: "rep",
    tour: found.tour
  });

  return `<p><strong>Grafic:</strong> <a href="schedules.html?${escapeHtml(query.toString())}">${escapeHtml(found.tour)}</a></p>`;
}

function popupHtml(v) {
  const row = (label, value) => `<p><strong>${label}:</strong> ${escapeHtml(value)}</p>`;

  return `<div class="vehicle-popup">${[
    row("Operator", v.operatorName),
    row("Nr. Inmatriculare", v.unknownPlate ? `Unknown (vehicle ${v.id})` : v.licensePlate),
    row("Model", v.model),
    row("Linia", v.routeIndicative),
    tourRow(v),
    v.stopName ? row("Următoarea stație", v.stopName) : "",
    row("Întârziere", delayText(Number(v.delaySeconds ?? 0)))
  ].join("")}</div>`;
}

function upsertMarker(v) {
  const position = getPosition(v);
  if (!position) return;

  const existing = markers.get(v.key);

  if (existing) {
    existing.setLatLng(position).setPopupContent(popupHtml(v));
    return;
  }

  markers.set(v.key, L.marker(position, { icon: markerBus }).bindPopup(popupHtml(v)).addTo(map));
}

function removeStaleMarkers(currentVehicles) {
  const currentKeys = new Set(currentVehicles.map(v => v.key));

  for (const [key, marker] of markers) {
    if (!currentKeys.has(key)) {
      marker.remove();
      markers.delete(key);
    }
  }
}


// ============================================================
// Filters
//
// The <select> elements are the single source of truth; nothing is
// mirrored into separate variables.
// ============================================================

function readFilters() {
  const route = $("routeFilter").value;

  return {
    operator: $("operatorFilter").value,
    route: route === "all" ? null : route.split("|"), // [operator, routeId]
    model: $("modelFilter").value,
    unknown: $("unknownFilter").value
  };
}

function matches(v, f) {
  if (f.operator !== "all" && v.operator !== f.operator) return false;
  if (f.route && v.routeKey !== f.route.join("|")) return false;
  if (f.model !== "all" && v.model !== f.model) return false;

  if (f.unknown === "plate") return v.unknownPlate;
  if (f.unknown === "model") return v.unknownModel;
  if (f.unknown === "any") return v.unknownPlate || v.unknownModel;

  return true;
}

// Rebuilds a <select> only when its options actually changed, so an open
// dropdown isn't closed by the 10 second refresh. Keeps the selection if it
// still exists, otherwise falls back to "all".
function fillSelect(select, placeholder, options) {
  const signature = JSON.stringify(options);
  if (select.dataset.signature === signature) return;

  const previous = select.value;

  select.replaceChildren(
    new Option(placeholder, "all"),
    ...options.map(o => new Option(o.label, o.value))
  );
  select.dataset.signature = signature;
  select.value = options.some(o => o.value === previous) ? previous : "all";
}

const byLabel = (a, b) => naturalCompare(a.label, b.label);

function vehiclesForSelectedOperator() {
  const operator = $("operatorFilter").value;
  return operator === "all" ? allVehicles : allVehicles.filter(v => v.operator === operator);
}

function updateModelFilter() {
  const models = new Set();

  for (const v of vehiclesForSelectedOperator()) {
    if (!v.unknownModel) models.add(v.model);
  }

  fillSelect(
    $("modelFilter"),
    "All models",
    [...models].map(m => ({ value: m, label: m })).sort(byLabel)
  );
}

function updateRouteFilter() {
  const routes = new Map();

  for (const v of vehiclesForSelectedOperator()) {
    if (v.routeId == null) continue;

    routes.set(v.routeKey, {
      value: v.routeKey,
      label: `${v.routeIndicative} (${OPERATOR_NAMES[v.operator] ?? v.operator})`
    });
  }

  fillSelect($("routeFilter"), "All routes", [...routes.values()].sort(byLabel));
}


// ============================================================
// Display
// ============================================================

function updateStatus(count) {
  const warning = lastWarning ? ` • Could not load: ${lastWarning}` : "";
  $("status").textContent =
    `${count} buses shown • Last update: ${new Date().toLocaleTimeString()}${warning}`;
}

function displayVehicles() {
  const filters = readFilters();
  const shown = allVehicles.filter(v => matches(v, filters));

  removeStaleMarkers(shown);
  shown.forEach(upsertMarker);
  updateStatus(shown.length);
}


// ============================================================
// Refresh loop
// ============================================================

async function updateVehicles() {
  if (isRefreshing) return;
  isRefreshing = true;
  $("status").textContent = "Updating...";

  try {
    const { buses, failed } = await fetchAllVehicles();

    if (failed.length === API_URLS.length) {
      // Every API failed: keep what is on the map instead of wiping it.
      $("status").textContent = "Could not load any operator. Showing the last known positions.";
      return;
    }

    allVehicles = buses.map(bus => enrichVehicle(bus, ctx));
    lastWarning = failed.join(", ");

    for (const v of allVehicles) {
      const warnKey = `${v.operator}:${v.routeId}`;
      if (!v.routeKnown && !warnedRoutes.has(warnKey)) {
        warnedRoutes.add(warnKey);
        console.warn("Route not found in routes.json:", v.operator, v.routeId);
      }
    }

    updateModelFilter();
    updateRouteFilter();
    displayVehicles();
  } catch (error) {
    console.error(error);
    $("status").textContent = `Error updating buses: ${error.message}`;
  } finally {
    isRefreshing = false;
  }
}

// setTimeout chain instead of setInterval: a slow response can't stack up
// requests, and nothing is fetched while the tab is in the background.
async function refreshLoop() {
  clearTimeout(refreshTimer);
  if (!document.hidden) await updateVehicles();
  refreshTimer = setTimeout(refreshLoop, REFRESH_MS);
}


// ============================================================
// Events
// ============================================================

$("operatorFilter").addEventListener("change", () => {
  updateModelFilter();
  updateRouteFilter();
  displayVehicles();
});

$("routeFilter").addEventListener("change", () => {
  const route = $("routeFilter").value;

  // Picking a route also selects its operator
  if (route !== "all") {
    $("operatorFilter").value = route.split("|")[0];
    updateModelFilter();
  }

  displayVehicles();
});

$("modelFilter").addEventListener("change", displayVehicles);
$("unknownFilter").addEventListener("change", displayVehicles);
$("refreshButton").addEventListener("click", refreshLoop);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshLoop();
});


// ============================================================
// Start
// ============================================================

(async function startApp() {
  try {
    $("status").textContent = "Loading local data...";
    const [local, stopData] = await Promise.all([loadLocalData(), fetchStops(), loadTours()]);
    Object.assign(ctx, local, stopData);

    $("status").textContent = "Loading buses...";
    await refreshLoop();
  } catch (error) {
    console.error(error);
    $("status").textContent = `Startup error: ${error.message}`;
  }
})();
