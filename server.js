// ══════════════════════════════════════════════════════
//  ПРОРЫВ — Backend Server
//  Node.js + Express
//  Интеграции: Telegram Bot API + YouTube Data API v3
// ══════════════════════════════════════════════════════

require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const crypto  = require('crypto');

const app = express();
app.use(express.json());
app.use(cors({ origin: process.env.FRONTEND_URL || '*' }));

// ── CONFIG ──────────────────────────────────────────────
const TG_BOT_TOKEN   = process.env.TG_BOT_TOKEN;
const TG_GROUP_ID    = process.env.TG_GROUP_ID;
const YT_API_KEY     = process.env.YT_API_KEY;
const YT_CHANNEL_ID  = process.env.YT_CHANNEL_ID || 'UCySV3OfW8V83ISTu-8IfVNQ'; // ПРОРЫВ канал
const ADMIN_IDS      = (process.env.ADMIN_IDS || '').split(',').map(Number);

// ── IN-MEMORY DB (замените на реальную БД: Postgres/SQLite) ──
const db = {
  events: [
    { id:1, title:'Силовой марафон', date:'2025-05-12', time:'19:00', location:'CrossFit Arena', desc:'Интенсивная тренировка для всех уровней.', max:20, registered:[], tags:['Спорт'] },
    { id:2, title:'Стратегическая сессия', date:'2025-05-20', time:'18:00', location:'Коворкинг "Точка"', desc:'Личные стратегии на 3 месяца вперёд.', max:15, registered:[], tags:['Бизнес'] },
    { id:3, title:'Мастеркласс: публичные выступления', date:'2025-05-25', time:'17:00', location:'Конференц-зал Арена', desc:'Практические техники уверенного выступления.', max:25, registered:[], tags:['Развитие'] },
  ],
  announcements: [],
  residents_cache: { data: [], updatedAt: 0 },
  podcasts_cache:  { data: [], updatedAt: 0 },
};

let nextEventId = 4;

// ── HELPERS ────────────────────────────────────────────

// Верификация Telegram initData (безопасность)
function verifyTelegramData(initData) {
  if (!TG_BOT_TOKEN) return { ok: false };
  try {
    const params  = new URLSearchParams(initData);
    const hash    = params.get('hash');
    params.delete('hash');
    const sorted  = [...params.entries()].sort(([a],[b]) => a.localeCompare(b));
    const dataStr = sorted.map(([k,v]) => `${k}=${v}`).join('\n');
    const secret  = crypto.createHmac('sha256','WebAppData').update(TG_BOT_TOKEN).digest();
    const sig     = crypto.createHmac('sha256', secret).update(dataStr).digest('hex');
    if (sig !== hash) return { ok: false };
    const user = JSON.parse(params.get('user') || '{}');
    return { ok: true, user };
  } catch { return { ok: false }; }
}

function isAdmin(userId) {
  return ADMIN_IDS.includes(userId);
}

// Telegram Bot API fetch
async function tgApi(method, params = {}) {
  const url  = `https://api.telegram.org/bot${TG_BOT_TOKEN}/${method}`;
  const res  = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return res.json();
}

// YouTube Data API fetch
async function ytApi(endpoint, params = {}) {
  const qs  = new URLSearchParams({ key: YT_API_KEY, ...params }).toString();
  const res = await fetch(`https://www.googleapis.com/youtube/v3/${endpoint}?${qs}`);
  return res.json();
}

