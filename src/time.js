'use strict';

const UNITS = {
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  h: 3600,
  hr: 3600,
  hrs: 3600,
  hour: 3600,
  hours: 3600,
};

function parseDuration(input) {
  if (input === undefined || input === null) return null;
  const raw = String(input).trim().toLowerCase().replace(/\s+/g, '');
  if (!raw) return null;

  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.round(parseFloat(raw) * 60);

  const compound = raw.match(/^(\d+(?:\.\d+)?)h(\d+(?:\.\d+)?)m?$/);
  if (compound) {
    return Math.round((parseFloat(compound[1]) * 3600) + (parseFloat(compound[2]) * 60));
  }

  const single = raw.match(/^(\d+(?:\.\d+)?)([a-z]+)$/);
  if (single) {
    const factor = UNITS[single[2]];
    if (!factor) throw new Error(`unknown time unit: ${single[2]}`);
    return Math.round(parseFloat(single[1]) * factor);
  }

  throw new Error('use a duration like 3m, 90s, 1h, 1h30m, or 10hrs');
}

function formatDuration(seconds) {
  seconds = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h) return `${h}h ${m}m ${s}s`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

function todayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function midnightTimestamp(date = new Date()) {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return Math.floor(copy.getTime() / 1000);
}

module.exports = { parseDuration, formatDuration, todayKey, midnightTimestamp };
