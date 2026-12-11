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