// ── MIDDLEWARE: Auth ────────────────────────────────────
function authMiddleware(req, res, next) {
  const initData = req.headers['x-telegram-init-data'];
  if (!initData) {
    // Dev-режим: если нет initData — пропускаем (убрать в продакшне!)
    if (process.env.NODE_ENV === 'development') {
      req.user = { id: ADMIN_IDS[0] || 0, first_name: 'Dev', username: 'dev' };
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const result = verifyTelegramData(initData);
  if (!result.ok) return res.status(403).json({ error: 'Invalid initData' });
  req.user = result.user;
  next();
}

function adminOnly(req, res, next) {
  if (!isAdmin(req.user.id)) return res.status(403).json({ error: 'Admin only' });
  next();
}

// ── ROUTES ─────────────────────────────────────────────

// Health check
app.get('/health', (_, res) => res.json({ ok: true, ts: Date.now() }));

// ── Auth: проверить кто пользователь ──
app.post('/api/auth', authMiddleware, (req, res) => {
  res.json({
    user:    req.user,
    isAdmin: isAdmin(req.user.id),
  });
});

// ── RESIDENTS: получить список из Telegram группы ──
app.get('/api/residents', authMiddleware, async (req, res) => {
  const CACHE_TTL = 5 * 60 * 1000; // 5 минут
  const now = Date.now();

  if (db.residents_cache.data.length && now - db.residents_cache.updatedAt < CACHE_TTL) {
    return res.json({ residents: db.residents_cache.data, cached: true });
  }

  try {
    // Telegram не отдаёт полный список участников обычным методом.
    // Используем getChatAdministrators + getChat для получения данных.
    // Для полного списка участников нужно вести свою БД (пользователи регистрируются через бота).
    
    const admins = await tgApi('getChatAdministrators', { chat_id: TG_GROUP_ID });
    const chat   = await tgApi('getChat', { chat_id: TG_GROUP_ID });
    
    // Форматируем как резидентов (администраторы + участники из БД)
    const residents = (admins.result || []).map(member => ({
      id:         member.user.id,
      firstName:  member.user.first_name,
      lastName:   member.user.last_name || '',
      username:   member.user.username || '',
      photo:      null, // Telegram не отдаёт фото через getChat members напрямую
      role:       member.status === 'creator' ? 'sergeant' : member.status === 'administrator' ? 'sergeant' : 'regular',
      isBot:      member.user.is_bot,
      eventsCount: Math.floor(Math.random() * 20), // Из вашей БД
    })).filter(r => !r.isBot);

    db.residents_cache = { data: residents, updatedAt: now };
    res.json({ residents, total: chat.result?.member_count || residents.length });

  } catch (err) {
    console.error('Residents fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch residents', details: err.message });
  }
});

// ── PODCASTS: получить видео с YouTube канала ──
app.get('/api/podcasts', authMiddleware, async (req, res) => {
  const CACHE_TTL = 30 * 60 * 1000; // 30 минут
  const now = Date.now();

  if (db.podcasts_cache.data.length && now - db.podcasts_cache.updatedAt < CACHE_TTL) {
    return res.json({ podcasts: db.podcasts_cache.data, cached: true });
  }

  // ── Метод 1: YouTube Data API v3 (нужен YT_API_KEY) ──
  if (YT_API_KEY) {
    try {
      const searchRes = await ytApi('search', {
        channelId:  YT_CHANNEL_ID,
        part:       'snippet',
        order:      'date',
        type:       'video',
        maxResults: 20,
      });

      const podcasts = (searchRes.items || []).map(item => ({
        id:          item.id.videoId,
        title:       item.snippet.title,
        description: item.snippet.description,
        thumbnail:   item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url,
        publishedAt: item.snippet.publishedAt,
        url:         `https://www.youtube.com/watch?v=${item.id.videoId}`,
      }));

      // Получаем duration и viewCount
      if (podcasts.length > 0) {
        const ids = podcasts.map(p => p.id).join(',');
        const statsRes = await ytApi('videos', { id: ids, part: 'contentDetails,statistics' });
        const statsMap = {};
        (statsRes.items || []).forEach(item => {
          statsMap[item.id] = {
            duration:  parseDuration(item.contentDetails.duration),
            viewCount: parseInt(item.statistics.viewCount || 0),
          };
        });
        podcasts.forEach(p => { const s = statsMap[p.id]||{}; p.duration=s.duration||'—'; p.viewCount=s.viewCount||0; });
      }

      db.podcasts_cache = { data: podcasts, updatedAt: now };
      return res.json({ podcasts, source: 'youtube_api' });

    } catch (err) {
      console.warn('YouTube API failed, falling back to RSS:', err.message);
    }
  }

  // ── Метод 2: RSS фид (без API-ключа) ──
  try {
    const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${YT_CHANNEL_ID}`;
    const rssRes = await fetch(rssUrl);
    const rssText = await rssRes.text();

    // Парсим XML вручную (без библиотек)
    const entries = rssText.match(/<entry>([\s\S]*?)<\/entry>/g) || [];
    const podcasts = entries.slice(0, 20).map(entry => {
      const getId    = s => (s.match(/<yt:videoId>(.*?)<\/yt:videoId>/) || [])[1] || '';
      const getTitle = s => (s.match(/<title>(.*?)<\/title>/)           || [])[1] || '';
      const getDate  = s => (s.match(/<published>(.*?)<\/published>/)   || [])[1] || '';
      const getThumb = s => (s.match(/url="(https:\/\/i[^"]+)"/)        || [])[1] || '';

      const videoId = getId(entry);
      return {
        id:          videoId,
        title:       getTitle(entry).replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&#39;/g,"'").replace(/&quot;/g,'"'),
        description: '',
        thumbnail:   getThumb(entry) || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
        publishedAt: getDate(entry),
        url:         `https://www.youtube.com/watch?v=${videoId}`,
        duration:    '—',
        viewCount:   0,
      };
    }).filter(p => p.id);

    db.podcasts_cache = { data: podcasts, updatedAt: now };
    return res.json({ podcasts, source: 'rss' });

  } catch (err) {
    console.error('RSS fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch podcasts', details: err.message });
  }
});

