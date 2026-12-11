// Shared by the chat page and the Admin page: the day, time and time zone choices for emailed reports.
window.REPORT_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
window.REPORT_ZONES = [
  "UTC", "America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York",
  "Europe/London", "Europe/Berlin", "Asia/Jerusalem", "Asia/Kolkata", "Asia/Tokyo", "Australia/Sydney",
];
window.hourLabel = (h) => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 ? "AM" : "PM"}`;

/** Fills day, hour and time zone selects. A zone the list lacks (the browser's own, say) is added when `extraZone` is given. */
window.fillScheduleSelects = function (day, hour, tz, { d = 1, h = 8, z = "UTC", extraZone } = {}) {
  day.innerHTML = window.REPORT_DAYS.map((n, i) => `<option value="${i}">${n}</option>`).join("");
  hour.innerHTML = Array.from({ length: 24 }, (_, i) => `<option value="${i}">${window.hourLabel(i)}</option>`).join("");
  const zones = [...window.REPORT_ZONES];
  if (extraZone && !zones.includes(extraZone)) zones.push(extraZone);
  tz.innerHTML = zones.map((n) => `<option value="${n}">${n.replace(/_/g, " ")}</option>`).join("");
  day.value = String(d);
  hour.value = String(h);
  tz.value = zones.includes(z) ? z : "UTC";
};

// ---------- Sites ----------
// The demo's sites (kept in step with src/sites.ts). The chosen site is in the address (?site=SJC01), so a link opens that site.
window.SITES = [
  { code: "SEA04", city: "Seattle" },
  { code: "SJC01", city: "San Jose" },
  { code: "SFO02", city: "San Francisco" },
];
window.pickSite = function () {
  const wanted = (new URLSearchParams(location.search).get("site") || "").toUpperCase();
  const known = window.SITES.map((s) => s.code);
  if (known.includes(wanted)) return wanted;
  const configured = (window.AGENT_SITE || "SEA04").toUpperCase();
  return known.includes(configured) ? configured : known[0];
};
/** Fills a select with the sites and goes to the chosen site when it changes. */
window.mountSiteSelect = function (select, current) {
  select.innerHTML = window.SITES.map((s) => `<option value="${s.code}"${s.code === current ? " selected" : ""}>${s.code} · ${s.city}</option>`).join("");
  select.addEventListener("change", () => {
    const q = new URLSearchParams(location.search);
    q.set("site", select.value);
    location.search = q.toString();
  });
};
/** One-click prompts that name devices that exist at each site. */
window.SITE_CHIPS = {
  SEA04: [
    ["PSU failure (RMA path)", "sea04-r12-u18 won't POST, amber light on PSU2"],
    ["DIMM errors (spare path)", "rack 12 U6 is throwing uncorrectable ECC errors on DIMM B2"],
    ["GPU server down (page)", "sea04-r10-u10 GPU 3 fell off the bus, Xid 79"],
    ["IB spine optic (page)", "SEA04-R13-IBSPINE01 port 12 has low light levels and is flapping"],
  ],
  SJC01: [
    ["PSU failure (RMA path)", "sjc01-r07-u18 won't POST, amber light on PSU2"],
    ["DIMM errors (spare path)", "rack 6 U10 is throwing uncorrectable ECC errors on DIMM B2"],
    ["Fan failure (spare path)", "sjc01-r04-u28 fan 2 failed, thermal warning on the BMC"],
    ["Core optic (page)", "SJC01-R01-CORE01 uplink port 3 has low light levels and is flapping"],
  ],
  SFO02: [
    ["PSU failure (RMA path)", "sfo02-r06-u18 won't POST, amber light on PSU2"],
    ["DIMM errors (spare path)", "rack 8 U10 is throwing uncorrectable ECC errors on DIMM B2"],
    ["GPU server down (page)", "sfo02-r12-u30 GPU 3 fell off the bus, Xid 79"],
    ["IB spine optic (page)", "SFO02-R01-IBSPINE01 port 12 has low light levels and is flapping"],
  ],
};
