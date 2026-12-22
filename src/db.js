import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS libraries (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL, last_scan INTEGER
);
-- media servers (Jellyfin / Emby) whose libraries are read through their API; the key stays on the server
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'jellyfin', name TEXT, url TEXT NOT NULL UNIQUE, token TEXT, user_id TEXT, salt TEXT
);
-- music videos queued for download from IMVDb (optional feature; see src/imvdb.js)
CREATE TABLE IF NOT EXISTS mv_jobs (
  id INTEGER PRIMARY KEY, imvdb_id TEXT NOT NULL UNIQUE, artist TEXT NOT NULL, title TEXT, year INTEGER,
  status TEXT NOT NULL DEFAULT 'queued', error TEXT, file TEXT, created INTEGER, updated INTEGER, force INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS shows (
  id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  path TEXT NOT NULL UNIQUE, title TEXT, plot TEXT, year INTEGER, rating REAL, mpaa TEXT,
  studios TEXT DEFAULT '[]', genres TEXT DEFAULT '[]', poster TEXT
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  show_id INTEGER REFERENCES shows(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, path TEXT NOT NULL UNIQUE, title TEXT, plot TEXT, year INTEGER,
  season INTEGER, episode INTEGER, aired TEXT, rating REAL, mpaa TEXT,
  runtime REAL DEFAULT 0, probed INTEGER DEFAULT 0,
  studios TEXT DEFAULT '[]', genres TEXT DEFAULT '[]', actors TEXT DEFAULT '[]',
  poster TEXT, mtime REAL, size REAL, nfo_mtime REAL, channel_id INTEGER, artist TEXT, album TEXT,
  probe_attempts INTEGER DEFAULT 0, probe_checked REAL -- how many ffprobes failed on this file and when the last one ran
);
CREATE TABLE IF NOT EXISTS live_streams (
  id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  name TEXT, url TEXT NOT NULL, grp TEXT, logo TEXT, tvg_id TEXT, src_kind TEXT DEFAULT 'hls',
  alive INTEGER, checked REAL, channel_id INTEGER, UNIQUE(library_id, url)
);
CREATE INDEX IF NOT EXISTS idx_items_channel ON items(channel_id);
CREATE INDEX IF NOT EXISTS idx_items_lib ON items(library_id);
CREATE INDEX IF NOT EXISTS idx_items_show ON items(show_id); -- deleting a show (cascade) and the channel planner look episodes up by show
CREATE INDEX IF NOT EXISTS idx_shows_lib ON shows(library_id);
CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  auto_name TEXT NOT NULL, name_override TEXT, number INTEGER, enabled INTEGER DEFAULT 1,
  item_count INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS channel_items (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  PRIMARY KEY (channel_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_ci_item ON channel_items(item_id);
CREATE TABLE IF NOT EXISTS ads (
  id INTEGER PRIMARY KEY, title TEXT, source TEXT UNIQUE, file TEXT,
  duration REAL DEFAULT 0, status TEXT DEFAULT 'pending', error TEXT, kind TEXT NOT NULL DEFAULT 'all',
  library_id INTEGER REFERENCES libraries(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS programmes (
  id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, start REAL NOT NULL, end REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_prog ON programmes(channel_id, start);
CREATE TABLE IF NOT EXISTS blocks (
  id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  programme_id INTEGER REFERENCES programmes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, item_id INTEGER REFERENCES items(id) ON DELETE CASCADE,
  ad_id INTEGER REFERENCES ads(id) ON DELETE CASCADE,
  in_point REAL NOT NULL DEFAULT 0, start REAL NOT NULL, end REAL NOT NULL, promo_id INTEGER
);
CREATE TABLE IF NOT EXISTS promos (
  id INTEGER PRIMARY KEY, segments TEXT NOT NULL, est REAL
);
CREATE INDEX IF NOT EXISTS idx_blocks ON blocks(channel_id, start);
CREATE INDEX IF NOT EXISTS idx_blocks_prog ON blocks(programme_id);
CREATE INDEX IF NOT EXISTS idx_blocks_ad ON blocks(ad_id);
CREATE INDEX IF NOT EXISTS idx_blocks_item ON blocks(item_id);
CREATE INDEX IF NOT EXISTS idx_prog_item ON programmes(item_id);
`;

export function openDb(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'wbtv.db'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

function migrate(db) {
  // older DBs: libraries.type had a CHECK that only allowed movies/tv/ads
  const lib = db.prepare("SELECT sql FROM sqlite_master WHERE name='libraries'").get();
  if (lib?.sql.includes('CHECK')) {
    db.exec('PRAGMA foreign_keys=OFF; BEGIN;');
    db.exec(`CREATE TABLE libraries_new (id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, type TEXT NOT NULL, last_scan INTEGER);
      INSERT INTO libraries_new SELECT id,name,path,type,last_scan FROM libraries; DROP TABLE libraries; ALTER TABLE libraries_new RENAME TO libraries;`);
    db.exec('COMMIT; PRAGMA foreign_keys=ON;');
  }
  // older DBs: music/radio metadata on items
  const icols = db.prepare('PRAGMA table_info(items)').all().map((c) => c.name);
  if (!icols.includes('artist')) db.exec('ALTER TABLE items ADD COLUMN artist TEXT');
  if (!icols.includes('album')) db.exec('ALTER TABLE items ADD COLUMN album TEXT');
  // older DBs: a file ffprobe could not read, and when it was last tried -- so one failure is a retry, not a verdict
  if (!icols.includes('probe_attempts')) db.exec('ALTER TABLE items ADD COLUMN probe_attempts INTEGER DEFAULT 0');
  if (!icols.includes('probe_checked')) db.exec('ALTER TABLE items ADD COLUMN probe_checked REAL');
  // older DBs: blocks.promo_id (announcement slots)
  if (!db.prepare('PRAGMA table_info(blocks)').all().some((c) => c.name === 'promo_id')) db.exec('ALTER TABLE blocks ADD COLUMN promo_id INTEGER');
  if (!db.prepare('PRAGMA table_info(channels)').all().some((c) => c.name === 'grp')) db.exec('ALTER TABLE channels ADD COLUMN grp TEXT'); // the channel group its programmes come from (a chip in the guide)
  // libraries can be given a channel group (libraries sharing one merge into a channel) and a mode: inferred | single | both
  const lcols = db.prepare('PRAGMA table_info(libraries)').all().map((c) => c.name);
  if (!lcols.includes('channel_group')) db.exec('ALTER TABLE libraries ADD COLUMN channel_group TEXT');
  if (!lcols.includes('group_mode')) db.exec("ALTER TABLE libraries ADD COLUMN group_mode TEXT NOT NULL DEFAULT 'inferred'");
  if (!db.prepare('PRAGMA table_info(mv_jobs)').all().some((c) => c.name === 'force')) db.exec('ALTER TABLE mv_jobs ADD COLUMN force INTEGER NOT NULL DEFAULT 0');
  if (!db.prepare('PRAGMA table_info(sources)').all().some((c) => c.name === 'salt')) db.exec('ALTER TABLE sources ADD COLUMN salt TEXT');
  // older DBs: ads.kind
  if (!db.prepare('PRAGMA table_info(ads)').all().some((c) => c.name === 'kind')) {
    db.exec("ALTER TABLE ads ADD COLUMN kind TEXT NOT NULL DEFAULT 'all'");
  }
}

export const tx = (db, fn) => {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
};

const DEFAULTS = {
  autoDaypart: true,       // lean towards what suits the time of day (kids after school, horror late, cartoons on Saturday morning)
  eraAds: true,            // prefer adverts from the same era as the programme (needs a year in the ad's title or folder name)
  radioStyle: 'classic',   // how a radio station looks: classic (waveform) | blur (the cover blurred behind everything) | bars (a frequency-bar visualizer)
  lyrics: true,            // show lyrics (.lrc / .srt / .txt beside the file, or in its tags) on music radio
  language: 'eng',         // preferred language: its audio track is used, and its subtitles are burned in when a file has no audio in it
  subtitleMode: 'foreign', // off | foreign (only when there is no audio in your language, plus forced subtitles) | always
  channelBug: true,        // small channel logo (or name) in the corner of programmes
  identsEnabled: false,    // a short generated station ident before each programme
  signOffEnabled: false,   // "closedown": a test card overnight, like old TV
  signOffFrom: '03:00',
  signOffTo: '05:00',
  streamHeight: Number(process.env.WBTV_HEIGHT || 720), // 480 | 576 | 720: lower = much less CPU per stream
  hwEncoder: 'auto',       // auto | none | vaapi | nvenc (verified with a test encode, falls back to the CPU)
  pauseBufferMinutes: 10,  // how far back you can rewind / how long you can pause live TV (0 = off)
  autoScan: true,          // rescan libraries periodically
  scanIntervalMinutes: 60,
  scanOnStartup: true,
  promosEnabled: true,     // "coming up next" announcements between programmes
  promoVoice: 'alan',
  promoCount: 3,           // how many upcoming programmes to mention
  promoMaxSeconds: 60,
  promoReadPlots: true,
  adsEnabled: false,
  alignMinutes: 5,        // programmes start on this grid when ads are on
  breakEveryMinutes: 20,  // roughly one mid-programme break per N minutes
  breakLengthMinutes: 3,
  fillGaps: true,         // fill the gap up to the next grid line with adverts
  minChannelMinutes: 30,  // a studio/genre needs this much content to become a channel
  tvGenreChannelsForAll: false, // also give every TV show a genre channel, not just studio-less ones
  movieStudioChannels: true,
  movieStudioMinFilms: 5,
  movieDecadeChannels: true,
};
// ---- settings are validated on the way in AND on the way out, so one bad value (a blank box, "0", NaN) can never reach the scheduler
const RANGES = {
  pauseBufferMinutes: [0, 30], scanIntervalMinutes: [5, 1440], promoCount: [1, 4], promoMaxSeconds: [15, 120], alignMinutes: [1, 60],
  breakEveryMinutes: [5, 180], breakLengthMinutes: [0.5, 15], minChannelMinutes: [0, 1000], movieStudioMinFilms: [1, 1000],
};
const ENUMS = { hwEncoder: ['auto', 'none', 'vaapi', 'nvenc'], streamHeight: [480, 576, 720], subtitleMode: ['off', 'foreign', 'always'], radioStyle: ['classic', 'blur', 'bars'], language: ['eng', 'fre', 'ger', 'spa', 'ita', 'jpn', 'kor', 'chi', 'rus', 'por', 'dut', 'wel'] };
const TIMES = new Set(['signOffFrom', 'signOffTo']);
/** The value to store/use for this setting, or undefined if what was given is not usable. */
export function fitSetting(key, v) {
  const d = DEFAULTS[key];
  if (typeof d === 'boolean') return v === true || v === 'true' || v === 1 ? true : v === false || v === 'false' || v === 0 ? false : undefined;
  if (typeof d === 'number') {
    if (v === null || v === '' || typeof v === 'boolean') return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) return undefined;
    if (ENUMS[key]) return ENUMS[key].includes(n) ? n : undefined;
    const r = RANGES[key];
    return r ? Math.min(r[1], Math.max(r[0], n)) : n;
  }
  if (typeof d === 'string') {
    if (typeof v !== 'string') return undefined;
    if (ENUMS[key] && !ENUMS[key].includes(v)) return undefined;
    if (TIMES.has(key) && !/^\d{1,2}:\d{2}$/.test(v)) return undefined;
    return v;
  }
  return v;
}
export function getSettings(db) {
  const out = { ...DEFAULTS };
  for (const r of db.prepare('SELECT key,value FROM settings').all()) {
    if (!(r.key in DEFAULTS)) continue;
    try { const v = fitSetting(r.key, JSON.parse(r.value)); if (v !== undefined) out[r.key] = v; } catch { /* ignore */ }
  }
  return out;
}
export function setSettings(db, patch) {
  const st = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULTS)) continue;
    const fit = fitSetting(k, v);
    if (fit !== undefined) st.run(k, JSON.stringify(fit)); // unusable values are ignored, the previous setting stays
  }
  return getSettings(db);
}