// Парсинг ISO 8601 duration (PT1H23M45S → "1:23:45")
function parseDuration(iso) {
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!m) return '—';
  const h = parseInt(m[1]||0), min = parseInt(m[2]||0), s = parseInt(m[3]||0);
  if (h > 0) return `${h}:${String(min).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  return `${min}:${String(s).padStart(2,'0')}`;
}

// ── EVENTS: список ──
app.get('/api/events', authMiddleware, (req, res) => {
  const userId = req.user.id;
  const events = db.events.map(e => ({
    ...e,
    registeredCount: e.registered.length,
    isMine: e.registered.includes(userId),
    registered: undefined, // не отдаём массив ID публично
  }));
  res.json({ events });
});

// ── EVENTS: создать (admin) ──
app.post('/api/events', authMiddleware, adminOnly, (req, res) => {
  const { title, date, time, location, desc, max, tags } = req.body;
  if (!title || !date) return res.status(400).json({ error: 'title and date required' });
  const event = {
    id: nextEventId++,
    title, date, time: time || '18:00',
    location: location || '', desc: desc || '',
    max: max || 20, tags: tags || [],
    registered: [],
    createdAt: new Date().toISOString(),
  };
  db.events.push(event);
  res.json({ event: { ...event, registeredCount: 0, isMine: false, registered: undefined } });
});

// ── EVENTS: записаться / отписаться ──
app.post('/api/events/:id/register', authMiddleware, (req, res) => {
  const event = db.events.find(e => e.id === parseInt(req.params.id));
  if (!event) return res.status(404).json({ error: 'Event not found' });
  
  const userId = req.user.id;
  const idx    = event.registered.indexOf(userId);

  if (idx === -1) {
    if (event.registered.length >= event.max) return res.status(409).json({ error: 'Event is full' });
    event.registered.push(userId);
    
    // Уведомить через бота
    if (TG_BOT_TOKEN) {
      tgApi('sendMessage', {
        chat_id:    userId,
        text:       `✅ Вы записаны на ивент *${event.title}*\n📅 ${event.date} ${event.time}\n📍 ${event.location}`,
        parse_mode: 'Markdown',
      }).catch(console.error);
    }
    
    res.json({ registered: true, count: event.registered.length });
  } else {
    event.registered.splice(idx, 1);
    res.json({ registered: false, count: event.registered.length });
  }
});

// ── EVENTS: список участников (admin) ──
app.get('/api/events/:id/attendees', authMiddleware, adminOnly, async (req, res) => {
  const event = db.events.find(e => e.id === parseInt(req.params.id));
  if (!event) return res.status(404).json({ error: 'Not found' });

  // Получаем профили через getChatMember для каждого user_id
  const attendees = await Promise.all(
    event.registered.map(async uid => {
      try {
        const r = await tgApi('getChatMember', { chat_id: TG_GROUP_ID, user_id: uid });
        const u = r.result?.user || {};
        return { id: uid, name: [u.first_name, u.last_name].filter(Boolean).join(' '), username: u.username };
      } catch { return { id: uid, name: `User ${uid}`, username: '' }; }
    })
  );

  res.json({ attendees, total: attendees.length });
});

// ── ANNOUNCE: отправить в группу/канал (admin) ──
app.post('/api/announce', authMiddleware, adminOnly, async (req, res) => {
  const { title, text, targets, eventId } = req.body;
  if (!title || !text) return res.status(400).json({ error: 'title and text required' });
  
  const TG_CHANNEL_ID = process.env.TG_CHANNEL_ID; // ID канала анонсов
  const message = `📢 *${title}*\n\n${text}`;
  const results = [];

  if (targets?.includes('group') && TG_GROUP_ID) {
    const r = await tgApi('sendMessage', { chat_id: TG_GROUP_ID, text: message, parse_mode: 'Markdown' });
    results.push({ target: 'group', ok: r.ok });
  }

  if (targets?.includes('channel') && TG_CHANNEL_ID) {
    const r = await tgApi('sendMessage', { chat_id: TG_CHANNEL_ID, text: message, parse_mode: 'Markdown' });
    results.push({ target: 'channel', ok: r.ok });
  }

  db.announcements.push({ title, text, targets, eventId, sentAt: new Date().toISOString(), results });
  res.json({ ok: true, results });
});

// ── ANALYTICS (admin) ──
app.get('/api/analytics', authMiddleware, adminOnly, (req, res) => {
  const events = db.events;
  const byEvent = events.map(e => ({
    id:        e.id,
    title:     e.title,
    date:      e.date,
    total:     e.max,
    registered: e.registered.length,
    fillRate:  Math.round(e.registered.length / e.max * 100),
  }));

  res.json({
    totalEvents:    events.length,
    totalResidents: db.residents_cache.data.length,
    avgFillRate:    Math.round(byEvent.reduce((a,e) => a + e.fillRate, 0) / (byEvent.length || 1)),
    byEvent,
  });
});

// ── START ──────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`\n🚀 ПРОРЫВ Backend запущен на порту ${PORT}`);
  console.log(`   NODE_ENV:       ${process.env.NODE_ENV || 'production'}`);
  console.log(`   TG Bot Token:   ${TG_BOT_TOKEN ? '✓ задан' : '✗ НЕ ЗАДАН'}`);
  console.log(`   TG Group ID:    ${TG_GROUP_ID  ? '✓ задан' : '✗ НЕ ЗАДАН'}`);
  console.log(`   YT API Key:     ${YT_API_KEY   ? '✓ задан' : '✗ НЕ ЗАДАН'}`);
  console.log(`   YT Channel ID:  ${YT_CHANNEL_ID? '✓ задан' : '✗ НЕ ЗАДАН'}`);
  console.log(`   Admins:         ${ADMIN_IDS.filter(Boolean).join(', ') || '—'}\n`);
});
