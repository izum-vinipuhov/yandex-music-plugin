
/*
 * Yandex Music Provider — background worker (Plugin API v4).
 *
 * Session 9: authorization (token in secure storage, account/status).
 * Session 10: real provider handlers + streaming.
 *   - provider.register({ getHome, search, getAlbum, getArtist, getPlaylist,
 *       getHistory, getLibrary, getLyrics, resolveStream }).
 *   - Maps Yandex Music API responses → normalized provider DTO.
 *   - resolveStream: /tracks/{id}/download-info → pick bitrate →
 *       downloadInfoUrl(&format=json) → MD5-signed get-mp3 URL.
 */

(function () {
  var API = self.MusicPluginAPI;

  // ----- constants -----
  var SECURE_TOKEN = 'oauthToken';          // Yandex OAuth token (secure)
  var KEY_UID = 'accountUid';               // cached account uid
  var KEY_LOGIN = 'accountLogin';           // cached account login/display name
  var KEY_RECORD_HISTORY = 'recordHistory'; // bool: whether we send history to /play-audio
  var KEY_QUALITY = 'qualityPreference';    // 'low' | 'normal' | 'high' — selected quality level for stream/download

  // Quality levels for resolveStream/download. Maps to Yandex bitrate_in_kbps
  // — see yandex-music-api/yandex_music/download_info.py (DownloadInfo).
  // low=64 kbps, normal=192 kbps, high=320 kbps (the latter is usually available
  // only with an active Yandex Plus subscription). If the requested
  // codec=mp3 + exact bitrate is unavailable, pickDownloadInfo degrades to
  // the nearest available option and writes a warn (analogous to InvalidBitrateError
  // from yandex-music-api/yandex_music/exceptions.py).
  var QUALITY_LEVELS = ['low', 'normal', 'high'];
  var QUALITY_DEFAULT = 'high';
  var QUALITY_BITRATE = { low: 64, normal: 192, high: 320 };

  var API_BASE = 'https://api.music.yandex.net';
  var FETCH_TIMEOUT_MS = 20000;
  var SOURCE = 'yandex';
  // Client identifier for /play-audio (`from` field). IMPORTANT: Yandex
  // validates this value against a whitelist of known clients. Arbitrary
  // values (e.g. 'izum-music-app') get HTTP 200 + result='ok',
  // but the /music-history entry is NOT created (silently ignored). We use
  // the same string the reference yandex-music-api (request_base.py default)
  // and the official Desktop app send — it reliably passes validation.
  var PLAY_FROM = 'desktop_win-home-playlist_of_the_day-playlist-default';

  // OAuth Device Flow (same as yandex-music-api: device_auth). Public
  // client_id/secret from the official Yandex.Music mobile app —
  // allows getting a token without manually extracting access_token from a URL.
  var OAUTH_BASE = 'https://oauth.yandex.ru';
  var OAUTH_CLIENT_ID = '23cabbbdc6cd418abb4b39c32c41195d';
  var OAUTH_CLIENT_SECRET = '53bc75238f0c4d08a118e51fe9203300';
  // Total time to wait for user confirmation (polling limit).
  var DEVICE_AUTH_MAX_MS = 10 * 60 * 1000;

  // Salt used by Yandex to sign get-mp3 download URLs.
  var STREAM_SALT = 'XGRlBW9FXlekgbPrRHuSiA';
  // Signed mp3 URLs are short-lived; treat them as valid for ~50 minutes.
  var STREAM_TTL_MS = 50 * 60 * 1000;
  // User-Agent for Yandex CDN requests (get-mp3). Previously the host
  // set this in the shared HTTP client, but after Session 1 (PLUG_FIX_PLAN.md) the host
  // became provider-agnostic and no longer forces a Yandex-specific UA on
  // upstream requests. So the plugin must pass its own UA in
  // ProviderStreamInfo.headers — otherwise Yandex CDN/Antirobot may return 403.
  // The value matches the UA from ymHeaders() (reference yandex-music-api
  // request_base.py). Sent ONLY to the native stream proxy
  // (via info.headers), not to webview <audio> (headers are
  // architecturally ignored there).
  var STREAM_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Yandex-Music-API';
  // Max items to hydrate per library/history request (keeps payloads sane).
  var HYDRATE_LIMIT = 50;

  // ===================================================================
  // MD5 (compact, dependency-free) — needed to sign get-mp3 download URLs.
  // Web Crypto does not expose MD5, so we ship a small implementation.
  // ===================================================================
  function md5(str) {
    function rl(n, c) { return (n << c) | (n >>> (32 - c)); }
    function au(x, y) {
      var l = (x & 0xffff) + (y & 0xffff);
      var m = (x >> 16) + (y >> 16) + (l >> 16);
      return (m << 16) | (l & 0xffff);
    }
    function cmn(q, a, b, x, s, t) { return au(rl(au(au(a, q), au(x, t)), s), b); }
    function ff(a, b, c, d, x, s, t) { return cmn((b & c) | (~b & d), a, b, x, s, t); }
    function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & ~d), a, b, x, s, t); }
    function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
    function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | ~d), a, b, x, s, t); }
    function toBlocks(s) {
      var n = s.length, blks = [], i;
      for (i = 0; i < (n + 8 >> 6) + 1; i++) blks[i] = 0;
      for (i = 0; i < n; i++) blks[i >> 2] |= s.charCodeAt(i) << ((i % 4) * 8);
      blks[i >> 2] |= 0x80 << ((i % 4) * 8);
      blks[(n + 8 >> 6) * 16 + 14] = n * 8;
      return blks;
    }
    function toHex(n) {
      var s = '', j;
      for (j = 0; j < 4; j++) {
        s += ((n >> (j * 8 + 4)) & 0x0f).toString(16) + ((n >> (j * 8)) & 0x0f).toString(16);
      }
      return s;
    }
    function utf8(s) { return unescape(encodeURIComponent(s)); }

    var x = toBlocks(utf8(str));
    var a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    for (var i = 0; i < x.length; i += 16) {
      var oa = a, ob = b, oc = c, od = d;
      a = ff(a, b, c, d, x[i], 7, -680876936); d = ff(d, a, b, c, x[i + 1], 12, -389564586);
      c = ff(c, d, a, b, x[i + 2], 17, 606105819); b = ff(b, c, d, a, x[i + 3], 22, -1044525330);
      a = ff(a, b, c, d, x[i + 4], 7, -176418897); d = ff(d, a, b, c, x[i + 5], 12, 1200080426);
      c = ff(c, d, a, b, x[i + 6], 17, -1473231341); b = ff(b, c, d, a, x[i + 7], 22, -45705983);
      a = ff(a, b, c, d, x[i + 8], 7, 1770035416); d = ff(d, a, b, c, x[i + 9], 12, -1958414417);
      c = ff(c, d, a, b, x[i + 10], 17, -42063); b = ff(b, c, d, a, x[i + 11], 22, -1990404162);
      a = ff(a, b, c, d, x[i + 12], 7, 1804603682); d = ff(d, a, b, c, x[i + 13], 12, -40341101);
      c = ff(c, d, a, b, x[i + 14], 17, -1502002290); b = ff(b, c, d, a, x[i + 15], 22, 1236535329);
      a = gg(a, b, c, d, x[i + 1], 5, -165796510); d = gg(d, a, b, c, x[i + 6], 9, -1069501632);
      c = gg(c, d, a, b, x[i + 11], 14, 643717713); b = gg(b, c, d, a, x[i], 20, -373897302);
      a = gg(a, b, c, d, x[i + 5], 5, -701558691); d = gg(d, a, b, c, x[i + 10], 9, 38016083);
      c = gg(c, d, a, b, x[i + 15], 14, -660478335); b = gg(b, c, d, a, x[i + 4], 20, -405537848);
      a = gg(a, b, c, d, x[i + 9], 5, 568446438); d = gg(d, a, b, c, x[i + 14], 9, -1019803690);
      c = gg(c, d, a, b, x[i + 3], 14, -187363961); b = gg(b, c, d, a, x[i + 8], 20, 1163531501);
      a = gg(a, b, c, d, x[i + 13], 5, -1444681467); d = gg(d, a, b, c, x[i + 2], 9, -51403784);
      c = gg(c, d, a, b, x[i + 7], 14, 1735328473); b = gg(b, c, d, a, x[i + 12], 20, -1926607734);
      a = hh(a, b, c, d, x[i + 5], 4, -378558); d = hh(d, a, b, c, x[i + 8], 11, -2022574463);
      c = hh(c, d, a, b, x[i + 11], 16, 1839030562); b = hh(b, c, d, a, x[i + 14], 23, -35309556);
      a = hh(a, b, c, d, x[i + 1], 4, -1530992060); d = hh(d, a, b, c, x[i + 4], 11, 1272893353);
      c = hh(c, d, a, b, x[i + 7], 16, -155497632); b = hh(b, c, d, a, x[i + 10], 23, -1094730640);
      a = hh(a, b, c, d, x[i + 13], 4, 681279174); d = hh(d, a, b, c, x[i], 11, -358537222);
      c = hh(c, d, a, b, x[i + 3], 16, -722521979); b = hh(b, c, d, a, x[i + 6], 23, 76029189);
      a = hh(a, b, c, d, x[i + 9], 4, -640364487); d = hh(d, a, b, c, x[i + 12], 11, -421815835);
      c = hh(c, d, a, b, x[i + 15], 16, 530742520); b = hh(b, c, d, a, x[i + 2], 23, -995338651);
      a = ii(a, b, c, d, x[i], 6, -198630844); d = ii(d, a, b, c, x[i + 7], 10, 1126891415);
      c = ii(c, d, a, b, x[i + 14], 15, -1416354905); b = ii(b, c, d, a, x[i + 5], 21, -57434055);
      a = ii(a, b, c, d, x[i + 12], 6, 1700485571); d = ii(d, a, b, c, x[i + 3], 10, -1894986606);
      c = ii(c, d, a, b, x[i + 10], 15, -1051523); b = ii(b, c, d, a, x[i + 1], 21, -2054922799);
      a = ii(a, b, c, d, x[i + 8], 6, 1873313359); d = ii(d, a, b, c, x[i + 15], 10, -30611744);
      c = ii(c, d, a, b, x[i + 6], 15, -1560198380); b = ii(b, c, d, a, x[i + 13], 21, 1309151649);
      a = ii(a, b, c, d, x[i + 4], 6, -145523070); d = ii(d, a, b, c, x[i + 11], 10, -1120210379);
      c = ii(c, d, a, b, x[i + 2], 15, 718787259); b = ii(b, c, d, a, x[i + 9], 21, -343485551);
      a = au(a, oa); b = au(b, ob); c = au(c, oc); d = au(d, od);
    }
    return toHex(a) + toHex(b) + toHex(c) + toHex(d);
  }

  // ----- i18n -----
  function t(key, params) {
    try { return API.i18n.t(key, params); } catch (e) { return key; }
  }

  // ----- token cache (avoid re-reading secure storage on every call) -----
  var tokenCache = null;        // string token, '' = explicitly empty, null = unknown
  var statusCache = null;       // last successful account/status payload

  // ----- record-history flag (controlled by checkbox in plugin view) -----
  // null = not yet loaded from storage; true/false = current value.
  // History recording is ON by default (as in Yandex's official client).
  var recordHistoryCache = null;
  function loadRecordHistory() {
    if (recordHistoryCache !== null) return Promise.resolve(recordHistoryCache);
    return API.storage.get(KEY_RECORD_HISTORY, true).then(function (v) {
      recordHistoryCache = !(v === false || v === 'false' || v === 0 || v === '0');
      return recordHistoryCache;
    }, function () { recordHistoryCache = true; return recordHistoryCache; });
  }
  function setRecordHistory(enabled) {
    recordHistoryCache = !!enabled;
    return API.storage.set(KEY_RECORD_HISTORY, recordHistoryCache)
      .then(function () { return { recordHistory: recordHistoryCache }; });
  }
  function getRecordHistoryState() {
    return loadRecordHistory().then(function (v) { return { recordHistory: v }; });
  }
  // Warm the cache immediately so the first play-audio doesn't block on storage.
  loadRecordHistory();

  // ----- quality preference (controlled by dropdown in plugin view) -----
  // null = not yet loaded from storage; otherwise one of QUALITY_LEVELS.
  // Default is 'high' — for non-Plus accounts pickDownloadInfo will
  // degrade to the available bitrate (usually 192 kbps).
  var qualityCache = null;
  function loadQuality() {
    if (qualityCache !== null) return Promise.resolve(qualityCache);
    return API.storage.get(KEY_QUALITY, QUALITY_DEFAULT).then(function (v) {
      qualityCache = (QUALITY_LEVELS.indexOf(v) >= 0) ? v : QUALITY_DEFAULT;
      return qualityCache;
    }, function () { qualityCache = QUALITY_DEFAULT; return qualityCache; });
  }
  function setQualityPref(level) {
    var lvl = (QUALITY_LEVELS.indexOf(level) >= 0) ? level : QUALITY_DEFAULT;
    qualityCache = lvl;
    // Invalidate stream cache — old URLs were for a different bitrate.
    streamCache = {};
    return API.storage.set(KEY_QUALITY, lvl)
      .then(function () { return { quality: lvl }; });
  }
  function getQualityState() {
    return loadQuality().then(function (v) {
      return { quality: v, available: QUALITY_LEVELS.slice() };
    });
  }
  // Warm the cache immediately so the first resolveStream doesn't block on storage.
  loadQuality();

  // ===================================================================
  // SHARE_TRACK_PLAN Session 13 — Plugin API v23 — capability for choosing
  // share mode on the plugin side. The host (`useShare().shareTrack`)
  // calls `provider.getShareMode()` and
  // delegates to one of three paths: link / file / file_with_link.
  //
  // IMPORTANT: all these variables and functions MUST be in module scope
  // (inside the main IIFE but NOT inside registerProvider), so that:
  //   - onMessage handler (module-scope) can call setShareModePref/getShareModeState;
  //   - boot() can call loadShareMode() before registerProvider();
  //   - shareModeCache persists between registerProvider calls
  //     (it's called multiple times — in eagerAuthWarmup and in boot).
  // ===================================================================
  var SHARE_MODE_KEY = 'shareMode';
  var SHARE_MODE_DEFAULT = 'link';
  var SHARE_MODE_VALUES = ['link', 'file', 'file_with_link'];
  var shareModeCache = SHARE_MODE_DEFAULT;

  function normalizeShareMode(v) {
    return SHARE_MODE_VALUES.indexOf(String(v)) >= 0 ? String(v) : SHARE_MODE_DEFAULT;
  }

  function loadShareMode() {
    return API.storage.get(SHARE_MODE_KEY, SHARE_MODE_DEFAULT).then(function (v) {
      shareModeCache = normalizeShareMode(v);
      try { console.log('[YandexMusic] loadShareMode: cache=' + shareModeCache); } catch (e) {}
      return shareModeCache;
    }, function () {
      shareModeCache = SHARE_MODE_DEFAULT;
      return shareModeCache;
    });
  }

  function setShareModePref(mode) {
    var normalized = normalizeShareMode(mode);
    shareModeCache = normalized;
    try { console.log('[YandexMusic] setShareModePref →', normalized); } catch (e) {}
    return API.storage.set(SHARE_MODE_KEY, normalized).then(function () {
      try { console.log('[YandexMusic] setShareModePref: storage.set OK', normalized); } catch (e) {}
      return { value: normalized };
    }, function (e) {
      try { console.warn('[YandexMusic] setShareModePref: storage.set FAILED', String((e && e.message) || e)); } catch (e2) {}
      throw e;
    });
  }

  function getShareModeState() {
    return Promise.resolve({ value: shareModeCache });
  }

  // The host calls this via `pluginRuntime.callPluginHostRpc(id, 'provider.getShareMode')`.
  // Returns from cache synchronously — no network/DB wait.
  function getShareMode() {
    return Promise.resolve(shareModeCache);
  }

  // Warm the cache immediately so the first getShareMode doesn't block on storage.
  loadShareMode();

  // ----- eager token warmup -----
  // IMPORTANT: tokenCache defaults to null, and the first getAuthState() from view
  // has to wait synchronously for storage.secure.get. If the view sends a
  // request before the worker subscribes to messaging.onMessage (or immediately
  // after the view reopens while the worker is still "warming up"), call('getAuthState')
  // may time out -> view shows the login screen even though a token exists.
  // We warm tokenCache + statusCache from persisted KEY_UID/KEY_LOGIN right
  // after the worker starts, so getAuthState always responds instantly and
  // correctly reflects the logged-in state when re-entering the plugin.
  (function eagerAuthWarmup() {
    try {
      loadToken().then(function (tok) {
        if (!tok) return;
        // Restore minimal statusCache from persistent storage,
        // so getAuthState can return displayName/uid before the first
        // successful refreshStatus (important when re-entering plugin view).
        Promise.all([
          API.storage.get(KEY_UID, ''),
          API.storage.get(KEY_LOGIN, '')
        ]).then(function (r) {
          var uid = r[0] || '';
          var login = r[1] || '';
          if (uid || login) {
            statusCache = {
              uid: uid,
              displayName: login || uid,
              hasSubscription: null  // will be updated after refreshStatus
            };
          }
          // Register the provider immediately — this covers the case when
          // HomePage already rendered by the time the worker finished
          // background initialization, and tags/tracks need an active provider.
          try { registerProvider(); } catch (e) {}
        }, function () {});
      }, function () {});
    } catch (e) { console.error('[ya-bg] eagerAuthWarmup failed:', e); }
  })();

  // ----- track context cache (for /play-audio: needs album-id + duration) -----
  // Populated in trackToDto. Map externalId → { albumId, durationSec }.
  var trackContextCache = Object.create(null);
  // Play-audio deduplication: only blocks identical repeats within
  // the same play session (by play-id), not any start/end on the track. This is important
  // because resolveStream may be called multiple times (prefetch + click),
  // and we must not lose the "start" if the first call happened before uid was loaded.
  var PLAY_AUDIO_DEDUP_MS = 1500;
  var playAudioLastSent = Object.create(null);
  // play-id (UUID-like) for one play session of a track.
  function uuidLike() {
    function h() { return Math.floor((1 + Math.random()) * 0x10000).toString(16).slice(1); }
    return h() + h() + '-' + h() + '-' + h() + '-' + h() + '-' + h() + h() + h();
  }
  var currentPlayId = Object.create(null);

  // Delayed play-audio "end" to ensure /music-history records the listen.
  // Map externalId → timeoutId. If start is sent again (resolveStream
  // called again) the timer is recreated.
  // 35 second delay: Yandex requires >= 30 seconds of listening to record
  // history; we add a small buffer.
  var PLAY_END_DELAY_MS = 35 * 1000;
  var pendingEndTimers = Object.create(null);
  function schedulePlayAudioEnd(externalId) {
    if (!externalId) return;
    if (pendingEndTimers[externalId]) {
      clearTimeout(pendingEndTimers[externalId]);
    }
    pendingEndTimers[externalId] = setTimeout(function () {
      delete pendingEndTimers[externalId];
      var ctx = trackContextCache[externalId] || {};
      var dur = ctx.durationSec || 0;
      // total-played-seconds = full track duration (pretend it was played through).
      // Yandex doesn't complain and writes to /music-history.
      sendPlayAudio(externalId, 'end', dur || 35);
    }, PLAY_END_DELAY_MS);
  }

  function loadToken() {
    if (tokenCache !== null) return Promise.resolve(tokenCache);
    return API.storage.secure.get(SECURE_TOKEN, '').then(function (tok) {
      tokenCache = tok || '';
      return tokenCache;
    }, function () {
      tokenCache = '';
      return tokenCache;
    });
  }

  function setToken(tok) {
    tokenCache = tok || '';
    statusCache = null;
    if (tokenCache) {
      return API.storage.secure.set(SECURE_TOKEN, tokenCache);
    }
    return API.storage.secure.remove(SECURE_TOKEN);
  }

  // Resolve the account uid (needed for library/history/playlists endpoints).
  function loadUid() {
    if (statusCache && statusCache.uid) return Promise.resolve(statusCache.uid);
    return API.storage.get(KEY_UID, '').then(function (uid) {
      return uid || '';
    }, function () { return ''; });
  }

  // ----- liked/disliked track id cache -----
  // Maps externalId → true for user's liked/disliked tracks.
  // null = not yet loaded. Needed so trackToDto can set liked/disliked flags
  // (otherwise NowPlaying doesn't know a track is already liked).
  var likedTrackIds = null;
  var dislikedTrackIds = null;
  // Set of artist externalIds that the user follows
  // (likes/artists). null = not yet loaded. Needed so getArtist can
  // return the correct subscribed flag.
  var likedArtistIds = null;

  // Loads (once) the liked/disliked track sets. Idempotent;
  // on network error the sets become empty so output is not blocked.
  function ensureLikedIds(token) {
    if (likedTrackIds && dislikedTrackIds) return Promise.resolve();
    return loadUid().then(function (uid) {
      if (!uid) {
        likedTrackIds = likedTrackIds || {};
        dislikedTrackIds = dislikedTrackIds || {};
        return;
      }
      function loadSet(path) {
        return ymGet(path, token).then(function (res) {
          var lib = res.library || res;
          var set = {};
          (lib.tracks || []).forEach(function (x) {
            var id = String(x.id != null ? x.id : x);
            if (id) set[id] = true;
          });
          return set;
        }, function () { return {}; });
      }
      var likedP = likedTrackIds ? Promise.resolve(likedTrackIds)
        : loadSet('/users/' + encodeURIComponent(uid) + '/likes/tracks');
      var dislikedP = dislikedTrackIds ? Promise.resolve(dislikedTrackIds)
        : loadSet('/users/' + encodeURIComponent(uid) + '/dislikes/tracks');
      return Promise.all([likedP, dislikedP]).then(function (r) {
        likedTrackIds = r[0];
        dislikedTrackIds = r[1];
      });
    });
  }

  // ----- idempotency dedupe (clientOpId) -----
  // The host (providerSyncOutbox) assigns each mutation a unique
  // clientOpId (UUID). On retry after network error the host may send the
  // same operation again — the plugin must recognize it and not duplicate
  // the call to Yandex. We keep a Map opId → expireAt; TTL 1 hour, cleanup every 5 min.
  var OP_ID_TTL_MS = 60 * 60 * 1000;
  var OP_ID_GC_MS = 5 * 60 * 1000;
  var opIdSeen = Object.create(null);
  function isOpIdSeen(opId) {
    if (!opId) return false;
    var exp = opIdSeen[opId];
    if (!exp) return false;
    if (exp < Date.now()) { delete opIdSeen[opId]; return false; }
    return true;
  }
  function markOpIdSeen(opId) {
    if (!opId) return;
    opIdSeen[opId] = Date.now() + OP_ID_TTL_MS;
  }
  setInterval(function () {
    var now = Date.now();
    for (var k in opIdSeen) {
      if (opIdSeen[k] < now) delete opIdSeen[k];
    }
  }, OP_ID_GC_MS);

  // Loads (once) the set of artist externalIds the user follows
  // (GET /users/{uid}/likes/artists). Idempotent; on network
  // error the set becomes empty so artist output is not blocked.
  function ensureLikedArtistIds(token) {
    if (likedArtistIds) return Promise.resolve(likedArtistIds);
    return loadUid().then(function (uid) {
      if (!uid) { likedArtistIds = {}; return likedArtistIds; }
      return ymGet('/users/' + encodeURIComponent(uid) + '/likes/artists', token)
        .then(function (arr) {
          var set = {};
          (arr || []).forEach(function (x) {
            var a = x.artist || x;
            var id = String(a.id != null ? a.id : a);
            if (id) set[id] = true;
          });
          likedArtistIds = set;
          return likedArtistIds;
        }, function () { likedArtistIds = {}; return likedArtistIds; });
    });
  }

  // ----- low-level fetch -----
  // Normalises the various host fetch response shapes into a parsed JSON body.
  function unwrap(res) {
    var body = res;
    if (res && typeof res === 'object' && res.status !== undefined &&
      ('headers' in res) && ('data' in res)) {
      body = res.data;
    } else if (res && typeof res === 'object' && res.body !== undefined &&
      res.status !== undefined) {
      body = res.body;
    }
    if (typeof body === 'string') {
      var trimmed = body.replace(/^\uFEFF/, '').replace(/^\s+/, '');
      if (!trimmed) return {};
      try { return JSON.parse(trimmed); } catch (e) {
        throw new Error('Invalid JSON from Yandex Music API');
      }
    }
    return body || {};
  }

  function withTimeout(promise) {
    var timeout = new Promise(function (_, reject) {
      setTimeout(function () { reject(new Error(t('error.timeout'))); }, FETCH_TIMEOUT_MS);
    });
    return Promise.race([promise, timeout]);
  }

  // ----- API language (Accept-Language) -----
  // Yandex Music API accepts Accept-Language: one of en, uz, uk, us, ru,
  // kk, hy (see yandex-music-api client.py / request_base.set_language).
  // Map the plugin's current locale (API.i18n.currentLocale) to one of these
  // values; for unsupported languages — fallback to 'en'.
  var YM_SUPPORTED_LANGS = ['en', 'uz', 'uk', 'us', 'ru', 'kk', 'hy'];
  var YM_DEFAULT_LANG = 'en';

  function resolveYmLanguage() {
    var loc = '';
    try { loc = (API.i18n && API.i18n.currentLocale) || ''; } catch (e) { loc = ''; }
    if (!loc) return YM_DEFAULT_LANG;
    var lower = String(loc).toLowerCase();
    // Direct match on full tag (en, ru, uk, ...).
    if (YM_SUPPORTED_LANGS.indexOf(lower) >= 0) return lower;
    // Base part (en-US → en, uk-UA → uk).
    var base = lower.split('-')[0];
    if (YM_SUPPORTED_LANGS.indexOf(base) >= 0) return base;
    return YM_DEFAULT_LANG;
  }

  // Current API language. Updated when the app language changes (i18n.onChange).
  var ymLanguage = resolveYmLanguage();
  try {
    if (API.i18n && typeof API.i18n.onChange === 'function') {
      API.i18n.onChange(function () {
        ymLanguage = resolveYmLanguage();
        try { API.log && API.log.info && API.log.info('[YandexMusic] Accept-Language →', ymLanguage); } catch (e) {}
      });
    }
  } catch (e) {}

  function ymHeaders(token) {
    return {
      'Accept': 'application/json',
      'Accept-Language': ymLanguage,
      'Authorization': 'OAuth ' + token,
      'X-Yandex-Music-Client': 'YandexMusicAndroid/24023621',
      // User-Agent of the official API client (request_base.py). The host sends
      // requests via native reqwest (no browser Origin), so
      // replicating the reference yandex-music-api headers is sufficient.
      'User-Agent': 'Yandex-Music-API'
    };
  }

  // Last raw HTTP status from a ymGet call (diagnostics).
  var lastHttpStatus = null;

  // Authenticated GET against the Yandex Music API. `path` starts with '/'.
  function ymGet(path, token) {
    var p = API.network.fetch(API_BASE + path, {
      method: 'GET',
      headers: ymHeaders(token),
      responseType: 'json'
    });
    return withTimeout(p).then(function (res) {
      // Capture HTTP status when the host exposes the full response shape.
      if (res && typeof res === 'object' && res.status !== undefined &&
        (('headers' in res) || ('data' in res) || ('body' in res))) {
        lastHttpStatus = res.status;
      }
      return unwrap(res);
    }).then(function (json) {
      if (json && json.error) {
        var name = json.error.name || json.error.message || 'api-error';
        throw new Error(String(name));
      }
      return (json && json.result !== undefined) ? json.result : json;
    });
  }

  // Plain GET for an absolute URL (e.g. downloadInfoUrl) → parsed JSON.
  function fetchJson(url) {
    var p = API.network.fetch(url, { method: 'GET', responseType: 'json' });
    return withTimeout(p).then(unwrap);
  }

  // Plain GET for an absolute URL → raw text (e.g. LRC lyrics download URL,
  // which returns plain text, NOT JSON — fetchJson would throw on JSON.parse).
  function fetchText(url) {
    var p = API.network.fetch(url, { method: 'GET', responseType: 'text' });
    return withTimeout(p).then(function (res) {
      if (res && typeof res === 'object') {
        if (typeof res.data === 'string') return res.data;
        if (typeof res.body === 'string') return res.body;
      }
      return typeof res === 'string' ? res : '';
    });
  }

  // HMAC-SHA256 signature for the lyrics endpoint. Yandex requires
  // ?timeStamp=<ts>&sign=<base64(hmac_sha256(key, trackId+ts))> on
  // /tracks/{id}/lyrics (see yandex-music-api get_sign_request). Key is the
  // public sign key from the Android client. Without it the API rejects the
  // request and the lyrics button stays disabled.
  var LYRICS_SIGN_KEY = 'p93jhgh689SBReK6ghtw62';
  function signLyricsRequest(trackId) {
    var ts = Math.floor(Date.now() / 1000);
    var message = String(trackId) + String(ts);
    var enc = new TextEncoder();
    return crypto.subtle.importKey(
      'raw', enc.encode(LYRICS_SIGN_KEY),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    ).then(function (key) {
      return crypto.subtle.sign('HMAC', key, enc.encode(message));
    }).then(function (sigBuf) {
      var bytes = new Uint8Array(sigBuf);
      var bin = '';
      for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return { timeStamp: ts, sign: btoa(bin) };
    });
  }

  // Authenticated form-urlencoded POST against the Yandex Music API.
  function ymPost(path, token, params) {
    var headers = ymHeaders(token);
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    var p = API.network.fetch(API_BASE + path, {
      method: 'POST',
      headers: headers,
      body: formBody(params || {}),
      responseType: 'json'
    });
    return withTimeout(p).then(unwrap).then(function (json) {
      if (json && json.error) {
        var name = json.error.name || json.error.message || 'api-error';
        throw new Error(String(name));
      }
      return (json && json.result !== undefined) ? json.result : json;
    });
  }

  // Authenticated JSON POST against the Yandex Music API. Used for
  // endpoints that require Content-Type: application/json (e.g.,
  // /rotor/station/{id}/settings3 — otherwise Yandex returns HTTP 415
  // "unsupported-media-type"). The reference yandex-music-api Python client sends
  // these via `self._request.post(url, json=data)` (see
  // yandex-music-api/yandex_music/client.py: rotor_station_settings2).
  function ymPostJson(path, token, payload) {
    var headers = ymHeaders(token);
    headers['Content-Type'] = 'application/json';
    var p = API.network.fetch(API_BASE + path, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(payload || {}),
      responseType: 'json'
    });
    return withTimeout(p).then(unwrap).then(function (json) {
      if (json && json.error) {
        var name = json.error.name || json.error.message || 'api-error';
        throw new Error(String(name));
      }
      return (json && json.result !== undefined) ? json.result : json;
    });
  }

  // ===================================================================
  // OAuth Device Flow — get a token without manually extracting from a URL.
  // Analogous to device_auth from yandex-music-api: POST /device/code → show
  // the user user_code + verification_url, poll POST /token until
  // access_token is issued. All requests use form-urlencoded.
  // ===================================================================

  function formBody(params) {
    var parts = [];
    for (var k in params) {
      if (!Object.prototype.hasOwnProperty.call(params, k) || params[k] == null) continue;
      var v = params[k];
      // Serialize arrays as repeated keys (track-ids=1&track-ids=2),
      // exactly like requests/aiohttp in yandex-music-api. Yandex doesn't
      // accept comma-join on the /tracks batch endpoint (returns empty -> empty "Liked").
      if (Array.isArray(v)) {
        for (var i = 0; i < v.length; i++) {
          if (v[i] == null) continue;
          parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v[i]));
        }
      } else {
        parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
      }
    }
    return parts.join('&');
  }

  // Stable device_id for this plugin instance (needed by Yandex to pair
  // device_code with device). Yandex expects a hex string (like `token_hex(16)`
  // in yandex-music-api) 16..64 characters long. Generated once and stored.
  function randomHex(len) {
    var s = '';
    var chars = '0123456789abcdef';
    for (var i = 0; i < len; i++) {
      s += chars[Math.floor(Math.random() * 16)];
    }
    return s;
  }
  function loadDeviceId() {
    return API.storage.get('deviceId', '').then(function (id) {
      // Old ids with hyphen/prefix are invalid for Yandex — regenerate.
      if (id && /^[0-9a-f]{16,64}$/.test(id)) return id;
      var gen = randomHex(32);
      return API.storage.set('deviceId', gen).then(function () { return gen; });
    }, function () {
      return randomHex(32);
    });
  }

  // Active Device Flow (one at a time). Holds deviceCode/poll timer.
  var deviceFlow = null;

  // POST to oauth.yandex.ru, form-urlencoded body → parsed JSON.
  function oauthPost(path, params) {
    var p = API.network.fetch(OAUTH_BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody(params),
      responseType: 'json'
    });
    return withTimeout(p).then(unwrap);
  }

  // Step 1: request device_code + user_code. Returns data for UI.
  // IMPORTANT: no scope is passed — the default scopes of the official
  // music client are used (as in yandex-music-api). Passing a custom scope
  // results in a token without music access (account/status returns anonymous).
  function startDeviceAuth() {
    return loadDeviceId().then(function (deviceId) {
      return oauthPost('/device/code', {
        client_id: OAUTH_CLIENT_ID,
        device_id: deviceId,
        device_name: 'YandexMusicAPI'
      }).then(function (res) {
        if (!res || !res.device_code || !res.user_code) {
          throw new Error((res && (res.error_description || res.error)) ||
            t('error.deviceStartFailed'));
        }
        deviceFlow = {
          deviceCode: res.device_code,
          deviceId: deviceId,
          interval: (res.interval || 5) * 1000,
          expiresAt: Date.now() + Math.min(
            (res.expires_in ? res.expires_in * 1000 : DEVICE_AUTH_MAX_MS),
            DEVICE_AUTH_MAX_MS),
          cancelled: false
        };
        return {
          userCode: res.user_code,
          verificationUrl: res.verification_url ||
            'https://ya.ru/device',
          expiresInSec: Math.round((deviceFlow.expiresAt - Date.now()) / 1000)
        };
      });
    });
  }

  // One /token poll. Returns: 'pending' | 'ok'(+token) | throws error.
  function pollDeviceTokenOnce() {
    if (!deviceFlow) throw new Error(t('error.notAuthorized'));
    // IMPORTANT: only send grant_type/code/client_id/client_secret to /token —
    // exactly like yandex-music-api (poll_device_token). Adding
    // device_id/device_name here causes Yandex to issue a token that
    // /account/status treats as anonymous (empty uid), and login() rejects the token
    // ("Token rejected by Yandex"). device_id is only used in /device/code.
    return oauthPost('/token', {
      grant_type: 'device_code',
      code: deviceFlow.deviceCode,
      client_id: OAUTH_CLIENT_ID,
      client_secret: OAUTH_CLIENT_SECRET
    }).then(function (res) {
      if (res && res.access_token) return { token: res.access_token };
      var err = res && res.error;
      // authorization_pending / slow_down — keep waiting.
      if (err === 'authorization_pending' || err === 'slow_down') {
        if (err === 'slow_down') deviceFlow.interval += 2000;
        return { pending: true };
      }
      throw new Error((res && (res.error_description || res.error)) ||
        t('error.deviceFailed'));
    });
  }

  // Step 2: wait for confirmation (polling with interval). On success —
  // login with the received token (account/status + register provider).
  // onTokenReceived (optional) — called IMMEDIATELY after getting access_token,
  // BEFORE login() finishes: UI receives 'deviceAuthFinalizing' event and
  // changes the spinner text so the user sees login is in progress
  // (login() can take 1-3 seconds for account/status + registration).
  //
  // Adaptive polling interval: poll every 1.5s for the first 30 seconds
  // (if Yandex hasn't returned slow_down) to respond quickly to user
  // confirmation. Without this the first poll was after 5s, and
  // the user saw a stuck "Waiting for confirmation" spinner for 5-10s
  // after actually confirming in the browser.
  function waitDeviceAuth(onTokenReceived) {
    if (!deviceFlow) return Promise.reject(new Error(t('error.notAuthorized')));
    return new Promise(function (resolve, reject) {
      var startedAt = Date.now();
      function nextDelay() {
        var elapsed = Date.now() - startedAt;
        // If Yandex already requested slow_down — interval > 5000, respect it.
        if (deviceFlow && deviceFlow.interval > 5000) return deviceFlow.interval;
        // First 30 seconds — fast poll (1.5s), then fall back to interval.
        if (elapsed < 30000) return 1500;
        return deviceFlow ? deviceFlow.interval : 5000;
      }
      function tick() {
        if (!deviceFlow || deviceFlow.cancelled) {
          return reject(new Error(t('error.deviceCancelled')));
        }
        if (Date.now() > deviceFlow.expiresAt) {
          deviceFlow = null;
          return reject(new Error(t('error.deviceExpired')));
        }
        pollDeviceTokenOnce().then(function (r) {
          if (r.token) {
            var tok = r.token;
            deviceFlow = null;
            try { if (typeof onTokenReceived === 'function') onTokenReceived(); } catch (_) {}
            login(tok).then(resolve, reject);
          } else {
            setTimeout(tick, nextDelay());
          }
        }, reject);
      }
      // First poll — almost immediately (1s) rather than 5s: catches fast
      // users who confirmed access in a couple of seconds.
      setTimeout(tick, 1000);
    });
  }

  // Cancel active Device Flow (e.g. user closed the code screen).
  function cancelDeviceAuth() {
    if (deviceFlow) deviceFlow.cancelled = true;
    deviceFlow = null;
    return Promise.resolve({});
  }

  // Run a token-bound API call: ensures we have a token first. Also guarantees
  // loading liked/disliked sets (once), so trackToDto can set liked/disliked
  // flags in all outputs (home/playlist/album/...).
  function withToken(fn) {
    return loadToken().then(function (tok) {
      if (!tok) throw new Error(t('error.notAuthorized'));
      return ensureLikedIds(tok).then(function () { return fn(tok); });
    });
  }

  // ----- account status -----
  // Raw payload of the last /account/status call (for diagnostics).
  var lastStatusRaw = null;

  // GET /account/status → identity + subscription flag.
  function fetchAccountStatus(token) {
    return ymGet('/account/status', token).then(function (result) {
      lastStatusRaw = result;
      var account = (result && result.account) || {};
      var plus = (result && result.plus) || {};
      var sub = (result && result.subscription) || {};
      var hasSubscription = !!(
        plus.hasPlus ||
        (sub && (sub.hadAnySubscription || sub.autoRenewable ||
          (Array.isArray(sub.autoRenewable) && sub.autoRenewable.length)))
      );
      var status = {
        uid: account.uid != null ? String(account.uid) : '',
        login: account.login || account.fullName || account.displayName || '',
        displayName: account.fullName || account.displayName || account.login || '',
        hasSubscription: hasSubscription,
        region: account.region != null ? account.region : null
      };
      statusCache = status;
      return status;
    });
  }

  // Persist a light copy of the account identity (non-secret) for the UI.
  function cacheAccount(status) {
    return Promise.all([
      API.storage.set(KEY_UID, status.uid || ''),
      API.storage.set(KEY_LOGIN, status.displayName || status.login || '')
    ]).then(function () { return status; });
  }

  // ===================================================================
  // DTO mapping helpers — Yandex objects → normalized provider DTO.
  // ===================================================================

  // Yandex returns cover templates like "avatars.yandex.net/get-music-content/…/%%".
  // Replace the "%%" placeholder with a concrete size and add https scheme.
  function resolveCover(uri, size) {
    if (!uri) return null;
    var clean = String(uri).replace('%%', size || '400x400');
    if (clean.indexOf('http') === 0) return clean;
    return 'https://' + clean;
  }

  function coverFromObj(obj, size) {
    if (!obj) return null;
    if (obj.coverUri) return resolveCover(obj.coverUri, size);
    if (obj.ogImage) return resolveCover(obj.ogImage, size);
    if (obj.og_image) return resolveCover(obj.og_image, size);
    if (obj.opImage) return resolveCover(obj.opImage, size);
    if (obj.op_image) return resolveCover(obj.op_image, size);
    // Yandex personal/popular playlists often carry cover as cover.uri
    // (single) rather than coverUri/itemsUri — without this branch their covers
    // weren't built (bug: empty images in "Popular playlists" on HomeView).
    if (obj.cover && obj.cover.uri) return resolveCover(obj.cover.uri, size);
    if (obj.cover && obj.cover.itemsUri && obj.cover.itemsUri.length) {
      return resolveCover(obj.cover.itemsUri[0], size);
    }
    if (obj.cover && obj.cover.dir) {
      return resolveCover(obj.cover.dir.replace(/^\//, '') + '/%%', size);
    }
    return null;
  }

  function artistRefs(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(function (a) {
      return { externalId: String(a.id != null ? a.id : a), name: a.name || '' };
    });
  }

  // Yandex track → ProviderTrack. Duration is given in ms → seconds.
  function trackToDto(tr) {
    if (!tr) return null;
    // Search/library sometimes nest the track under `.track`.
    if (tr.track && tr.id === undefined) tr = tr.track;
    var albumObj = (tr.albums && tr.albums.length) ? tr.albums[0] : null;
    var extId = String(tr.id != null ? tr.id : (tr.trackId || ''));
    var durationSec = tr.durationMs ? Math.round(tr.durationMs / 1000)
      : (tr.duration ? Math.round(tr.duration) : 0);
    // Save track context for /play-audio (needs album-id + duration).
    if (extId) {
      trackContextCache[extId] = {
        albumId: albumObj ? String(albumObj.id) : '',
        durationSec: durationSec
      };
    }
    return {
      externalId: extId,
      source: SOURCE,
      title: tr.title || '',
      artists: artistRefs(tr.artists),
      album: albumObj
        ? { externalId: String(albumObj.id), title: albumObj.title || '' }
        : null,
      coverUrl: coverFromObj(tr.coverUri ? tr : albumObj, '600x600'),
      coverUrlSmall: coverFromObj(tr.coverUri ? tr : albumObj, '200x200'),
      duration: durationSec,
      explicit: !!(tr.contentWarning || tr.explicit),
      available: tr.available !== false,
      lyricsAvailable: !!(tr.lyricsAvailable || (tr.lyricsInfo &&
        (tr.lyricsInfo.hasAvailableSyncLyrics || tr.lyricsInfo.hasAvailableTextLyrics))),
      // Flags from liked/disliked cache (see ensureLikedIds). Allow UI
      // (NowPlaying/TrackItem) to immediately show correct heart state.
      liked: !!(likedTrackIds && likedTrackIds[extId]),
      disliked: !!(dislikedTrackIds && dislikedTrackIds[extId])
    };
  }

  // sendPlayAudio → POST /play-audio (Yandex listening history).
  // Fire-and-forget; respect recordHistoryCache. See yandex-music-api
  // _client/tracks.py play_audio (track-id, album-id, from, play-id, uid,
  // timestamp, track-length-seconds, total-played-seconds, end-position-seconds,
  // playlist-id, from-cache, client-now). IMPORTANT: the reference client sends ALL
  // 12 fields, including 'playlist-id' (even empty) and 'album-id' — without album-id
  // Yandex silently ignores the request (status 200, but no history entry written).
  // type: 'start' → new play-id; 'end' → reuse the same track's play-id.
  function sendPlayAudio(externalId, type, playedSec) {
    if (!externalId) return;
    if (recordHistoryCache === false) {
      try { console.log('[YandexMusic] play-audio skipped (disabled)', type, externalId); } catch (e) {}
      return;
    }
    // If the flag isn't loaded yet, load it and decide.
    if (recordHistoryCache === null) {
      loadRecordHistory().then(function (v) {
        if (v) sendPlayAudio(externalId, type, playedSec);
      });
      return;
    }
    // Deduplication: same event type on the same track no more than once per N ms.
    var dedupKey = externalId + ':' + type;
    var last = playAudioLastSent[dedupKey] || 0;
    if (Date.now() - last < PLAY_AUDIO_DEDUP_MS) {
      try { console.log('[YandexMusic] play-audio dedup', type, externalId); } catch (e) {}
      return;
    }
    playAudioLastSent[dedupKey] = Date.now();

    loadToken().then(function (token) {
      if (!token) {
        try { console.warn('[YandexMusic] play-audio: no token'); } catch (e) {}
        return;
      }
      loadUid().then(function (uid) {
        if (!uid) {
          try { console.warn('[YandexMusic] play-audio: no uid'); } catch (e) {}
          return;
        }

        function doSend(ctx) {
          var dur = (ctx && ctx.durationSec) || 0;
          var albumId = (ctx && ctx.albumId) || '';
          var played = playedSec != null ? Math.round(playedSec) : (type === 'end' ? dur : 0);
          var endPos = type === 'end' ? dur : 0;
          var nowIso = new Date().toISOString();
          // play-id: new on start, same as start on end (for linking).
          if (type === 'start' || !currentPlayId[externalId]) {
            currentPlayId[externalId] = uuidLike();
          }
          // Reference (yandex-music-api/_client/tracks.py play_audio): from-cache
          // lowercase 'false' (Python str(False) == 'False', but Yandex
          // accepts both — keep lowercase for stability).
          // playlist-id — required field even when the track is not from a
          // playlist: reference sends None → '' (empty string). Without this key
          // Yandex silently discards the record.
          var params = {
            'track-id': String(externalId),
            'from-cache': 'false',
            'from': PLAY_FROM,
            'play-id': currentPlayId[externalId],
            'uid': String(uid),
            'timestamp': nowIso,
            'track-length-seconds': dur,
            'total-played-seconds': played,
            'end-position-seconds': endPos,
            'album-id': albumId,
            'playlist-id': '',
            'client-now': nowIso
          };
          try { console.log('[YandexMusic] play-audio →', type, externalId, 'album=', albumId, 'dur=', dur, 'played=', played); } catch (e) {}
          ymPost('/play-audio', token, params).then(function (res) {
            try { console.log('[YandexMusic] play-audio OK', type, externalId, 'res=', JSON.stringify(res).slice(0, 100)); } catch (e) {}
          }, function (e) {
            try { console.warn('[YandexMusic] play-audio FAILED', type, externalId, String((e && e.message) || e)); } catch (e2) {}
          });
          // After end, reset play-id so the next start generates a new one.
          if (type === 'end') delete currentPlayId[externalId];
        }

        var ctx = trackContextCache[externalId];
        // If album-id is not in cache — load minimal track metadata via
        // POST /tracks (batch with one id). Without album-id, Yandex does not write
        // history entry, so this is not an optional optimization.
        if (ctx && ctx.albumId) {
          doSend(ctx);
        } else {
          try { console.log('[YandexMusic] play-audio: hydrating album-id for', externalId); } catch (e) {}
          ymPost('/tracks', token, { 'track-ids': [String(externalId)], 'with-positions': 'false' })
            .then(function (arr) {
              if (Array.isArray(arr) && arr.length) {
                // trackToDto will fill trackContextCache itself.
                trackToDto(arr[0]);
              }
              doSend(trackContextCache[externalId] || {});
            }, function (e) {
              try { console.warn('[YandexMusic] play-audio: hydrate failed, sending without album-id', String((e && e.message) || e)); } catch (e2) {}
              doSend({});
            });
        }
      });
    });
  }

  function tracksToDto(arr) {
    if (!Array.isArray(arr)) return [];
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var dto = trackToDto(arr[i]);
      if (dto && dto.externalId) out.push(dto);
    }
    return out;
  }

  // RELIZE_ARTIST_PLAN (Plugin API v15): normalize releaseDate.
  // Host computes "New Release" (<=14 days) by parsing this field via
  // new Date(iso). For stable filtering across all timezones, return:
  //   - al.releaseDate (ISO, e.g. "2024-06-15T00:00:00+03:00") — as-is;
  //   - only al.year (number) — build "YYYY-01-01" (valid ISO);
  //   - nothing — null. Host will correctly filter such albums out.
  // Can't just return "YYYY": some engines parse it as
  // UTC midnight Jan 1, and local TZ may shift the date by a day.
  // ALBUM_PLAN Session 4 — Plugin API v21: `mapYandexAlbumToDto` (alias `albumToDto`
  // kept for backward compatibility) single mapping point Yandex-Album → ProviderAlbum.
  // Field reference — yandex-music-api/yandex_music/album/album.py:78-110 (id, title,
  // cover_uri, track_count, artists, year, release_date, type).
  // Second parameter `extra` (optional): { likedAt?: number|null } — epoch ms for
  // sorting in getLibrary('albums') from Like.timestamp (see _client/likes.py:368).
  function albumToDto(al, extra) {
    if (!al) return null;
    extra = extra || {};
    var typeMap = { single: 'single', compilation: 'compilation' };
    var releaseDate = null;
    if (al.releaseDate && typeof al.releaseDate === 'string') {
      releaseDate = al.releaseDate;
    } else if (al.year != null && !isNaN(Number(al.year))) {
      releaseDate = String(al.year) + '-01-01';
    }
    var likedAtVal = (extra.likedAt != null) ? extra.likedAt : null;
    return {
      externalId: String(al.id),
      source: SOURCE,
      title: al.title || '',
      artists: artistRefs(al.artists),
      coverUrl: coverFromObj(al, '400x400'),
      coverUrlSmall: coverFromObj(al, '400x400'),
      releaseDate: releaseDate,
      trackCount: al.trackCount != null ? al.trackCount : 0,
      type: typeMap[al.type] || 'album',
      // Plugin API v21 — populated in getLibrary('albums')/getLibraryPage('albums');
      // stays null in getArtist/getAlbum (host fills from shadow-state).
      likedAt: likedAtVal
    };
  }
  // Alias for explicit call (ALBUM_PLAN Session 4 requires rename).
  var mapYandexAlbumToDto = albumToDto;

  // Plugin API v12 — artist counters split into two independent fields:
  //   subscribersCount  — followers (ar.likes_count from brief-info.artist)
  //   monthlyListeners  — unique listeners in the last ~30 days
  //                       (brief-info.stats.last_month_listeners; passed via
  //                       extra.stats because the artist object itself lacks
  //                       this field).
  // Old `listeners` field intentionally NOT filled: host has fallback
  // via `dto.monthlyListeners ?? dto.listeners`, and previously we mistakenly
  // put ar.counts.tracks (which is track count, not listener count).
  function artistToDto(ar, extra) {
    if (!ar) return null;
    // Sometimes the artist is wrapped (entity → {artist:{...}}); unwrap it.
    if (ar.artist && ar.id === undefined) ar = ar.artist;
    extra = extra || {};
    // ARTISTISTS_VIEW_PLAN Session 3 — Plugin API v19 fields:
    //   trackCount  — counts.tracks (see yandex-music-api/yandex_music/artist/counts.py:26)
    //   likedAt     — epoch ms from Like.timestamp (see like.py:39, ISO string)
    //   subscribed  — for getLibrary('artists') items always true
    //                 (response /likes/artists returns only subscribed artists)
    // monthlyListeners now also checks ar.ratings.month (see ratings.py:21).
    var counts = ar.counts || {};
    var ratings = ar.ratings || {};
    var trackCount = (typeof counts.tracks === 'number') ? counts.tracks
      : (typeof counts.tracks === 'string') ? (parseInt(counts.tracks, 10) || 0) : 0;
    // likedAt: extra.likedAt takes priority (passed from getLibraryPage('artists')
    // after parsing Like.timestamp). null > 0 — better no sort than landing in 1970.
    var likedAtVal = (extra.likedAt != null) ? extra.likedAt : null;
    return {
      externalId: String(ar.id),
      source: SOURCE,
      name: ar.name || '',
      photoUrl: coverFromObj(ar, '1000x1000'),
      photoUrlSmall: coverFromObj(ar, '200x200'),
      // Artist subscribers. Yandex REST API returns fields in camelCase
      // (likesCount), while the Python yandex-music-api wrapper converts them
      // to snake_case via generate_camel_case_aliases.py. Check both
      // for reliability.
      subscribersCount:
        (typeof ar.likesCount === 'number') ? ar.likesCount :
        (typeof ar.likes_count === 'number') ? ar.likes_count : 0,
      // Listeners in the last month. Sources by priority:
      //   1. extra.stats.lastMonthListeners / last_month_listeners (brief-info.stats)
      //   2. ar.ratings.month (POST /artists — see yandex-music-api/artist/ratings.py:21)
      monthlyListeners: (function () {
        var s = extra.stats || {};
        if (typeof s.lastMonthListeners === 'number') return s.lastMonthListeners;
        if (typeof s.last_month_listeners === 'number') return s.last_month_listeners;
        if (typeof ratings.month === 'number') return ratings.month;
        return 0;
      })(),
      trackCount: trackCount,
      likedAt: likedAtVal,
      // If the artist comes as part of extra.fromLikes — they are definitely subscribed.
      // Otherwise leave undefined so host doesn't overwrite existing flag.
      subscribed: extra.fromLikes === true ? true : undefined
    };
  }

  // ----- playlist revision cache (Plugin API v10 — playlistEdit) -----
  // Yandex /users/{uid}/playlists/{kind}/change requires current `revision`.
  // Cache the last known revision per playlist externalId; updated
  // on each getPlaylist/change/rename/setVisibility response. No TTL —
  // revision is stable between sessions (effectively a monotonic counter
  // of playlist changes, incremented on each mutation).
  var playlistRevisionCache = Object.create(null);

  // Set of playlist externalIds the user follows
  // (likes/playlists). null = not yet loaded. Used in playlistToDto
  // to set the liked flag.
  var likedPlaylistIds = null;

  function playlistToDto(pl) {
    if (!pl) return null;
    var owner = pl.owner || {};
    var ownerUid = String(pl.uid != null ? pl.uid : (owner.uid || ''));
    var kind = String(pl.kind != null ? pl.kind : (pl.id || ''));
    var extId = ownerUid + ':' + kind;
    // ownedByMe: compare owner uid with current user's uid (from statusCache).
    var myUid = (statusCache && statusCache.uid) ? String(statusCache.uid) : '';
    var ownedByMe = !!(myUid && ownerUid && myUid === ownerUid);
    // visibility: Yandex returns 'public' | 'private'; default 'private'.
    var visibility = (pl.visibility === 'public') ? 'public' : 'private';
    // Update revision cache from any response where it's available.
    if (pl.revision != null && extId) {
      playlistRevisionCache[extId] = pl.revision;
    }
    return {
      externalId: extId,
      source: SOURCE,
      title: pl.title || '',
      subtitle: pl.description || null,
      coverUrl: coverFromObj(pl, '400x400'),
      coverUrlSmall: coverFromObj(pl, '400x400'),
      trackCount: pl.trackCount != null ? pl.trackCount : 0,
      ownerName: owner.name || owner.login || null,
      ownedByMe: ownedByMe,
      visibility: visibility,
      liked: !!(likedPlaylistIds && likedPlaylistIds[extId]),
      revision: pl.revision != null ? pl.revision : undefined
    };
  }

  // Split a playlist externalId "uid:kind" back into its parts.
  function splitPlaylistId(externalId) {
    var idx = String(externalId).indexOf(':');
    if (idx < 0) return { uid: '', kind: String(externalId) };
    return {
      uid: String(externalId).slice(0, idx),
      kind: String(externalId).slice(idx + 1)
    };
  }

  // Alias used by playlist-edit handlers (Plugin API v10).
  function parsePlaylistExtId(externalId) {
    var p = splitPlaylistId(externalId);
    return { ownerUid: p.uid, kind: p.kind };
  }

  // Get the current playlist revision: from cache or fresh fetch.
  // Used before /change (add/remove/reorder) and on retry after mismatch.
  function ensurePlaylistRevision(externalId, token, forceFetch) {
    if (!forceFetch && playlistRevisionCache[externalId] != null) {
      return Promise.resolve(playlistRevisionCache[externalId]);
    }
    var p = parsePlaylistExtId(externalId);
    return ymGet('/users/' + encodeURIComponent(p.ownerUid) +
      '/playlists/' + encodeURIComponent(p.kind), token).then(function (pl) {
      var rev = pl && pl.revision;
      if (rev != null) playlistRevisionCache[externalId] = rev;
      return rev;
    });
  }

  // Detect Yandex revision-mismatch response (for retry-once).
  function isRevisionMismatch(err) {
    var msg = String((err && err.message) || err || '').toLowerCase();
    return msg.indexOf('revision-mismatch') >= 0 ||
      msg.indexOf('wrong-revision') >= 0 ||
      msg.indexOf('playlist-revision') >= 0;
  }

  // Classify a landing-block entity into a provider section item + type.
  //
  // landing3 BlockEntity.type uses hyphenated values (see yandex-music-api
  // block_entity.py): 'personal-playlist' | 'promotion' | 'album' | 'playlist'
  // | 'chart-item' | 'play-context' | 'mix-link'. The payload lives in
  // entity.data, and for some types it's one more level deep:
  //   - personal-playlist → data.data — the Playlist (GeneratedPlaylist.data)
  //   - chart-item        → data.track — the Track (ChartItem.track)
  //   - promotion/mix-link/play-context — banners/links, not mapped to cards.
  function entityToCard(entity) {
    if (!entity) return null;
    var type = entity.type;
    var data = entity.data !== undefined ? entity.data : entity;
    if (!data) return null;

    // Normalize type: remove hyphens for reliable matching.
    var t = typeof type === 'string' ? type : '';

    // personal-playlist: nested playlist in data.data.
    if (t === 'personal-playlist' || t === 'personalplaylists') {
      var pp = data.data || data;
      return { kind: 'playlists', card: playlistToDto(pp) };
    }

    // chart-item: track in nested data.track (or data itself).
    if (t === 'chart-item') {
      var ctr = data.track || data;
      return { kind: 'tracks', card: trackToDto(ctr) };
    }

    // Banners/links — not content cards.
    if (t === 'promotion' || t === 'mix-link' || t === 'play-context') {
      return null;
    }

    // Explicit simple types.
    if (t === 'track') return { kind: 'tracks', card: trackToDto(data) };
    if (t === 'album') return { kind: 'albums', card: albumToDto(data) };
    // Artist payload is sometimes wrapped (data.artist), sometimes direct.
    if (t === 'artist') return { kind: 'artists', card: artistToDto(data.artist || data) };
    if (t === 'playlist') return { kind: 'playlists', card: playlistToDto(data) };

    // Fallback by object shape (when type is missing/unknown).
    // Sometimes the payload is nested again in data.data.
    if (data.data && typeof data.data === 'object' &&
      data.durationMs === undefined && data.id === undefined) {
      data = data.data;
    }
    if (data.durationMs !== undefined || data.track) {
      return { kind: 'tracks', card: trackToDto(data.track || data) };
    }
    if (data.kind !== undefined) {
      return { kind: 'playlists', card: playlistToDto(data) };
    }
    if (data.id && data.trackCount !== undefined && data.artists) {
      return { kind: 'albums', card: albumToDto(data) };
    }
    if (data.id && data.name && !data.title) {
      return { kind: 'artists', card: artistToDto(data) };
    }
    return null;
  }

  // Build a ProviderSection from a list of heterogeneous entities.
  function buildSection(id, title, entities) {
    var items = [];
    var seenKind = null;
    var mixed = false;
    for (var i = 0; i < entities.length; i++) {
      var res = entityToCard(entities[i]);
      if (!res || !res.card || !res.card.externalId) continue;
      if (seenKind === null) seenKind = res.kind;
      else if (seenKind !== res.kind) mixed = true;
      items.push(res.card);
    }
    if (!items.length) return null;
    return {
      id: String(id),
      type: mixed ? 'mixed' : seenKind,
      title: title || '',
      items: items
    };
  }

  // ===================================================================
  // Provider handlers
  // ===================================================================

  // Fire-and-forget: warm streamCache for first N tracks from a sections array.
  // Uses the current quality level (qualityCache) for the cache key.
  function warmStreamCacheFromSections(sections, token, limit) {
    var q = qualityCache || QUALITY_DEFAULT;
    var warmed = 0;
    for (var s = 0; s < sections.length && warmed < limit; s++) {
      var items = sections[s].items || [];
      for (var ti = 0; ti < items.length && warmed < limit; ti++) {
        var item = items[ti];
        // Only tracks have a duration field (albums/artists/playlists don't).
        if (!item || !item.externalId || item.duration == null) continue;
        var c = streamCache[streamCacheKey(item.externalId, q)];
        if (!c || (Date.now() - c.fetchedAt) >= STREAM_TTL_MS) {
          fetchStreamInfo(item.externalId, token, q);
          warmed++;
        }
      }
    }
  }

  // getHome → landing blocks (personal playlists, new releases, charts, …).
  function getHome() {
    return withToken(function (token) {
      var blocks = 'personalplaylists,promotions,new-releases,new-playlists,mixes,chart,artists';
      return ymGet('/landing3?blocks=' + blocks, token).then(function (result) {
        var blockArr = (result && result.blocks) || [];
        var sections = [];
        for (var i = 0; i < blockArr.length; i++) {
          var block = blockArr[i];
          var ents = block.entities || block.data || [];
          if (!Array.isArray(ents) || !ents.length) continue;
          var title = block.title ||
            (block.data && block.data.title) || block.type || ('block-' + i);
          var section = buildSection(block.id || ('home-' + i), title, ents);
          if (section) sections.push(section);
        }
        // Pre-warm stream URLs for first 3 visible tracks so first click is instant.
        warmStreamCacheFromSections(sections, token, 3);
        return sections;
      });
    });
  }

  // search → tracks / albums / artists / playlists sections.
  function search(q, opts) {
    opts = opts || {};
    return withToken(function (token) {
      var type = opts.type || 'all';
      var page = opts.offset ? Math.floor(opts.offset / 20) : 0;
      var path = '/search?text=' + encodeURIComponent(q || '') +
        '&type=' + encodeURIComponent(type) + '&page=' + page + '&nocorrect=false';
      return ymGet(path, token).then(function (result) {
        var sections = [];
        function push(group, kind, title, mapper) {
          if (group && Array.isArray(group.results) && group.results.length) {
            var items = group.results.map(mapper).filter(Boolean);
            if (items.length) {
              sections.push({ id: 'search-' + kind, type: kind, title: title, items: items });
            }
          }
        }
        push(result.tracks, 'tracks', t('section.tracks'), trackToDto);
        push(result.albums, 'albums', t('section.albums'), albumToDto);
        push(result.artists, 'artists', t('section.artists'), artistToDto);
        push(result.playlists, 'playlists', t('section.playlists'), playlistToDto);
        return sections;
      });
    });
  }

  // getAlbum → album metadata + full track list.
  function getAlbum(externalId) {
    return withToken(function (token) {
      return ymGet('/albums/' + encodeURIComponent(externalId) + '/with-tracks', token)
        .then(function (al) {
          var tracks = [];
          var volumes = al.volumes || [];
          for (var i = 0; i < volumes.length; i++) {
            tracks = tracks.concat(tracksToDto(volumes[i]));
          }
          // Pre-warm first 3 tracks so playback starts instantly.
          var qa = qualityCache || QUALITY_DEFAULT;
          for (var wi = 0; wi < Math.min(3, tracks.length); wi++) {
            var c = streamCache[streamCacheKey(tracks[wi].externalId, qa)];
            if (!c || (Date.now() - c.fetchedAt) >= STREAM_TTL_MS) {
              fetchStreamInfo(tracks[wi].externalId, token, qa);
            }
          }
          // ALBUM_PLAN Session 5 — Plugin API v21: pass `liked` into `ProviderAlbum`.
          // Yandex /albums/{id}/with-tracks does not return like state — get it from
          // the `likedAlbumsCache` (5-min TTL, populated in
          // getLibrary('albums')/getLibraryPage('albums')) or do a fresh
          // GET /users/{uid}/likes/albums (see yandex-music-api/_client/likes.py:368
          // — users_likes_albums → _get_likes('album')). Fresh request is cheap
          // even on accounts with 500+ likes (server returns only Like objects
          // {album:{id}, timestamp} without hydration).
          var albumDto = albumToDto(al);
          return loadUid().then(function (uid) {
            if (!uid) return { album: albumDto, tracks: tracks };
            var extIdStr = String(al.id);
            function markLiked(ids) {
              albumDto.liked = ids.indexOf(extIdStr) >= 0;
              return { album: albumDto, tracks: tracks };
            }
            if (isCacheFresh(likedAlbumsCache) && likedAlbumsCache.items) {
              var cachedIds = likedAlbumsCache.items.map(function (a) { return String(a.externalId); });
              return markLiked(cachedIds);
            }
            return ymGet('/users/' + encodeURIComponent(uid) + '/likes/albums', token)
              .then(function (arr) {
                var ids = (arr || []).map(function (x) {
                  var alObj = (x && x.album) ? x.album : x;
                  return alObj && alObj.id != null ? String(alObj.id) : '';
                }).filter(Boolean);
                return markLiked(ids);
              }, function () {
                // Network error — leave liked undefined (host will use shadow-state).
                return { album: albumDto, tracks: tracks };
              });
          });
        });
    });
  }

  // getAlbumArtists → album/single artists (Plugin API v8).
  // Host calls this handler to render "Go to artist" button (single)
  // or a modal with a list (multiple) on the album page. We return
  // full ProviderArtist (with photo), not ProviderArtistRef from albumToDto.
  // GET /albums/{id} returns metadata without tracks (lighter than with-tracks);
  // each artist comes with a cover field (via coverFromObj → photoUrl).
  // Extra round-trip per artist photo is redundant — Yandex returns
  // the needed coverUri directly in the album's artists array.
  function getAlbumArtists(externalId) {
    return withToken(function (token) {
      return ymGet('/albums/' + encodeURIComponent(externalId), token)
        .then(function (al) {
          var arr = (al && al.artists) || [];
          var out = [];
          for (var i = 0; i < arr.length; i++) {
            var dto = artistToDto(arr[i]);
            if (dto && dto.externalId) out.push(dto);
          }
          return out;
        });
    });
  }

  // Loads ALL artist tracks in pages (GET /artists/{id}/tracks?page&page-size).
  // Response: { tracks: [...], pager: { total, page, perPage } }. Iterate pages,
  // until total is exhausted (guarded by ARTIST_TRACKS_MAX_PAGES against infinite
  // loop if server returns incorrect pager).
  var ARTIST_TRACKS_PAGE_SIZE = 50;
  var ARTIST_TRACKS_MAX_PAGES = 40;
  function loadAllArtistTracks(externalId, token) {
    var out = [];
    function loadPage(page) {
      if (page >= ARTIST_TRACKS_MAX_PAGES) return Promise.resolve(out);
      var path = '/artists/' + encodeURIComponent(externalId) + '/tracks' +
        '?page=' + page + '&page-size=' + ARTIST_TRACKS_PAGE_SIZE;
      return ymGet(path, token).then(function (res) {
        var arr = (res && res.tracks) || [];
        out = out.concat(tracksToDto(arr));
        var pager = (res && res.pager) || {};
        var total = pager.total != null ? pager.total : out.length;
        if (arr.length >= ARTIST_TRACKS_PAGE_SIZE && out.length < total) {
          return loadPage(page + 1);
        }
        return out;
      }, function () { return out; });
    }
    return loadPage(0);
  }

  // Loads ALL artist albums/singles in pages via
  // GET /artists/{id}/direct-albums?page&page-size&sort-by=year.
  // brief-info returns only ~3-5 albums (preview), so for the full
  // discography list (albums + singles) we use direct-albums with
  // pagination. Response: { albums: [...], pager: { total, page, perPage } }.
  // sort-by=year — newest releases first (like the official client).
  var ARTIST_ALBUMS_PAGE_SIZE = 50;
  var ARTIST_ALBUMS_MAX_PAGES = 20;
  function loadAllArtistAlbums(externalId, token) {
    var out = [];
    var seen = {};
    function loadPage(page) {
      if (page >= ARTIST_ALBUMS_MAX_PAGES) return Promise.resolve(out);
      var path = '/artists/' + encodeURIComponent(externalId) + '/direct-albums' +
        '?page=' + page + '&page-size=' + ARTIST_ALBUMS_PAGE_SIZE +
        '&sort-by=year';
      return ymGet(path, token).then(function (res) {
        var arr = (res && res.albums) || [];
        for (var i = 0; i < arr.length; i++) {
          var dto = albumToDto(arr[i]);
          if (!dto || !dto.externalId) continue;
          if (seen[dto.externalId]) continue;
          seen[dto.externalId] = true;
          out.push(dto);
        }
        var pager = (res && res.pager) || {};
        var total = pager.total != null ? pager.total : out.length;
        if (arr.length >= ARTIST_ALBUMS_PAGE_SIZE && out.length < total) {
          return loadPage(page + 1);
        }
        return out;
      }, function () { return out; });
    }
    return loadPage(0);
  }

  // getArtist → artist + full track list + albums + subscribed flag.
  // Top tracks via /artists/{id}/tracks (full paginated list),
  // not popularTracks from brief-info (only ~10). Albums/singles via
  // /artists/{id}/direct-albums with pagination (brief-info returns only
  // ~3-5 preview albums). brief-info is used only for artist meta.
  function getArtist(externalId) {
    return withToken(function (token) {
      return ensureLikedArtistIds(token).then(function (subSet) {
        var briefP = ymGet('/artists/' + encodeURIComponent(externalId) +
          '/brief-info', token);
        var tracksP = loadAllArtistTracks(externalId, token);
        var albumsP = loadAllArtistAlbums(externalId, token);
        return Promise.all([briefP, tracksP, albumsP]).then(function (r) {
          var info = r[0] || {};
          var fullTracks = r[1] || [];
          var fullAlbums = r[2] || [];
          // ARTIST_FIX_PLAN debug: diagnostic log of brief-info response.
          // Helps understand whether likes_count / stats.last_month_listeners
          // come from Yandex API. If the log shows ar.likes_count > 0 and
          // info.stats.last_month_listeners > 0, but DTO shows 0 — something is
          // being lost on the host. If both are undefined/null — Yandex doesn't
          // return these fields for this artist.
          try {
            console.log('[ya-music-plugin getArtist] brief-info:', {
              externalId: externalId,
              artistKeys: info.artist ? Object.keys(info.artist) : null,
              likes_count: info.artist ? info.artist.likes_count : null,
              counts: info.artist ? info.artist.counts : null,
              has_stats: !!info.stats,
              statsKeys: info.stats ? Object.keys(info.stats) : null,
              last_month_listeners: info.stats ? info.stats.last_month_listeners : null,
            });
          } catch (e) {}
          // info.stats contains last_month_listeners — pass through to DTO,
          // to populate monthlyListeners (Plugin API v12).
          var artist = artistToDto(info.artist || { id: externalId, name: '' }, { stats: info.stats });
          try {
            console.log('[ya-music-plugin getArtist] DTO:', {
              externalId: artist.externalId,
              name: artist.name,
              subscribersCount: artist.subscribersCount,
              monthlyListeners: artist.monthlyListeners,
            });
          } catch (e) {}
          artist.subscribed = !!(subSet && subSet[String(externalId)]);
          // Fallback to popularTracks if /tracks returned empty.
          var topTracks = fullTracks.length ? fullTracks
            : tracksToDto(info.popularTracks || []);
          // Fallback to info.albums from brief-info if direct-albums returned empty
          // (some artists — e.g. pure featuring — may not have
          // their own direct-albums).
          var albums = fullAlbums.length ? fullAlbums
            : (info.albums || []).map(albumToDto).filter(Boolean);
          // ALBUM_PLAN Session 5 — Bug 3 fix (Plugin API v21).
          // direct-albums / info.albums sometimes return Album objects without
          // coverUri / trackCount (part-of-featuring releases, collaborations).
          // Fill missing fields via batch POST /albums (same path as
          // getAlbumsBrief — with 10-min albumBriefCache). Reference:
          // yandex-music-api/_client/albums.py:24 — albums() → POST /albums
          // body 'album-ids'. Won't break anything: if album already has title
          // and coverUrl — leave as-is; hydrator only runs for "empty" ones.
          var missingIds = [];
          for (var mi = 0; mi < albums.length; mi++) {
            var alb = albums[mi];
            if (!alb || !alb.externalId) continue;
            if (!alb.coverUrl || !alb.trackCount) {
              missingIds.push(alb.externalId);
            }
          }
          if (missingIds.length) {
            return getAlbumsBrief(missingIds).then(function (fullList) {
              var byId = {};
              for (var bi = 0; bi < fullList.length; bi++) {
                var f = fullList[bi];
                if (f && f.externalId) byId[f.externalId] = f;
              }
              var merged = albums.map(function (a) {
                var hit = a && a.externalId ? byId[a.externalId] : null;
                if (!hit) return a;
                // Merge policy: don't overwrite already populated fields.
                return {
                  externalId: a.externalId,
                  source: a.source || hit.source,
                  title: a.title || hit.title,
                  artists: (a.artists && a.artists.length) ? a.artists : hit.artists,
                  coverUrl: a.coverUrl || hit.coverUrl,
                  coverUrlSmall: a.coverUrlSmall || hit.coverUrlSmall,
                  releaseDate: a.releaseDate || hit.releaseDate,
                  trackCount: a.trackCount || hit.trackCount || 0,
                  type: a.type || hit.type,
                  likedAt: a.likedAt != null ? a.likedAt : hit.likedAt
                };
              });
              return finishGetArtist(artist, topTracks, merged, token);
            }, function () {
              return finishGetArtist(artist, topTracks, albums, token);
            });
          }
          return finishGetArtist(artist, topTracks, albums, token);
        });
      });
    });
  }

  // Helper (ALBUM_PLAN Session 5): finalize getArtist response after (opt.)
  // batch hydration of albums. Extracted to avoid duplicating
  // stream warming + cacheHints between hydrated/non-hydrated branches.
  function finishGetArtist(artist, topTracks, albums, token) {
    for (var wi = 0; wi < Math.min(3, topTracks.length); wi++) {
      var c = streamCache[streamCacheKey(topTracks[wi].externalId, qualityCache || QUALITY_DEFAULT)];
      if (!c || (Date.now() - c.fetchedAt) >= STREAM_TTL_MS) {
        fetchStreamInfo(topTracks[wi].externalId, token, qualityCache || QUALITY_DEFAULT);
      }
    }
    return {
      artist: artist,
      topTracks: topTracks,
      albums: albums,
      cacheHints: { freshTtlMs: 10 * 60 * 1000 }
    };
  }

  // getLikeStates → batch hydration of liked/disliked track states.
  // Plugin API v20 (LIKES_FIX_PLAN, capability 'likeStatus'). Host calls
  // this for tracks encountered outside the library (HomeView, SearchView,
  // PlaylistView, etc.), so UI shows correct hearts without
  // extra server requests. Reads pre-loaded in-memory sets
  // likedTrackIds/dislikedTrackIds (populated in ensureLikedIds once
  // per session via GET /users/{uid}/likes/tracks and .../dislikes/tracks,
  // see yandex-music-api/yandex_music/_client/likes.py: users_likes_tracks
  // and users_dislikes_tracks). Returns Record<externalId, 0|1|2>:
  // 0 = neutral, 1 = liked, 2 = disliked. Does NOT modify server state.
  function getLikeStates(externalIds) {
    if (!Array.isArray(externalIds) || externalIds.length === 0) {
      return Promise.resolve({});
    }
    return loadToken().then(function (tok) {
      if (!tok) return {};
      // ensureLikedIds — idempotent loader (see above). First call
      // fetches /users/{uid}/likes/tracks + /dislikes/tracks; subsequent
      // resolve instantly from in-memory cache.
      return ensureLikedIds(tok).then(function () {
        var out = {};
        for (var i = 0; i < externalIds.length; i++) {
          var id = String(externalIds[i]);
          if (!id) continue;
          if (likedTrackIds && likedTrackIds[id]) out[id] = 1;
          else if (dislikedTrackIds && dislikedTrackIds[id]) out[id] = 2;
          else out[id] = 0;
        }
        return out;
      }, function () { return {}; });
    }, function () { return {}; });
  }

  // ===================================================================
  // ALBUM_PLAN Session 5 — Plugin API v21: `setAlbumLike(externalId, liked, clientOpId)`.
  // Capability `albumLike`. Album like mutation via Yandex endpoints.
  // Reference (yandex-music-api/yandex_music/client.py):
  //   :2186-2193 — users_likes_albums_add → _like_action('album', ids, remove=False)
  //   :2223-2229 — users_likes_albums_remove → _like_action('album', ids, remove=True)
  //   :2098-2115 — _like_action → POST /users/{uid}/likes/albums/{add-multiple|remove}
  //     form-body: `album-ids`=<id>. The form key literally has a hyphen.
  // Idempotency via shared opIdSeen (TTL 1 hour). After successful
  // mutation, invalidate local caches (likedAlbumsCache, albumBriefCache),
  // so the next getAlbum/getLibrary returns fresh state.
  // Network error → throw — host saves in outbox for retry (PLUG_THREE).
  // ===================================================================
  function setAlbumLike(externalId, liked, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      try { API.log && API.log.info && API.log.info('[YandexMusic] setAlbumLike dedup', clientOpId); } catch (e) {}
      return Promise.resolve({});
    }
    return withToken(function (token) {
      return loadUid().then(function (uid) {
        if (!uid) throw new Error(t('error.notAuthorized'));
        var action = liked ? 'add-multiple' : 'remove';
        var extIdStr = String(externalId);
        return ymPost('/users/' + encodeURIComponent(uid) +
          '/likes/albums/' + action, token,
          { 'album-ids': extIdStr }).then(function () {
          // Invalidate local caches — next call will re-fetch fresh data.
          invalidateLibraryCache('albums');
          if (albumBriefCache && albumBriefCache[extIdStr]) {
            delete albumBriefCache[extIdStr];
          }
          markOpIdSeen(clientOpId);
          try { console.log('[YandexMusic] setAlbumLike OK', extIdStr, liked); } catch (e) {}
          return {};
        }, function (e) {
          try { API.log && API.log.warn && API.log.warn('[YandexMusic] setAlbumLike failed:', String((e && e.message) || e)); } catch (_) {}
          throw e;
        });
      });
    });
  }

  // setArtistLike → subscribe/unsubscribe to artist (likes/artists). Mirrors
  // setLike for tracks, but for object_type=artist. Updates local cache
  // likedArtistIds so subsequent getArtist immediately reflects state.
  // clientOpId (opt.): UUID from host outbox for idempotency on retries.
  function setArtistLike(externalId, liked, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      try { API.log && API.log.info && API.log.info('[YandexMusic] setArtistLike dedup', clientOpId); } catch (e) {}
      return Promise.resolve({});
    }
    return withToken(function (token) {
      return loadUid().then(function (uid) {
        if (!uid) throw new Error(t('error.notAuthorized'));
        var action = liked ? 'add-multiple' : 'remove';
        return ymPost('/users/' + encodeURIComponent(uid) +
          '/likes/artists/' + action, token,
          { 'artist-ids': String(externalId) }).then(function () {
          var key = String(externalId);
          if (likedArtistIds) {
            if (liked) likedArtistIds[key] = true; else delete likedArtistIds[key];
          }
          invalidateLibraryCache('artists');
          markOpIdSeen(clientOpId);
          return {};
        }, function (e) {
          try { API.log && API.log.warn && API.log.warn('[YandexMusic] setArtistLike failed:', String((e && e.message) || e)); } catch (_) {}
          throw e;
        });
      });
    });
  }

  // getPlaylist → playlist metadata + tracks.
  function getPlaylist(externalId) {
    return withToken(function (token) {
      var parts = splitPlaylistId(externalId);
      var uid = parts.uid;
      var kind = parts.kind;
      var pathUid = uid || '';
      return ymGet('/users/' + encodeURIComponent(pathUid) +
        '/playlists/' + encodeURIComponent(kind), token).then(function (pl) {
        var tracks = [];
        var arr = pl.tracks || [];
        for (var i = 0; i < arr.length; i++) {
          var item = arr[i];
          var tr = item && item.track ? item.track : item;
          var dto = trackToDto(tr);
          if (dto && dto.externalId) tracks.push(dto);
        }
        // Pre-warm first 3 tracks so playback starts instantly.
        var qp = qualityCache || QUALITY_DEFAULT;
        for (var wi = 0; wi < Math.min(3, tracks.length); wi++) {
          var c = streamCache[streamCacheKey(tracks[wi].externalId, qp)];
          if (!c || (Date.now() - c.fetchedAt) >= STREAM_TTL_MS) {
            fetchStreamInfo(tracks[wi].externalId, token, qp);
          }
        }
        return { playlist: playlistToDto(pl), tracks: tracks };
      });
    });
  }

  // getHistory → recently played tracks via /music-history.
  //
  // Correct endpoint is GET /music-history?fullModelsCount=N (see
  // yandex-music-api/_client/music_history.py). Response shape:
  //   { historyTabs: [{ groups: [{ tracks: [{ type, data: { itemId: {trackId,albumId},
  //     fullModel: Track } }] }] }] }
  // With fullModelsCount > 0 tracks come with embedded full model
  // (data.fullModel) — no hydration needed. If fullModel is absent (server
  // returned only itemId), collect ids and hydrate via /tracks.
  function getHistory(opts) {
    opts = opts || {};
    return withToken(function (token) {
      return ymGet('/music-history?fullModelsCount=' + HYDRATE_LIMIT, token)
        .then(function (result) {
          var tracks = [];
          var fallbackIds = [];
          var tabs = (result && result.historyTabs) || [];
          outer:
          for (var t = 0; t < tabs.length; t++) {
            var groups = (tabs[t] && tabs[t].items) || [];
            for (var g = 0; g < groups.length; g++) {
              var items = (groups[g] && groups[g].tracks) || [];
              for (var i = 0; i < items.length; i++) {
                if (tracks.length + fallbackIds.length >= HYDRATE_LIMIT) break outer;
                var item = items[i];
                if (!item || item.type !== 'track') continue;
                var d = item.data || {};
                var full = d.fullModel;
                if (full && (full.id != null)) {
                  var dto = trackToDto(full);
                  if (dto && dto.externalId) tracks.push(dto);
                } else {
                  var iid = d.itemId || {};
                  var tid = iid.trackId;
                  if (tid != null) {
                    var aid = iid.albumId;
                    fallbackIds.push(aid != null
                      ? String(tid) + ':' + String(aid) : String(tid));
                  }
                }
              }
            }
          }
          if (!fallbackIds.length) return { items: tracks, nextOffset: null };
          return hydrateTracks(fallbackIds, token).then(function (hydrated) {
            return { items: tracks.concat(hydrated), nextOffset: null };
          });
        }, function () {
          return { items: [], nextOffset: null };
        });
    });
  }

  // Hydrate full track objects from a list of track ids (/tracks endpoint).
  // IMPORTANT: /tracks endpoint accepts POST with form-urlencoded track-ids
  // (see yandex-music-api _batch.py: self._request.post). GET doesn't work,
  // which caused hydration to return empty (bug: "Liked" was not displayed).
  function hydrateTracks(ids, token) {
    if (!ids.length) return Promise.resolve([]);
    var slice = ids.slice(0, HYDRATE_LIMIT);
    return ymPost('/tracks', token, { 'track-ids': slice, 'with-positions': 'false' })
      .then(function (arr) { return tracksToDto(arr || []); });
  }

  // getLyrics → synced/plain lyrics for a track when available.
  // IMPORTANT: /tracks/{id}/lyrics endpoint requires signed request (timeStamp+sign,
  // HMAC-SHA256, see signLyricsRequest). Without it Yandex returns error, lyrics
  // won't load and lyrics button in NowPlaying stays disabled. The text
  // lives at downloadUrl as plain LRC — fetch via fetchText (NOT fetchJson,
  // otherwise JSON.parse throws on LRC text).
  function getLyrics(externalId) {
    return withToken(function (token) {
      return signLyricsRequest(externalId).then(function (sig) {
        var path = '/tracks/' + encodeURIComponent(externalId) +
            '/lyrics?format=LRC' +
            '&timeStamp=' + encodeURIComponent(sig.timeStamp) +
            '&sign=' + encodeURIComponent(sig.sign);
        return ymGet(path, token).then(function (info) {
          if (!info) return null;
          var url = info.downloadUrl || (info.lyrics && info.lyrics.downloadUrl);
          if (!url) {
            var plain = info.lyrics && (info.lyrics.text || info.lyrics.fullLyrics);
            return plain ? { plain: plain } : null;
          }
          return fetchText(url).then(function (text) {
            text = text || '';
            // LRC has timestamps; expose as synced if it looks like LRC.
            if (/\[\d{1,2}:\d{2}/.test(text)) return { synced: text, plain: text };
            return text ? { plain: text } : null;
          }, function () { return null; });
        }, function () { return null; });
      });
    });
  }

  // Hydrate ALL given ids in batches of HYDRATE_LIMIT (sequentially to
  // avoid overwhelming the API). Needed for "Liked" where full list is important —
  // otherwise track count and "Liked" start show incorrect numbers (only first 50).
  function hydrateTracksAll(ids, token) {
    if (!ids.length) return Promise.resolve([]);
    var batches = [];
    for (var i = 0; i < ids.length; i += HYDRATE_LIMIT) {
      batches.push(ids.slice(i, i + HYDRATE_LIMIT));
    }
    var out = [];
    return batches.reduce(function (p, batch) {
      return p.then(function () {
        return ymPost('/tracks', token, { 'track-ids': batch, 'with-positions': 'false' })
            .then(function (arr) {
              if (!Array.isArray(arr)) {
                console.warn('[YandexMusic] /tracks batch non-array:',
                  JSON.stringify(arr).slice(0, 200));
              }
              out = out.concat(tracksToDto(arr || []));
            },
                function (e) {
                  console.warn('[YandexMusic] /tracks batch failed:',
                    String((e && e.message) || e));
                });
      });
    }, Promise.resolve()).then(function () { return out; });
  }

  // ----- library page cache (for getLibraryPage) -----
  // TTL — 5 minutes as a safeguard against staleness. Invalidated on mutations
  // (setLike/setArtistLike) and on logout (see logout()).
  var LIBRARY_CACHE_TTL_MS = 5 * 60 * 1000;
  var likedTrackIdsList = null;       // { ids: [String], fetchedAt: Number }
  var likedAlbumsCache = null;        // { items: [Dto], fetchedAt: Number }
  var likedArtistsCache = null;       // { items: [Dto], fetchedAt: Number }
  var likedPlaylistsCache = null;     // { items: [Dto], fetchedAt: Number }

  function isCacheFresh(c) {
    return c && (Date.now() - c.fetchedAt) < LIBRARY_CACHE_TTL_MS;
  }

  function invalidateLibraryCache(kind) {
    if (!kind || kind === 'liked') likedTrackIdsList = null;
    if (!kind || kind === 'albums') likedAlbumsCache = null;
    if (!kind || kind === 'artists') likedArtistsCache = null;
    if (!kind || kind === 'playlists') likedPlaylistsCache = null;
  }

  // HOT_RELOAD (Plugin API): host passes `opts.refresh === true` on
  // pull-to-refresh / refresh button in MyAlbumsView. In this case we must
  // reset ALL local collection/like caches so the next network
  // request returns fresh data (e.g. if the user liked a track
  // in the official Yandex app — the plugin wouldn't know and without reset
  // would serve stale cache until TTL expiry or logout).
  function resetAllLibraryCachesForRefresh() {
    likedTrackIdsList = null;
    likedAlbumsCache = null;
    likedArtistsCache = null;
    likedPlaylistsCache = null;
    // ID caches for likes/dislikes (ensureLikedIds/ensureLikedArtistIds/...).
    // Without resetting them, trackToDto/artistToDto/... continue to set old
    // liked/disliked in all outputs (home/album/artist/...).
    likedTrackIds = null;
    dislikedTrackIds = null;
    likedArtistIds = null;
    likedPlaylistIds = null;
  }

  // getLibraryPage(kind, opts) → { items, nextOffset }.
  // Contract: see providerTypes.ts → ProviderHandlers.getLibraryPage.
  // Main win: for 'liked' only the requested slice of ids is hydrated
  // (1 batch <=50), not all 500+ tracks like in getLibrary. The id list
  // (fast request without hydration) is cached for 5 minutes.
  function getLibraryPage(kind, opts) {
    opts = opts || {};
    var offset = Math.max(0, opts.offset | 0);
    var limit = Math.max(1, Math.min(opts.limit | 0 || 50, 200));
    // HOT_RELOAD: host asks to ignore cache and re-fetch data.
    if (opts.refresh === true) {
      resetAllLibraryCachesForRefresh();
    }
    return withToken(function (token) {
      return loadUid().then(function (uid) {
        if (!uid) throw new Error(t('error.notAuthorized'));

        if (kind === 'liked') {
          var idsP = isCacheFresh(likedTrackIdsList)
            ? Promise.resolve(likedTrackIdsList.ids)
            : ymGet('/users/' + encodeURIComponent(uid) + '/likes/tracks', token)
                .then(function (res) {
                  var lib = res.library || res;
                  var ids = (lib.tracks || []).map(function (x) {
                    if (x && typeof x === 'object') {
                      var tid = x.id != null ? x.id : x.trackId;
                      return x.albumId != null
                        ? String(tid) + ':' + String(x.albumId) : String(tid);
                    }
                    return String(x);
                  });
                  likedTrackIdsList = { ids: ids, fetchedAt: Date.now() };
                  return ids;
                });
          return idsP.then(function (ids) {
            var total = ids.length;
            var slice = ids.slice(offset, offset + limit);
            if (!slice.length) return { items: [], nextOffset: null, total: total };
            return ymPost('/tracks', token,
              { 'track-ids': slice, 'with-positions': 'false' })
              .then(function (arr) {
                var out = tracksToDto(arr || []);
                for (var i = 0; i < out.length; i++) {
                  out[i].liked = true;
                  out[i].disliked = false;
                }
                var next = offset + slice.length;
                return {
                  items: out,
                  nextOffset: next < total ? next : null,
                  // C-0: total = length of id list (cheaply known without hydration).
                  total: total
                };
              });
          });
        }

        if (kind === 'albums') {
          // ALBUM_PLAN Session 4 — same hydration as in getLibrary('albums').
          // See comment there; here we use the 5-min likedAlbumsCache.
          var aP = isCacheFresh(likedAlbumsCache)
            ? Promise.resolve(likedAlbumsCache.items)
            : ymGet('/users/' + encodeURIComponent(uid) + '/likes/albums', token)
                .then(function (arr) {
                  var likes = arr || [];
                  var order = [];
                  var likedAtById = Object.create(null);
                  for (var i = 0; i < likes.length; i++) {
                    var x = likes[i];
                    var al = (x && x.album) ? x.album : x;
                    if (!al || al.id == null) continue;
                    var id = String(al.id);
                    order.push(id);
                    var ts = x && x.timestamp;
                    var lat = null;
                    if (typeof ts === 'string' && ts) {
                      var parsed = Date.parse(ts);
                      if (!isNaN(parsed)) lat = parsed;
                    } else if (typeof ts === 'number') {
                      lat = ts;
                    }
                    likedAtById[id] = lat;
                  }
                  if (!order.length) {
                    likedAlbumsCache = { items: [], fetchedAt: Date.now() };
                    return [];
                  }
                  var BATCH = 50;
                  var batches = [];
                  for (var b = 0; b < order.length; b += BATCH) batches.push(order.slice(b, b + BATCH));
                  var byId = Object.create(null);
                  return batches.reduce(function (p, batch) {
                    return p.then(function () {
                      return ymPost('/albums', token, { 'album-ids': batch })
                        .then(function (resp) {
                          var list = (resp && resp.albums) ? resp.albums
                            : (Array.isArray(resp) ? resp : []);
                          for (var k = 0; k < list.length; k++) {
                            var full = list[k];
                            if (full && full.id != null) byId[String(full.id)] = full;
                          }
                        }, function (e) {
                          try {
                            console.warn('[YandexMusic] getLibraryPage(albums) hydrate batch failed:',
                              String((e && e.message) || e));
                          } catch (_) {}
                        });
                    });
                  }, Promise.resolve()).then(function () {
                    var items = [];
                    for (var j = 0; j < order.length; j++) {
                      var oid = order[j];
                      var full = byId[oid];
                      if (!full) {
                        var raw = likes[j];
                        full = (raw && raw.album) ? raw.album : raw;
                      }
                      var dto = albumToDto(full, { likedAt: likedAtById[oid] });
                      if (dto) items.push(dto);
                    }
                    likedAlbumsCache = { items: items, fetchedAt: Date.now() };
                    return items;
                  });
                });
          return aP.then(function (items) {
            var slice = items.slice(offset, offset + limit);
            var next = offset + slice.length;
            return {
              items: slice,
              nextOffset: next < items.length ? next : null,
              total: items.length
            };
          });
        }

        if (kind === 'artists') {
          // ARTISTISTS_VIEW_PLAN Session 3: ?with-timestamps=True gives Like.timestamp
          // (see yandex-music-api/_client/likes.py:411). Map to likedAt (epoch ms),
          // sort DESC (newest likes first), mark subscribed:true
          // (response /likes/artists contains only subscribed artists).
          // Photo/listener hydration happens lazily on the page via getArtistsBrief.
          //
          // ARTISTISTS_VIEW_PLAN Session 5: timing cold start vs cached.
          // Yandex `/likes/artists` has NO server-side pagination (see
          // yandex-music-api/_client/likes.py:389-411 — only with-timestamps,
          // no page/page_size/if_modified_since_revision). So synthetic
          // pagination on the plugin side: 1 request for full list + slice by cache.
          var cacheHit = isCacheFresh(likedArtistsCache);
          var perfLabel = '[YandexMusic] getLibraryPage(artists) ' +
            (cacheHit ? 'cached' : 'cold') +
            ' offset=' + offset + ' limit=' + limit;
          try { console.time(perfLabel); } catch (_) {}
          var arP = cacheHit
            ? Promise.resolve(likedArtistsCache.items)
            : ymGet('/users/' + encodeURIComponent(uid) +
                '/likes/artists?with-timestamps=true', token)
                .then(function (arr) {
                  var items = (arr || []).map(function (x) {
                    // x — Like { artist, timestamp } or Artist itself (old format).
                    var ar = x.artist || x;
                    var ts = x.timestamp;
                    var likedAt = null;
                    if (typeof ts === 'string' && ts) {
                      var parsed = Date.parse(ts);
                      if (!isNaN(parsed)) likedAt = parsed;
                    } else if (typeof ts === 'number') {
                      likedAt = ts;
                    }
                    return artistToDto(ar, { likedAt: likedAt, fromLikes: true });
                  }).filter(Boolean);
                  // Sort likedAt DESC; null/0 at the end.
                  items.sort(function (a, b) {
                    var la = (a.likedAt != null) ? a.likedAt : -Infinity;
                    var lb = (b.likedAt != null) ? b.likedAt : -Infinity;
                    return lb - la;
                  });
                  likedArtistsCache = { items: items, fetchedAt: Date.now() };
                  try { console.log('[YandexMusic] likedArtistsCache filled: total=' + items.length); } catch (_) {}
                  return items;
                });
          return arP.then(function (items) {
            var slice = items.slice(offset, offset + limit);
            var next = offset + slice.length;
            // Lazy hydration: if someone on the page has no photoUrl or
            // monthlyListeners=0 — batch via getArtistsBrief, merge
            // back into cache and slice (so host gets hydrated data).
            var idsToHydrate = [];
            for (var i = 0; i < slice.length; i++) {
              var s = slice[i];
              if (!s.photoUrl || !s.monthlyListeners) {
                idsToHydrate.push(s.externalId);
              }
            }
            if (!idsToHydrate.length) {
              try { console.timeEnd(perfLabel); } catch (_) {}
              return {
                items: slice,
                nextOffset: next < items.length ? next : null,
                total: items.length
              };
            }
            return getArtistsBrief(idsToHydrate).then(function (briefs) {
              // Index externalId → brief DTO.
              var byId = {};
              for (var bi = 0; bi < briefs.length; bi++) {
                byId[briefs[bi].externalId] = briefs[bi];
              }
              // Merge: photo/listeners/trackCount from brief, rest
              // keep as-is (likedAt/subscribed/name).
              for (var k = 0; k < slice.length; k++) {
                var hit = byId[slice[k].externalId];
                if (!hit) continue;
                if (hit.photoUrl) slice[k].photoUrl = hit.photoUrl;
                if (hit.photoUrlSmall) slice[k].photoUrlSmall = hit.photoUrlSmall;
                if (hit.monthlyListeners) slice[k].monthlyListeners = hit.monthlyListeners;
                if (hit.subscribersCount) slice[k].subscribersCount = hit.subscribersCount;
                if (hit.trackCount) slice[k].trackCount = hit.trackCount;
              }
              // Also update the cache so repeated calls to the same
              // page don't trigger brief again.
              if (likedArtistsCache && likedArtistsCache.items) {
                for (var m = 0; m < likedArtistsCache.items.length; m++) {
                  var cit = likedArtistsCache.items[m];
                  var ch = byId[cit.externalId];
                  if (!ch) continue;
                  if (ch.photoUrl) cit.photoUrl = ch.photoUrl;
                  if (ch.photoUrlSmall) cit.photoUrlSmall = ch.photoUrlSmall;
                  if (ch.monthlyListeners) cit.monthlyListeners = ch.monthlyListeners;
                  if (ch.subscribersCount) cit.subscribersCount = ch.subscribersCount;
                  if (ch.trackCount) cit.trackCount = ch.trackCount;
                }
              }
              try { console.timeEnd(perfLabel); } catch (_) {}
              return {
                items: slice,
                nextOffset: next < items.length ? next : null,
                total: items.length
              };
            }, function () {
              // Hydration failed — return slice as-is, host will fallback.
              try { console.timeEnd(perfLabel); } catch (_) {}
              return {
                items: slice,
                nextOffset: next < items.length ? next : null,
                total: items.length
              };
            });
          });
        }

        if (kind === 'playlists') {
          var pP = isCacheFresh(likedPlaylistsCache)
            ? Promise.resolve(likedPlaylistsCache.items)
            : ymGet('/users/' + encodeURIComponent(uid) + '/playlists/list', token)
                .then(function (arr) {
                  var items = (arr || []).map(playlistToDto).filter(Boolean);
                  likedPlaylistsCache = { items: items, fetchedAt: Date.now() };
                  return items;
                });
          return pP.then(function (items) {
            var slice = items.slice(offset, offset + limit);
            var next = offset + slice.length;
            return {
              items: slice,
              nextOffset: next < items.length ? next : null,
              total: items.length
            };
          });
        }

        return { items: [], nextOffset: null, total: 0 };
      });
    });
  }

  // getLibrary → user's liked tracks / albums / playlists / artists.
  // HOT_RELOAD: second argument `opts.refresh === true` resets local
  // caches before network request (used by host on pull-to-refresh).
  function getLibrary(kind, opts) {
    if (opts && opts.refresh === true) {
      resetAllLibraryCachesForRefresh();
    }
    return withToken(function (token) {
      return loadUid().then(function (uid) {
        if (!uid) throw new Error(t('error.notAuthorized'));
        if (kind === 'liked') {
          return ymGet('/users/' + encodeURIComponent(uid) + '/likes/tracks', token)
            .then(function (res) {
              var lib = res.library || res;
              var ids = (lib.tracks || []).map(function (x) {
                // likes/tracks returns TrackShort { id, albumId } — take id
                // (or trackId:albumId if albumId exists, like in music-history).
                if (x && typeof x === 'object') {
                  var tid = x.id != null ? x.id : x.trackId;
                  return x.albumId != null
                    ? String(tid) + ':' + String(x.albumId) : String(tid);
                }
                return String(x);
              });
              console.log('[YandexMusic] getLibrary liked: ids=', ids.length,
                'sample=', ids.slice(0, 3));
              // Full liked list (all batches) so the counter and "Liked"
              // start reflects the real count, not just the first 50.
              return hydrateTracksAll(ids, token).then(function (out) {
                // Every track in "Liked" collection is by definition liked.
                // Force liked:true (not relying on the fact that
                // likedTrackIds warmed up before hydration) — otherwise trackToDto
                // returns liked:false, download writes provider_downloads.liked=0,
                // and offline "Liked" (MyAlbumsView/PlaylistView, WHERE liked=1)
                // would be empty.
                for (var i = 0; i < out.length; i++) {
                  out[i].liked = true;
                  out[i].disliked = false;
                }
                console.log('[YandexMusic] getLibrary liked: hydrated=', out.length);
                return out;
              });
            });
        }
        if (kind === 'albums') {
          // ALBUM_PLAN Session 4 — Bug 1 fix (Plugin API v21).
          // Yandex GET /users/{uid}/likes/albums returns Like objects of form
          // {album:{id, ...minimum}, timestamp} (see yandex-music-api/_client/likes.py:368
          // — users_likes_albums → _get_likes('album')). Plugin must hydrate
          // ProviderAlbum to full form (title, coverUrl, trackCount) via
          // batch POST /albums (album-ids=...), otherwise MyAlbumsView renders empty
          // cards. Reference: yandex-music-api/_client/albums.py:24 — albums().
          var albumsT0 = Date.now();
          return ymGet('/users/' + encodeURIComponent(uid) + '/likes/albums', token)
            .then(function (arr) {
              var likes = arr || [];
              // Extract id + timestamp into Map (for sorting/likedAt).
              var order = [];
              var likedAtById = Object.create(null);
              for (var i = 0; i < likes.length; i++) {
                var x = likes[i];
                var al = (x && x.album) ? x.album : x;
                if (!al || al.id == null) continue;
                var id = String(al.id);
                order.push(id);
                var ts = x && x.timestamp;
                var lat = null;
                if (typeof ts === 'string' && ts) {
                  var parsed = Date.parse(ts);
                  if (!isNaN(parsed)) lat = parsed;
                } else if (typeof ts === 'number') {
                  lat = ts;
                }
                likedAtById[id] = lat;
              }
              if (!order.length) return [];
              // Batches of 50 via POST /albums (album-ids=...).
              var BATCH = 50;
              var batches = [];
              for (var b = 0; b < order.length; b += BATCH) batches.push(order.slice(b, b + BATCH));
              var byId = Object.create(null);
              return batches.reduce(function (p, batch) {
                return p.then(function () {
                  return ymPost('/albums', token, { 'album-ids': batch })
                    .then(function (resp) {
                      var list = (resp && resp.albums) ? resp.albums
                        : (Array.isArray(resp) ? resp : []);
                      for (var k = 0; k < list.length; k++) {
                        var full = list[k];
                        if (full && full.id != null) byId[String(full.id)] = full;
                      }
                    }, function (e) {
                      try {
                        console.warn('[YandexMusic] getLibrary(albums) hydrate batch failed:',
                          String((e && e.message) || e));
                      } catch (_) {}
                    });
                });
              }, Promise.resolve()).then(function () {
                var out = [];
                for (var j = 0; j < order.length; j++) {
                  var oid = order[j];
                  var full = byId[oid];
                  // Fallback to minimal object from /likes/albums if /albums didn't return it.
                  if (!full) {
                    var raw = likes[j];
                    full = (raw && raw.album) ? raw.album : raw;
                  }
                  var dto = albumToDto(full, { likedAt: likedAtById[oid] });
                  if (dto) out.push(dto);
                }
                try {
                  console.log('[YandexMusic] getLibrary(albums): total=' + out.length +
                    ' hydrated=' + Object.keys(byId).length +
                    ' took=' + (Date.now() - albumsT0) + 'ms');
                } catch (_) {}
                return out;
              });
            });
        }
        if (kind === 'artists') {
          return ymGet('/users/' + encodeURIComponent(uid) + '/likes/artists', token)
            .then(function (arr) {
              return (arr || []).map(function (x) {
                return artistToDto(x.artist || x);
              }).filter(Boolean);
            });
        }
        if (kind === 'playlists') {
          return ymGet('/users/' + encodeURIComponent(uid) + '/playlists/list', token)
            .then(function (arr) {
              return (arr || []).map(playlistToDto).filter(Boolean);
            });
        }
        // DISLIKES_PLAN (Plugin API v18): kind 'dislikes' — list of tracks with
        // with "Not recommended" mark. Symmetric to 'liked' branch, but via
        // endpoint /users/{uid}/dislikes/tracks. Verification with yandex-music-api:
        // yandex_music/_client/likes.py:471 (users_dislikes_tracks) →
        // _get_dislikes('track') → GET /users/{uid}/dislikes/tracks →
        // TracksList.de_json(result.get('library')) — library.tracks structure
        // identical to likes/tracks (id-only TrackShort { id, albumId, timestamp }).
        // Full metadata is pulled by batch-fetch via hydrateTracksAll
        // (same utility as for 'liked').
        if (kind === 'dislikes') {
          try { API.log && API.log.info && API.log.info('[YandexMusic] getLibrary dislikes: BEGIN uid=' + uid); } catch (_) {}
          return ymGet('/users/' + encodeURIComponent(uid) + '/dislikes/tracks', token)
            .then(function (res) {
              // Log raw response structure to understand what format
              // /users/{uid}/dislikes/tracks comes in (API may have changed).
              try {
                var rawKeys = res && typeof res === 'object' ? Object.keys(res) : null;
                var libObj = res && (res.library || res);
                var libKeys = libObj && typeof libObj === 'object' ? Object.keys(libObj) : null;
                var trackCount = (libObj && Array.isArray(libObj.tracks)) ? libObj.tracks.length : -1;
                API.log && API.log.info && API.log.info(
                  '[YandexMusic] getLibrary dislikes raw: keys=' + JSON.stringify(rawKeys) +
                  ' libKeys=' + JSON.stringify(libKeys) +
                  ' tracks.length=' + trackCount
                );
                if (libObj && Array.isArray(libObj.tracks) && libObj.tracks.length > 0) {
                  API.log && API.log.info && API.log.info(
                    '[YandexMusic] getLibrary dislikes sample[0]: ' + JSON.stringify(libObj.tracks[0])
                  );
                }
              } catch (_) {}
              var lib = res.library || res;
              var ids = (lib.tracks || []).map(function (x) {
                if (x && typeof x === 'object') {
                  var tid = x.id != null ? x.id : x.trackId;
                  return x.albumId != null
                    ? String(tid) + ':' + String(x.albumId) : String(tid);
                }
                return String(x);
              });
              try { API.log && API.log.info && API.log.info('[YandexMusic] getLibrary dislikes: ids=' + ids.length + ' sample=' + JSON.stringify(ids.slice(0, 3))); } catch (_) {}
              // Warm local dislikedTrackIds cache in case
              // ensureLikesLoaded hasn't run yet — subsequent enrichments
              // of cards (disliked: !!dislikedTrackIds[extId]) will be consistent.
              if (!dislikedTrackIds) dislikedTrackIds = {};
              for (var k = 0; k < ids.length; k++) {
                // id may be composite "trackId:albumId" — for cache we take
                // the bare trackId (same key that setDislike uses).
                var rawId = String(ids[k]).split(':')[0];
                dislikedTrackIds[rawId] = true;
              }
              if (!ids.length) {
                try { API.log && API.log.warn && API.log.warn('[YandexMusic] getLibrary dislikes: EMPTY response from /users/' + uid + '/dislikes/tracks'); } catch (_) {}
                return [];
              }
              return hydrateTracksAll(ids, token).then(function (out) {
                // Every track in the "Dislikes" collection is by definition disliked.
                // Force disliked:true, liked:false (mutually
                // exclusive states in Yandex and in shadow-state provider_likes_state).
                for (var i = 0; i < out.length; i++) {
                  out[i].disliked = true;
                  out[i].liked = false;
                }
                try { API.log && API.log.info && API.log.info('[YandexMusic] getLibrary dislikes: hydrated=' + out.length); } catch (_) {}
                return out;
              });
            }, function (err) {
              try { API.log && API.log.warn && API.log.warn('[YandexMusic] getLibrary dislikes FAILED: ' + String((err && err.message) || err)); } catch (_) {}
              throw err;
            });
        }
        return [];
      });
    });
  }

  // setLike → add/remove a track from the user's likes. Updates local
  // likedTrackIds cache so subsequent outputs immediately reflect the new state.
  // clientOpId (opt.): UUID from host outbox for idempotency (see opIdSeen).
  function setLike(externalId, liked, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      try { API.log && API.log.info && API.log.info('[YandexMusic] setLike dedup', clientOpId); } catch (e) {}
      return Promise.resolve({});
    }
    return withToken(function (token) {
      return loadUid().then(function (uid) {
        if (!uid) throw new Error(t('error.notAuthorized'));
        var action = liked ? 'add-multiple' : 'remove';
        return ymPost('/users/' + encodeURIComponent(uid) +
          '/likes/tracks/' + action, token,
          { 'track-ids': String(externalId) }).then(function () {
          var key = String(externalId);
          if (likedTrackIds) {
            if (liked) likedTrackIds[key] = true; else delete likedTrackIds[key];
          }
          // Like removes dislike (mutually exclusive states in Yandex).
          if (liked && dislikedTrackIds) delete dislikedTrackIds[key];
          // Invalidate "Liked" page cache — next
          // fetch will re-request current id list.
          invalidateLibraryCache('liked');
          markOpIdSeen(clientOpId);
          return {};
        }, function (e) {
          try { API.log && API.log.warn && API.log.warn('[YandexMusic] setLike failed:', String((e && e.message) || e)); } catch (_) {}
          throw e;
        });
      });
    });
  }

  // setDislike → add/remove a track from the user's dislikes. Syncs
  // local dislikedTrackIds cache.
  // clientOpId (opt.): UUID from host outbox for idempotency (see opIdSeen).
  function setDislike(externalId, disliked, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      try { API.log && API.log.info && API.log.info('[YandexMusic] setDislike dedup', clientOpId); } catch (e) {}
      return Promise.resolve({});
    }
    return withToken(function (token) {
      return loadUid().then(function (uid) {
        if (!uid) throw new Error(t('error.notAuthorized'));
        var action = disliked ? 'add-multiple' : 'remove';
        return ymPost('/users/' + encodeURIComponent(uid) +
          '/dislikes/tracks/' + action, token,
          { 'track-ids': String(externalId) }).then(function () {
          var key = String(externalId);
          if (dislikedTrackIds) {
            if (disliked) dislikedTrackIds[key] = true; else delete dislikedTrackIds[key];
          }
          // Dislike removes like.
          if (disliked && likedTrackIds) delete likedTrackIds[key];
          markOpIdSeen(clientOpId);
          return {};
        }, function (e) {
          try { API.log && API.log.warn && API.log.warn('[YandexMusic] setDislike failed:', String((e && e.message) || e)); } catch (_) {}
          throw e;
        });
      });
    });
  }

  // ----- streaming -----
  // Cache key — `externalId:quality`, so switching quality level
  // doesn't return old URL with wrong bitrate. setQualityPref resets
  // entire streamCache on setting change.
  var streamCache = {};    // cacheKey → { info, fetchedAt }
  var streamPending = {};  // cacheKey → Promise (in-flight prefetch/resolve)

  function streamCacheKey(externalId, quality) {
    return String(externalId) + ':' + (quality || QUALITY_DEFAULT);
  }

  // Resolves quality level for a specific call. Priority:
  //   1. opts.quality (if host explicitly passed) — 'low'|'normal'|'high'
  //      or number (bitrate) → maps to nearest level.
  //   2. qualityCache — current user setting in plugin UI.
  //   3. QUALITY_DEFAULT.
  function resolveQuality(opts) {
    var q = opts && opts.quality;
    if (typeof q === 'string' && QUALITY_LEVELS.indexOf(q) >= 0) return q;
    if (typeof q === 'number') {
      var best = QUALITY_DEFAULT, bestD = Infinity;
      for (var k in QUALITY_BITRATE) {
        var d = Math.abs(QUALITY_BITRATE[k] - q);
        if (d < bestD) { best = k; bestD = d; }
      }
      return best;
    }
    return qualityCache || QUALITY_DEFAULT;
  }

  // Selects mp3 download-info variant for the desired quality level.
  // Strategy: exact bitrate match → else nearest available.
  // If requested (codec=mp3 + bitrate) is unavailable — degrade to
  // nearest and log warn (analogous to InvalidBitrateError from yandex-music-api/
  // yandex_music/exceptions.py: requested bitrate not served by Yandex).
  function pickDownloadInfo(list, quality) {
    if (!Array.isArray(list) || !list.length) return null;
    var target = QUALITY_BITRATE[quality] || QUALITY_BITRATE[QUALITY_DEFAULT];

    var mp3s = [];
    for (var i = 0; i < list.length; i++) {
      var di = list[i];
      if (di.codec && di.codec !== 'mp3') continue;
      if (di.preview) continue;
      mp3s.push(di);
    }
    if (!mp3s.length) return list[0];

    // Exact match.
    for (var j = 0; j < mp3s.length; j++) {
      if ((mp3s[j].bitrateInKbps || 0) === target) return mp3s[j];
    }

    // Nearest available bitrate to target.
    var best = mp3s[0];
    var bestDelta = Math.abs((best.bitrateInKbps || 0) - target);
    for (var k = 1; k < mp3s.length; k++) {
      var d = Math.abs((mp3s[k].bitrateInKbps || 0) - target);
      if (d < bestDelta) { best = mp3s[k]; bestDelta = d; }
    }
    try {
      API.log && API.log.warn && API.log.warn(
        '[YandexMusic] InvalidBitrate: requested mp3@' + target +
        ' kbps unavailable, falling back to mp3@' + (best.bitrateInKbps || '?') + ' kbps');
    } catch (e) {}
    return best;
  }

  // Build the signed mp3 URL from the download-info XML/JSON payload.
  function buildMp3Url(di) {
    var host = di.host;
    var path = di.path;            // begins with '/'
    var ts = di.ts;
    var s = di.s;
    // sign = md5(SALT + path[1:] + s)
    var sign = md5(STREAM_SALT + path.substr(1) + s);
    return 'https://' + host + '/get-mp3/' + sign + '/' + ts + path;
  }

  // Core stream resolution. Returns a shared promise so concurrent calls
  // (prefetch + user click) join the same in-flight request instead of
  // starting duplicate requests. Cache keyed by (externalId, quality)
  // so switching quality level doesn't return old URL.
  //
  // Session 5 (FIX_PROVIDER_MUSIC.md): on auth errors (HTTP 401 / Yandex
  // 'not-allowed' / 'session-expired') invalidate streamCache[cacheKey]
  // and reset tokenCache → next call re-reads token from secure
  // storage and won't return stale URL. Without this, user gets
  // cyclic 403/401 after OAuth token expiry.
  function isAuthError(err) {
    var msg = String((err && err.message) || err || '').toLowerCase();
    return msg.indexOf('not-allowed') >= 0 ||
      msg.indexOf('session-expired') >= 0 ||
      msg.indexOf('unauthorized') >= 0 ||
      msg.indexOf('invalid-oauth-token') >= 0 ||
      lastHttpStatus === 401 || lastHttpStatus === 403;
  }

  function fetchStreamInfo(externalId, token, quality) {
    var q = quality || qualityCache || QUALITY_DEFAULT;
    var cacheKey = streamCacheKey(externalId, q);
    if (streamPending[cacheKey]) return streamPending[cacheKey];
    var p = ymGet('/tracks/' + encodeURIComponent(externalId) +
      '/download-info', token).then(function (list) {
      var di = pickDownloadInfo(list, q);
      if (!di || !di.downloadInfoUrl) throw new Error(t('error.noStream'));
      // direct=true means downloadInfoUrl is already the signed mp3 URL — skip
      // the second round-trip to the download descriptor.
      if (di.direct) {
        return {
          url: di.downloadInfoUrl,
          mimeType: 'audio/mpeg',
          headers: { 'User-Agent': STREAM_USER_AGENT },
          expiresAt: Date.now() + STREAM_TTL_MS,
          bitrateKbps: di.bitrateInKbps || null,
          quality: q
        };
      }
      var sep = di.downloadInfoUrl.indexOf('?') >= 0 ? '&' : '?';
      return fetchJson(di.downloadInfoUrl + sep + 'format=json').then(function (meta) {
        if (!meta || !meta.host || !meta.path) throw new Error(t('error.noStream'));
        // IMPORTANT: signed get-mp3 URL is self-contained — the signature in the
        // URL is the authorization. X-Yandex-Music-Client header is needed
        // only for api.music.yandex.net, NOT for the mp3 CDN host.
        // User-Agent passed in info.headers: after Session 1 (PLUG_FIX_PLAN.md)
        // host became provider-agnostic and no longer sets Yandex-UA itself.
        // These headers only apply to the native stream proxy
        // (plugin_register_stream → reqwest), not in webview <audio>.
        return {
          url: buildMp3Url(meta),
          mimeType: 'audio/mpeg',
          headers: { 'User-Agent': STREAM_USER_AGENT },
          expiresAt: Date.now() + STREAM_TTL_MS,
          bitrateKbps: di.bitrateInKbps || null,
          quality: q
        };
      });
    }).then(function (info) {
      delete streamPending[cacheKey];
      streamCache[cacheKey] = { info: info, fetchedAt: Date.now() };
      return info;
    }, function (err) {
      delete streamPending[cacheKey];
      // Session 5: cache invalidation on auth errors. Don't worry about 401/403
      // — next resolveStream/prefetchStream will do a fresh fetch
      // of download-info with potentially new token (after OAuth refresh).
      if (isAuthError(err)) {
        try {
          delete streamCache[cacheKey];
          tokenCache = null;  // forces loadToken to re-read from secure storage
          console.warn('[plugin/perf] resolveStream: auth error → cache invalidated', String(err && err.message || err));
        } catch (e) {}
      }
      throw err;
    });
    streamPending[cacheKey] = p;
    return p;
  }

  // prefetchStream — called by the app on hover / next-track-known.
  // Pre-warms streamCache so resolveStream returns instantly from cache.
  // Uses the currently selected quality level (qualityCache).
  function prefetchStream(externalId) {
    var q = qualityCache || QUALITY_DEFAULT;
    var cacheKey = streamCacheKey(externalId, q);
    var cached = streamCache[cacheKey];
    if (cached && (Date.now() - cached.fetchedAt) < STREAM_TTL_MS) return;
    if (streamPending[cacheKey]) return;
    loadToken().then(function (tok) {
      if (!tok) return;
      fetchStreamInfo(externalId, tok, q);
    });
  }

  // resolveStream → { url, mimeType, expiresAt, bitrateKbps, quality }.
  // IMPORTANT: side effect — sends play-audio (start) when playback begins.
  // resolveStream is called by host right before track playback starts,
  // so it's a reliable point to record "trackStarted" in Yandex history.
  // opts.quality (opt.) — override quality level for a specific
  // call (e.g. host wants to download at an explicitly set quality).
  function resolveStream(externalId, opts) {
    // [plugin/perf] Session 1 — resolveStream latency instrumentation.
    // Measure total time from call to info received; separately cache hit
    // and MISS (full network fetch download-info + decrypt).
    // See FIX_PROVIDER_MUSIC.md → Session 1.
    var __perfT0 = Date.now();

    // Session 5 (FIX_PROVIDER_MUSIC.md): decouple play-audio start from hot
    // path. Previously sendPlayAudio ran synchronously and its microtasks
    // (loadToken → loadUid → possible POST /tracks to hydrate album-id →
    // POST /play-audio) competed with fetch download-info for the event loop
    // of the worker. Via setTimeout(..., 0) start is sent AFTER
    // the plugin returned url to the host — saving -30..-80ms for the user.
    // Listening history is still recorded (start + delayed end
    // via PLAY_END_DELAY_MS = 35s).
    setTimeout(function () {
      try {
        sendPlayAudio(externalId, 'start', 0);
        schedulePlayAudioEnd(externalId);
      } catch (e) {
        try { console.warn('[YandexMusic] play-audio defer failed', String((e && e.message) || e)); } catch (e2) {}
      }
    }, 0);
    var q = resolveQuality(opts);
    var cacheKey = streamCacheKey(externalId, q);
    var cached = streamCache[cacheKey];
    if (cached && (Date.now() - cached.fetchedAt) < STREAM_TTL_MS) {
      console.log('[plugin/perf] resolveStream extId=' + externalId +
        ' total=' + (Date.now() - __perfT0) + 'ms cache=HIT q=' + q);
      return Promise.resolve(cached.info);
    }
    if (streamPending[cacheKey]) {
      console.log('[plugin/perf] resolveStream extId=' + externalId +
        ' total=' + (Date.now() - __perfT0) + 'ms cache=INFLIGHT q=' + q);
      return streamPending[cacheKey];
    }
    return loadToken().then(function (tok) {
      if (!tok) throw new Error(t('error.notAuthorized'));
      var __perfFetchT0 = Date.now();
      return fetchStreamInfo(externalId, tok, q).then(function (info) {
        console.log('[plugin/perf] resolveStream extId=' + externalId +
          ' total=' + (Date.now() - __perfT0) + 'ms fetch=' +
          (Date.now() - __perfFetchT0) + 'ms cache=MISS q=' + q);
        return info;
      }, function (err) {
        console.log('[plugin/perf] resolveStream extId=' + externalId +
          ' total=' + (Date.now() - __perfT0) + 'ms cache=MISS FAILED');
        throw err;
      });
    });
  }

  // ===================================================================
  // Rotor / Radio — "My Wave" (provider-agnostic `radio` capability).
  //
  // Mapping to Yandex rotor: "My Wave" station = `user:onyourwave` (see
  // yandex-music-api/_client/radio.py). The stream is obtained via
  //   GET /rotor/station/{station}/tracks?settings2=true[&queue=<lastTrackId>]
  // and returns { sequence: [{ track }], batchId }. Chain continuation —
  // repeated call with queue=<id of last delivered track>. Additionally
  // we send feedback (radioStarted/trackStarted/trackFinished), like
  // official clients do, so Yandex's algorithm adapts the output.
  //
  // Host calls getRadio() on wave start and repeatedly on scroll —
  // plugin remembers batchId/last track in rotorState, so seed
  // only needs to be passed once (or omitted — default "My Wave").
  // ===================================================================
  var WAVE_STATION = 'user:onyourwave';
  // Active radio chain state: { station, batchId, lastTrackId }.
  var rotorState = null;
  // Stable identifier for radio source (for `from` feedback).
  var ROTOR_FROM = 'izum-music-app';

  // Converts provider seed to Yandex station id.
  // type 'wave'/'onyourwave'/empty → "My Wave"; otherwise `<type>:<externalId>`
  // (e.g. track:123, artist:456, album:789) — general stream mechanism.
  //
  // Plugin API v9 (VIBE_PLAN Session 6): extended for seed.type ∈
  // {track, album, artist, playlist} with optional fallback to
  // track-radio by last contextTrackIds. Returns null if
  // seed can't be converted to a station (then getRadio returns []).
  //
  // Yandex rotor specifics:
  //   - track/album/artist:<id>: universal format, works directly.
  //   - playlist: Yandex ONLY accepts `playlist:<ownerUid>:<kind>` format.
  //     If playlist's externalId is already `<uid>:<kind>` — use it.
  //     Otherwise fallback to track-radio by context's last track (this is
  //     a working solution, verified in the system client — see plan).
  //   - If externalId is absent but contextTrackIds exists — also
  //     track-radio by last track.
  function rotorStationId(seed) {
    seed = seed || {};
    var type = seed.type || 'wave';
    if (type === 'wave' || type === 'onyourwave' || type === 'mywave') {
      return WAVE_STATION;
    }
    var ctx = Array.isArray(seed.contextTrackIds) ? seed.contextTrackIds : [];
    var lastCtx = ctx.length ? String(ctx[ctx.length - 1]) : null;

    if (type === 'playlist') {
      // Yandex playlist station id format: `playlist:<uid>:<kind>`.
      // Plugin's playlist externalId is often already "uid:kind".
      if (seed.externalId && /^\d+:\d+$/.test(String(seed.externalId))) {
        return 'playlist:' + seed.externalId;
      }
      // Fallback: track-radio by context's last track.
      if (lastCtx) return 'track:' + lastCtx;
      return null;
    }
    if (seed.externalId && (type === 'track' || type === 'album' || type === 'artist')) {
      return type + ':' + seed.externalId;
    }
    // Unknown type or no externalId — try track-fallback by context.
    if (lastCtx) return 'track:' + lastCtx;
    return null;
  }

  // Send rotor feedback. batch-id goes as query param, rest —
  // in form-body. Errors are suppressed (feedback not critical for playback).
  function rotorFeedback(station, type, token, opts) {
    opts = opts || {};
    var path = '/rotor/station/' + station + '/feedback';
    if (opts.batchId) path += '?batch-id=' + encodeURIComponent(opts.batchId);
    var params = { type: type, timestamp: Date.now() / 1000 };
    if (opts.trackId != null) params.trackId = opts.trackId;
    if (opts.from) params.from = opts.from;
    if (opts.totalPlayedSeconds != null) {
      params.totalPlayedSeconds = opts.totalPlayedSeconds;
    }
    return ymPost(path, token, params).then(function () { return true; },
      function () { return false; });
  }

  // Fetch station track chain. queueTrackId — id of the last delivered
  // track for continuation (chain shift). Returns { tracks, batchId }.
  function rotorFetchTracks(station, token, queueTrackId) {
    var path = '/rotor/station/' + station + '/tracks?settings2=true';
    if (queueTrackId) path += '&queue=' + encodeURIComponent(queueTrackId);
    return ymGet(path, token).then(function (res) {
      var seq = (res && res.sequence) || [];
      var batchId = res && (res.batchId || res.batch_id);
      var tracks = [];
      for (var i = 0; i < seq.length; i++) {
        var node = seq[i];
        var tr = node && node.track ? node.track : node;
        var dto = trackToDto(tr);
        if (dto && dto.externalId) tracks.push(dto);
      }
      return { tracks: tracks, batchId: batchId };
    });
  }

  // getRadio → ProviderTrack[]. First call starts the station (radioStarted),
  // subsequent continue the chain (queue=lastTrackId). Chain state
  // is stored in rotorState, so host doesn't need to pass anything on
  // scroll. Station change (different seed) resets the chain.
  //
  // Plugin API v9 (VIBE_PLAN Session 6): seed can be
  //   { type: 'wave' | 'track' | 'album' | 'artist' | 'playlist',
  //     externalId?, contextTrackIds?, excludeIds? }.
  // - rotorStationId maps seed to station id; if the station can't be
  //   built (no externalId or context) — return [] so host
  //   correctly falls back.
  // - excludeIds (Set of externalIds already queued) — filter from
  //   Yandex response to avoid duplicates.
  // - rotorState.seenIds — local log of already emitted tracks for current
  //   radio session. Reset on station change / invalidateRotorCache.
  //   Complements host's excludeIds: even if host doesn't pass them,
  //   plugin won't re-emit a track already played in this session.
  function getRadio(seed) {
    return withToken(function (token) {
      var station = rotorStationId(seed);
      if (!station) {
        try { console.log('[YandexMusic] getRadio: cannot resolve station for seed', seed); } catch (e) {}
        return [];
      }
      var excludeSet = Object.create(null);
      if (seed && Array.isArray(seed.excludeIds)) {
        for (var ei = 0; ei < seed.excludeIds.length; ei++) {
          var exId = seed.excludeIds[ei];
          if (exId != null) excludeSet[String(exId)] = true;
        }
      }
      var continuing = !!(rotorState && rotorState.station === station &&
        rotorState.lastTrackId);
      // Local seenIds journal: if continuing the same station —
      // take accumulated, otherwise start from scratch (new "My Wave" =
      // new session).
      var seenIds = (continuing && rotorState && rotorState.seenIds)
        ? rotorState.seenIds
        : Object.create(null);

      function fetchAndFilter(queueId) {
        return rotorFetchTracks(station, token, queueId).then(function (res) {
          var rawTracks = res.tracks || [];
          var tracks = [];
          for (var ti = 0; ti < rawTracks.length; ti++) {
            var tr = rawTracks[ti];
            if (!tr || !tr.externalId) continue;
            var key = String(tr.externalId);
            // Double filter: host's excludeIds + local seenIds.
            if (excludeSet[key]) continue;
            if (seenIds[key]) continue;
            tracks.push(tr);
          }
          return { tracks: tracks, rawTracks: rawTracks, batchId: res.batchId };
        });
      }

      var queueTrackId = continuing ? rotorState.lastTrackId : null;
      return fetchAndFilter(queueTrackId).then(function (r1) {
        // If ENTIRE batch was duplicates, but Yandex returned something —
        // advance chain by last raw track and do one retry.
        // This protects against "empty wave" when the server only sent
        // repeats.
        function finalize(res) {
          var tracks = res.tracks;
          var rawTracks = res.rawTracks;
          var newLast = tracks.length
            ? tracks[tracks.length - 1].externalId
            : (rawTracks.length
                ? rawTracks[rawTracks.length - 1].externalId
                : (rotorState && rotorState.lastTrackId));
          // Update seenIds with emitted tracks.
          for (var si = 0; si < tracks.length; si++) {
            if (tracks[si] && tracks[si].externalId != null) {
              seenIds[String(tracks[si].externalId)] = true;
            }
          }
          rotorState = {
            station: station,
            batchId: res.batchId,
            lastTrackId: newLast,
            seenIds: seenIds
          };
          return { tracks: tracks, batchId: res.batchId };
        }

        if (r1.tracks.length === 0 && r1.rawTracks.length > 0) {
          var advanceId = r1.rawTracks[r1.rawTracks.length - 1].externalId;
          try { console.log('[YandexMusic] getRadio: full batch was duplicates, retry with queue=', advanceId); } catch (e) {}
          return fetchAndFilter(advanceId).then(function (r2) {
            // Even if retry is also empty — return what we have,
            // to avoid infinite loops.
            return finalize(r2);
          }, function () { return finalize(r1); });
        }
        return finalize(r1);
      }).then(function (fin) {
        var tracks = fin.tracks;
        var batchId = fin.batchId;

        // Feedback: radio start (only on first station start) + start
        // of first track in batch. Fire-and-forget — don't block output.
        if (!continuing) {
          rotorFeedback(station, 'radioStarted', token,
            { batchId: batchId, from: ROTOR_FROM });
        }
        if (tracks.length) {
          rotorFeedback(station, 'trackStarted', token,
            { batchId: batchId, trackId: tracks[0].externalId });
        }

        // Pre-warm stream of first tracks — instant playback start.
        var qr = qualityCache || QUALITY_DEFAULT;
        for (var wi = 0; wi < Math.min(3, tracks.length); wi++) {
          var c = streamCache[streamCacheKey(tracks[wi].externalId, qr)];
          if (!c || (Date.now() - c.fetchedAt) >= STREAM_TTL_MS) {
            fetchStreamInfo(tracks[wi].externalId, token, qr);
          }
        }
        return tracks;
      }, function (e) {
        // Any network error/invalid station → [] (host will fallback).
        try { console.warn('[YandexMusic] getRadio failed for', station, String((e && e.message) || e)); } catch (e2) {}
        return [];
      });
    });
  }

  // ===================================================================
  // Plugin API v5 — Radio Settings (capability `radioSettings`).
  //
  // Contract:
  //   - getRadioSettings(stationId) → { stationId, presetName, fields[] }.
  //     Pure getter, no mutations. fields[] — localized form fields.
  //   - setRadioSettings(stationId, values) → void. After successful call
  //     MUST invalidate radio chain cache (rotorState=null), so
  //     next getRadio() generates a new chain with applied settings.
  //   - resetRadioSettings(stationId) → void. Symmetric to set with defaults
  //     'all'/'default'/'any' (as in the official Yandex client).
  //
  // Mapping to Yandex rotor (see yandex-music-api/_client/rotor):
  //   GET /rotor/station/{stationId}/info → settings2/restrictions2.
  //   POST /rotor/station/{stationId}/settings3 (form-urlencoded):
  //     moodEnergy=fun&diversity=default&language=any&type=rotor.
  // ===================================================================

  // Yandex rotor defaults — correspond to "neutral" wave with no customization.
  var ROTOR_DEFAULT_VALUES = {
    moodEnergy: 'all',
    diversity: 'default',
    language: 'any'
  };

  // List of enum fields shown to the user. Order matters —
  // host renders UI in this same order (Mood → Variety → Language).
  var ROTOR_ENUM_KEYS = ['moodEnergy', 'diversity', 'language'];

  // Optimistic cache of applied station settings. Map stationId → values.
  // Populated in setRadioSettings AFTER successful POST /settings3, and
  // used in getRadioSettings as override over server settings2.
  // Reason: Yandex /rotor/station/{id}/info may return OLD
  // settings2 for ~5-30 seconds after successful /settings3 (eventual consistency on their
  // side). Without this cache, host sees "jumps" — selected "Fun",
  // pressed Apply, reopened modal → highlight on "All" (old value),
  // 10s later updated to "Fun". Cache lives for TTL_MS, then server
  // is the source of truth.
  var ROTOR_SETTINGS_CACHE_TTL_MS = 60 * 1000;
  var rotorSettingsCache = Object.create(null);

  function setRotorSettingsCache(stationId, values) {
    rotorSettingsCache[stationId] = {
      values: Object.assign({}, values),
      expireAt: Date.now() + ROTOR_SETTINGS_CACHE_TTL_MS
    };
  }
  function getRotorSettingsCache(stationId) {
    var c = rotorSettingsCache[stationId];
    if (!c) return null;
    if (c.expireAt < Date.now()) { delete rotorSettingsCache[stationId]; return null; }
    return c.values;
  }

  // Invalidates the internal active radio chain cache. Called after
  // set/reset so next getRadio() starts a new chain with new
  // settings (otherwise host gets the tail of old chain on old tracks).
  function invalidateRotorCache() {
    rotorState = null;
  }

  // getRadioSettings → { stationId, presetName, fields[] }. Fetches
  // settings2 + restrictions2 from station and builds localized fields.
  // Pure getter — no side-effects on rotorState/cache.
  function getRadioSettings(stationId) {
    return withToken(function (token) {
      // IMPORTANT: stationId WITHOUT encodeURIComponent — Yandex expects colon
      // in path as-is (like rotorFeedback/rotorFetchTracks/settings3 do).
      // encodeURIComponent → 'user%3Aonyourwave' gives empty restrictions and
      // 0 fields in settings modal.
      var path = '/rotor/station/' + stationId + '/info';
      return ymGet(path, token).then(function (data) {
        // /info returns an array of StationResult objects (even for one
        // station it's an array of 1 element). Each StationResult has
        // structure { station: {...metadata, restrictions, restrictions2},
        // settings: {...}, settings2: {...}, adParams: {...} }.
        // We take the first array element (or the object itself — in case
        // the endpoint starts returning a single object in the future).
        var item = Array.isArray(data) ? data[0] : data;
        if (!item) throw new Error('station not found');

        // IMPORTANT: restrictions/restrictions2 live INSIDE item.station,
        // while settings/settings2 — at the top level of item. This is the
        // Yandex rotor API structure (see yandex-music-api/_client/station_result.py
        // and station.py).
        var station = item.station || item;
        var serverCur = item.settings2 || item.settings ||
                  station.settings2 || station.settings || {};
        var restrictions = station.restrictions2 || station.restrictions || {};

        // Apply optimistic cache: values we recently applied
        // via /settings3 take priority over what the server returned in
        // settings2 (because Yandex may return stale data for ~30s after
        // POST). After TTL expires, the cache expires and server again becomes
        // the source of truth.
        var cached = getRotorSettingsCache(stationId);
        var cur = cached ? Object.assign({}, serverCur, cached) : serverCur;

        // Diagnostics: if restrictions are empty — log to console to
        // quickly identify that the endpoint returned wrong data.
        try {
          console.log('[YandexMusic] getRadioSettings raw item keys:',
            Object.keys(item || {}), 'station keys:',
            Object.keys(station || {}), 'restrictions keys:',
            Object.keys(restrictions || {}));
        } catch (e) {}

        // Provider-specific mapping value → material-symbols-rounded icon
        // name. Host renders it left of the label in a chip. If a (key, value)
        // pair has no icon — host simply doesn't render <i>.
        // Yandex rotor values list taken from restrictions2 (see
        // yandex_music/rotor/restrictions.py + value.py).
        var ROTOR_VALUE_ICONS = {
          moodEnergy: {
            all: 'all_inclusive',
            fun: 'sentiment_very_satisfied',     // Fun
            active: 'bolt',                       // Energetic / Active
            calm: 'spa',                          // Calm
            sad: 'sentiment_dissatisfied',        // Sad
            aggressive: 'local_fire_department'   // Aggressive
          },
          diversity: {
            'default': 'tune',
            favorite: 'favorite',                 // Favorite
            popular: 'trending_up',               // Popular
            discover: 'explore'                   // Discover
          },
          language: {
            any: 'language',                      // Any
            ru: 'translate',                      // Russian
            'not-ru': 'public',                   // Foreign
            notRussian: 'public',
            en: 'translate'
          },
          mood: {
            all: 'all_inclusive',
            fun: 'sentiment_very_satisfied',
            calm: 'spa',
            sad: 'sentiment_dissatisfied'
          },
          energy: {
            all: 'all_inclusive',
            active: 'bolt',
            calm: 'spa',
            aggressive: 'local_fire_department'
          }
        };

        var fields = [];
        for (var i = 0; i < ROTOR_ENUM_KEYS.length; i++) {
          var key = ROTOR_ENUM_KEYS[i];
          var r = restrictions[key];
          if (!r || !Array.isArray(r.possibleValues)) continue;
          var iconMap = ROTOR_VALUE_ICONS[key] || {};
          var possible = r.possibleValues.map(function (v) {
            // Localized label for the value; fallback to server-side name.
            var locKey = 'radioSettings.' + key + 'Value.' + v.value;
            var loc = t(locKey);
            var opt = {
              value: v.value,
              label: (loc && loc !== locKey) ? loc : (v.name || v.value)
            };
            var icon = iconMap[v.value];
            if (icon) opt.icon = icon;
            return opt;
          });
          var curVal = cur[key];
          if (curVal == null && possible.length) curVal = possible[0].value;
          fields.push({
            key: key,
            label: t('radioSettings.' + key),
            type: 'enum',
            value: curVal,
            possibleValues: possible
          });
        }

        // presetName — localized name of the current preset. Logic:
        //   1) If Yandex returns server-side customName (only for built-in
        //      presets like "Dancing", "Working" — see StationResult.custom_name
        //      in yandex-music-api) — use it as-is.
        //   2) Otherwise if the user applied custom settings via
        //      settings3 (e.g. moodEnergy=fun), server does NOT fill
        //      custom_name, but settings are actually applied. In this case
        //      synthesize localized name from non-default
        //      values: priority moodEnergy → diversity → language.
        //      This is the "selected wave" (e.g., "Fun"), which
        //      should show in the chip and persist between restarts.
        //   3) If all values are default — null (host hides the chip).
        var presetName = station.customName || station.custom_name ||
                         item.customName || item.custom_name || null;
        if (!presetName) {
          // Find field with non-default value (in priority order).
          for (var pi = 0; pi < ROTOR_ENUM_KEYS.length; pi++) {
            var pk = ROTOR_ENUM_KEYS[pi];
            var pv = cur[pk];
            if (pv == null) continue;
            if (pv === ROTOR_DEFAULT_VALUES[pk]) continue;
            // Take localized label for this specific value.
            var pField = null;
            for (var fi = 0; fi < fields.length; fi++) {
              if (fields[fi].key === pk) { pField = fields[fi]; break; }
            }
            if (pField && Array.isArray(pField.possibleValues)) {
              for (var oi = 0; oi < pField.possibleValues.length; oi++) {
                if (pField.possibleValues[oi].value === pv) {
                  presetName = pField.possibleValues[oi].label;
                  break;
                }
              }
            }
            if (presetName) break;
          }
        }
        try {
          console.log('[YandexMusic] getRadioSettings result', stationId,
            'presetName=', presetName,
            'cur=', JSON.stringify({
              moodEnergy: cur.moodEnergy,
              diversity: cur.diversity,
              language: cur.language
            }));
        } catch (e) {}
        return {
          stationId: stationId,
          presetName: presetName,
          fields: fields
        };
      });
    });
  }

  // setRadioSettings → void. POST /rotor/station/{id}/settings3 with
  // JSON body (Content-Type: application/json). After successful call
  // invalidate rotorState so the next getRadio() starts a new
  // chain with new settings.
  //
  // IMPORTANT (Content-Type): Yandex /rotor/station/{id}/settings3 accepts
  // ONLY application/json. Sending form-urlencoded returns
  // HTTP 415 "unsupported-media-type". The reference yandex-music-api Python
  // client sends this via `self._request.post(url, json=data)` (see
  // yandex-music-api/yandex_music/client.py: rotor_station_settings2),
  // so we use ymPostJson, not ymPost.
  //
  // IMPORTANT: settings3 — FULL replacement of station settings (not PATCH). If
  // the user changed only moodEnergy, other fields must be
  // preserved from current server settings2, otherwise they'll reset to
  // ROTOR_DEFAULT_VALUES and the UI/preset "jumps" to default after apply.
  // So first GET /info, merge values on top of current settings2,
  // then POST /settings3.
  function setRadioSettings(stationId, values) {
    values = values || {};
    return withToken(function (token) {
      // 1. Fetch current settings2 from station (without encode — see invariant).
      var infoPath = '/rotor/station/' + stationId + '/info';
      return ymGet(infoPath, token).then(function (data) {
        var item = Array.isArray(data) ? data[0] : data;
        var station = (item && item.station) || item || {};
        var cur = (item && (item.settings2 || item.settings)) ||
                  station.settings2 || station.settings || {};

        // 2. Merge: priority — values (from user), then cur (server),
        //    then ROTOR_DEFAULT_VALUES (final fallback).
        function pick(key) {
          if (values[key] != null) return values[key];
          if (cur[key] != null) return cur[key];
          return ROTOR_DEFAULT_VALUES[key];
        }

        var path = '/rotor/station/' + stationId + '/settings3';
        var params = {
          moodEnergy: pick('moodEnergy'),
          diversity: pick('diversity'),
          language: pick('language'),
          type: 'rotor'
        };
        try {
          console.log('[YandexMusic] setRadioSettings →', stationId,
            'values=', JSON.stringify(values),
            'cur=', JSON.stringify({
              moodEnergy: cur.moodEnergy,
              diversity: cur.diversity,
              language: cur.language
            }),
            'merged=', JSON.stringify(params));
        } catch (e) {}

        // 3. POST /settings3 with JSON body (see Content-Type invariant above).
        return ymPostJson(path, token, params).then(function (res) {
          try {
            console.log('[YandexMusic] setRadioSettings OK', stationId,
              'res=', JSON.stringify(res).slice(0, 200));
          } catch (e) {}
          // REQUIRED: reset chain cache, otherwise getRadio returns
          // continuation of old chain on old tracks (see invariant v5).
          invalidateRotorCache();
          // Store applied values in optimistic cache — the next
          // getRadioSettings will return them even if /info still returns
          // old settings2 (Yandex eventual consistency).
          setRotorSettingsCache(stationId, {
            moodEnergy: params.moodEnergy,
            diversity: params.diversity,
            language: params.language
          });
          return undefined;
        }, function (e) {
          try {
            console.warn('[YandexMusic] setRadioSettings FAILED', stationId,
              String((e && e.message) || e));
          } catch (e2) {}
          throw e;
        });
      });
    });
  }

  // resetRadioSettings → void. Symmetric to setRadioSettings with default
  // values (neutral wave).
  function resetRadioSettings(stationId) {
    return setRadioSettings(stationId, {
      moodEnergy: ROTOR_DEFAULT_VALUES.moodEnergy,
      diversity: ROTOR_DEFAULT_VALUES.diversity,
      language: ROTOR_DEFAULT_VALUES.language
    });
  }

  // checkOnline → provider-agnostic connectivity check to Yandex.Music backend
  // (capability `network`). Host polls on timer and on events
  // online/offline. Lightweight HEAD request to real provider backend
  // (api.music.yandex.net), not an HTML page. Any HTTP response (even 4xx)
  // is treated as "network alive"; only network error / timeout → false.
  //
  // Changes (fix "request accumulation"):
  // 1. HEAD instead of GET — no body fetching.
  // 2. Real provider endpoint, not ya.ru.
  // 3. Removed Authorization (was leaking token to external domain) and
  //    responseType (parsing HTML as JSON always failed → always false).
  // 4. Timeout raised to 3s (was 1s — false negative on 3G/EDGE).
  // 5. In-flight guard: concurrent calls reuse one promise,
  //    so a "barrage" after waking from sleep doesn't spawn N requests.
  var CHECK_ONLINE_TIMEOUT_MS = 3000;
  var pingInFlight = null;
  function checkOnline() {
    // navigator.onLine in worker reliably signals explicit offline — saves
    // an extra network request, immediately returns false.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return Promise.resolve(false);
    }
    // In-flight guard: if request is already in flight — reuse it.
    if (pingInFlight) return pingInFlight;

    var ping = API.network.fetch('https://api.music.yandex.net/', {
      method: 'HEAD'
    }).then(function () { return true; }, function () { return false; });
    var timeout = new Promise(function (resolve) {
      setTimeout(function () { resolve(false); }, CHECK_ONLINE_TIMEOUT_MS);
    });
    pingInFlight = Promise.race([ping, timeout]).then(function (r) {
      pingInFlight = null;
      return r;
    }, function () {
      pingInFlight = null;
      return false;
    });
    return pingInFlight;
  }

  // onTrackEnded → 1) trackFinished feedback for active radio chain
  // (if rotorState exists), 2) play-audio "end" for Yandex history
  // (if recordHistory is enabled). Fire-and-forget.
  function onTrackEnded(externalId) {
    if (!externalId) return;
    // 1. play-audio end (listening history). Use track duration
    //    as total-played-seconds, since host doesn't pass real played-time.
    sendPlayAudio(externalId, 'end');
    // 2. Rotor feedback (only for active radio chain).
    if (!rotorState || !rotorState.station) return;
    loadToken().then(function (token) {
      if (!token) return;
      var ctx = trackContextCache[externalId] || {};
      rotorFeedback(rotorState.station, 'trackFinished', token, {
        batchId: rotorState.batchId,
        trackId: externalId,
        totalPlayedSeconds: ctx.durationSec || 0
      });
    });
  }

  // ===================================================================
  // Plugin API v10 — Playlist Editing & Follow (capabilities
  // `playlistEdit` and `playlistFollow`).
  //
  // Contract: see PLAYLIST_PLAN.md → "Contracts" and Session 6. All handlers:
  //   - accept optional `clientOpId` (UUID from host outbox) and
  //     are deduplicated via `isOpIdSeen`/`markOpIdSeen`;
  //   - for add/remove/reorder use `playlistRevisionCache` and
  //     `ensurePlaylistRevision`; on "revision-mismatch" do ONE
  //     internal retry with fresh revision (subsequent mismatches fail →
  //     outbox.exponential backoff on host side);
  //   - return `{ externalId, playlist?, revision? }` or specific
  //     payload (deletePlaylist → `{ deleted: true }`).
  // ===================================================================

  // opId cache of real externalIds, so on retry (after network-fail)
  // we return the same externalId as the first call. Without this, a duplicate
  // createPlaylist would create a second playlist in Yandex.
  var opIdResultCache = Object.create(null);
  function rememberOpIdResult(opId, result) {
    if (!opId) return;
    opIdResultCache[opId] = { result: result, expireAt: Date.now() + OP_ID_TTL_MS };
  }
  function recallOpIdResult(opId) {
    if (!opId) return null;
    var c = opIdResultCache[opId];
    if (!c) return null;
    if (c.expireAt < Date.now()) { delete opIdResultCache[opId]; return null; }
    return c.result;
  }

  // 1. createPlaylist({title, visibility}, opId) →
  //    POST /users/{uid}/playlists/create
  function createPlaylist(payload, clientOpId) {
    payload = payload || {};
    if (isOpIdSeen(clientOpId)) {
      var cached = recallOpIdResult(clientOpId);
      if (cached) {
        try { console.log('[YandexMusic] createPlaylist dedup → cached', clientOpId); } catch (e) {}
        return Promise.resolve(cached);
      }
    }
    return withToken(function (token) {
      return loadUid().then(function (uid) {
        if (!uid) throw new Error(t('error.notAuthorized'));
        var title = String(payload.title || 'New playlist').trim();
        var visibility = payload.visibility === 'public' ? 'public' : 'private';
        return ymPost('/users/' + encodeURIComponent(uid) + '/playlists/create',
          token, { title: title, visibility: visibility }).then(function (pl) {
          if (!pl || pl.kind == null) {
            throw new Error('createPlaylist: empty response');
          }
          var dto = playlistToDto(pl);
          var extId = dto.externalId;
          var result = {
            externalId: extId,
            playlist: dto,
            revision: pl.revision
          };
          // Invalidate playlist list cache — next getLibrary
          // will pull fresh list including this playlist.
          invalidateLibraryCache('playlists');
          markOpIdSeen(clientOpId);
          rememberOpIdResult(clientOpId, result);
          try { console.log('[YandexMusic] createPlaylist OK', extId, 'rev=', pl.revision); } catch (e) {}
          return result;
        });
      });
    });
  }

  // 2. renamePlaylist(extId, title, opId) →
  //    POST /users/{ownerUid}/playlists/{kind}/name
  function renamePlaylist(externalId, title, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      var cached = recallOpIdResult(clientOpId);
      if (cached) return Promise.resolve(cached);
    }
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('renamePlaylist: invalid externalId ' + externalId);
      }
      var newTitle = String(title || '').trim();
      if (!newTitle) throw new Error('renamePlaylist: empty title');
      return ymPost('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/name',
        token, { value: newTitle }).then(function (pl) {
        var dto = playlistToDto(pl || {});
        var result = {
          externalId: externalId,
          playlist: dto,
          revision: pl && pl.revision
        };
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        rememberOpIdResult(clientOpId, result);
        try { console.log('[YandexMusic] renamePlaylist OK', externalId, '→', newTitle); } catch (e) {}
        return result;
      });
    });
  }

  // 3. setPlaylistVisibility(extId, visibility, opId) →
  //    POST /users/{ownerUid}/playlists/{kind}/visibility
  function setPlaylistVisibility(externalId, visibility, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      var cached = recallOpIdResult(clientOpId);
      if (cached) return Promise.resolve(cached);
    }
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('setPlaylistVisibility: invalid externalId ' + externalId);
      }
      var v = visibility === 'public' ? 'public' : 'private';
      return ymPost('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/visibility',
        token, { value: v }).then(function (pl) {
        var dto = playlistToDto(pl || { visibility: v });
        var result = {
          externalId: externalId,
          playlist: dto,
          revision: pl && pl.revision
        };
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        rememberOpIdResult(clientOpId, result);
        try { console.log('[YandexMusic] setPlaylistVisibility OK', externalId, '→', v); } catch (e) {}
        return result;
      });
    });
  }

  // 4. deletePlaylist(extId, opId) → POST /users/{ownerUid}/playlists/{kind}/delete
  function deletePlaylist(externalId, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      return Promise.resolve({ deleted: true });
    }
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('deletePlaylist: invalid externalId ' + externalId);
      }
      return ymPost('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/delete',
        token, {}).then(function () {
        delete playlistRevisionCache[externalId];
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        try { console.log('[YandexMusic] deletePlaylist OK', externalId); } catch (e) {}
        return { deleted: true };
      });
    });
  }

  // ===================================================================
  // Plugin API v15 — Extended Playlist Capabilities (USER_PLAYLIST_PLAN.md Phase 2).
  // 10 new handlers, each under its own capability:
  //   - playlistDescription:  setPlaylistDescription
  //   - playlistCover:        uploadPlaylistCover, resetPlaylistCover
  //   - playlistLibraryOrder: reorderUserPlaylists, setPlaylistPinned
  //   - playlistCollaborative: enableCollaborative, disableCollaborative,
  //                            getCollaborativeShareUrl, joinCollaborative,
  //                            leaveCollaborative
  //   - playlistRecommendations: getPlaylistRecommendations
  // All mutations deduplicated via isOpIdSeen/markOpIdSeen (TTL 10 min).
  // ===================================================================

  // capability: playlistDescription
  // POST /users/{ownerUid}/playlists/{kind}/name/description value=<text>
  // (users_playlists_set_description in yandex-music-api).
  function setPlaylistDescription(externalId, description, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      return Promise.resolve({ description: String(description || '') });
    }
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('setPlaylistDescription: invalid externalId ' + externalId);
      }
      var desc = String(description == null ? '' : description);
      return ymPost('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/name/description',
        token, { value: desc }).then(function (pl) {
        var dto = playlistToDto(pl || { uid: p.ownerUid, kind: p.kind, description: desc });
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        try { console.log('[YandexMusic] setPlaylistDescription OK', externalId); } catch (e) {}
        return { description: desc, playlist: dto };
      });
    });
  }

  // capability: playlistCover
  // POST /users/{ownerUid}/playlists/{kind}/cover/upload (multipart/form-data, image).
  // (users_playlists_cover_upload in yandex-music-api).
  // cover: { data: ArrayBuffer | base64-string, mimeType: 'image/jpeg' | ... }
  function uploadPlaylistCover(externalId, cover, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      return Promise.resolve({ coverUrl: null });
    }
    if (!cover || !cover.data) {
      return Promise.reject(new Error('uploadPlaylistCover: empty cover data'));
    }
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('uploadPlaylistCover: invalid externalId ' + externalId);
      }
      var mime = String(cover.mimeType || 'image/jpeg');
      // Decode base64 to Uint8Array (host sends base64 without data:.. prefix).
      var bytes;
      if (typeof cover.data === 'string') {
        var bin;
        try { bin = atob(cover.data); }
        catch (e) { throw new Error('uploadPlaylistCover: invalid base64'); }
        bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else {
        bytes = new Uint8Array(cover.data);
      }
      var blob = new Blob([bytes], { type: mime });
      var form = new FormData();
      form.append('image', blob, 'cover.' + (mime.indexOf('png') >= 0 ? 'png' : (mime.indexOf('webp') >= 0 ? 'webp' : 'jpg')));
      var headers = ymHeaders(token);
      // Don't set Content-Type — FormData will set boundary itself.
      delete headers['Content-Type'];
      var url = API_BASE + '/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/cover/upload';
      return withTimeout(API.network.fetch(url, {
        method: 'POST',
        headers: headers,
        body: form,
        responseType: 'json'
      })).then(unwrap).then(function (json) {
        if (json && json.error) {
          throw new Error(String(json.error.name || json.error.message || 'api-error'));
        }
        var result = (json && json.result !== undefined) ? json.result : json;
        var coverUrl = null;
        if (result) {
          if (typeof result === 'string') coverUrl = result;
          else if (result.cover && result.cover.uri) coverUrl = 'https://' + String(result.cover.uri).replace('%%', '400x400');
          else if (result.uri) coverUrl = 'https://' + String(result.uri).replace('%%', '400x400');
        }
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        try { console.log('[YandexMusic] uploadPlaylistCover OK', externalId, coverUrl); } catch (e) {}
        return { coverUrl: coverUrl, revision: result && result.revision };
      });
    });
  }

  // capability: playlistCover
  // POST /users/{ownerUid}/playlists/{kind}/cover/clear (users_playlists_cover_default).
  function resetPlaylistCover(externalId, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      return Promise.resolve({ coverUrl: null });
    }
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('resetPlaylistCover: invalid externalId ' + externalId);
      }
      return ymPost('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/cover/clear',
        token, {}).then(function (pl) {
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        try { console.log('[YandexMusic] resetPlaylistCover OK', externalId); } catch (e) {}
        return { coverUrl: null, revision: pl && pl.revision };
      });
    });
  }

  // capability: playlistLibraryOrder
  // For each extId in the array at index i, call
  // POST /users/{uid}/playlists/{kind}/position value=<i> in parallel.
  // (users_playlists_set_position in yandex-music-api).
  function reorderUserPlaylists(externalIds, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      return Promise.resolve({ ok: true });
    }
    if (!Array.isArray(externalIds) || externalIds.length === 0) {
      return Promise.reject(new Error('reorderUserPlaylists: empty externalIds'));
    }
    return withToken(function (token) {
      var promises = externalIds.map(function (extId, idx) {
        var p = parsePlaylistExtId(extId);
        if (!p.ownerUid || !p.kind) {
          return Promise.reject(new Error('reorderUserPlaylists: invalid externalId ' + extId));
        }
        return ymPost('/users/' + encodeURIComponent(p.ownerUid) +
          '/playlists/' + encodeURIComponent(p.kind) + '/position',
          token, { value: idx });
      });
      return Promise.all(promises).then(function () {
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        try { console.log('[YandexMusic] reorderUserPlaylists OK', externalIds.length, 'items'); } catch (e) {}
        return { ok: true };
      });
    });
  }

  // capability: playlistLibraryOrder
  // POST /users/{ownerUid}/playlists/{kind}/pinned value=<true|false>
  // (users_playlists_set_pinned in yandex-music-api).
  function setPlaylistPinned(externalId, pinned, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      return Promise.resolve({ pinned: !!pinned });
    }
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('setPlaylistPinned: invalid externalId ' + externalId);
      }
      var v = !!pinned;
      return ymPost('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/pinned',
        token, { value: v ? 'true' : 'false' }).then(function (pl) {
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        try { console.log('[YandexMusic] setPlaylistPinned OK', externalId, '→', v); } catch (e) {}
        return { pinned: v, revision: pl && pl.revision };
      });
    });
  }

  // capability: playlistCollaborative
  // POST /users/{ownerUid}/playlists/{kind}/collective/share → { shareUrl }
  // (users_playlists_collective_share in yandex-music-api).
  function enableCollaborative(externalId, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      return Promise.resolve({ shareUrl: '' });
    }
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('enableCollaborative: invalid externalId ' + externalId);
      }
      return ymPost('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/collective/share',
        token, {}).then(function (result) {
        var shareUrl = '';
        if (result) {
          if (typeof result === 'string') shareUrl = result;
          else if (result.shareUrl) shareUrl = String(result.shareUrl);
          else if (result.url) shareUrl = String(result.url);
        }
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        try { console.log('[YandexMusic] enableCollaborative OK', externalId, shareUrl); } catch (e) {}
        return { shareUrl: shareUrl };
      });
    });
  }

  // capability: playlistCollaborative
  // POST /users/{ownerUid}/playlists/{kind}/collective/share-revoke
  // (users_playlists_collective_share_revoke in yandex-music-api).
  function disableCollaborative(externalId, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      return Promise.resolve({ disabled: true });
    }
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('disableCollaborative: invalid externalId ' + externalId);
      }
      return ymPost('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/collective/share-revoke',
        token, {}).then(function () {
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        try { console.log('[YandexMusic] disableCollaborative OK', externalId); } catch (e) {}
        return { disabled: true };
      });
    });
  }

  // capability: playlistCollaborative (read-only — NOT via outbox)
  // GET /users/{ownerUid}/playlists/{kind} → collective.shareUrl
  function getCollaborativeShareUrl(externalId) {
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('getCollaborativeShareUrl: invalid externalId ' + externalId);
      }
      return ymGet('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind), token).then(function (pl) {
        var url = null;
        if (pl && pl.collective) {
          if (pl.collective.shareUrl) url = String(pl.collective.shareUrl);
          else if (pl.collective.share && pl.collective.share.url) url = String(pl.collective.share.url);
        }
        return { shareUrl: url };
      });
    });
  }

  // capability: playlistCollaborative
  // POST /users/{uid}/playlists/collective/join token=<...> (users_playlists_collective_join).
  // shareUrl contains token in query or path; pass as-is in `url` (Yandex accepts both forms).
  function joinCollaborative(shareUrl, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      return Promise.resolve({ externalId: '' });
    }
    var url = String(shareUrl || '').trim();
    if (!url) return Promise.reject(new Error('joinCollaborative: empty shareUrl'));
    return withToken(function (token) {
      var uid = (statusCache && statusCache.uid) ? String(statusCache.uid) : '';
      if (!uid) throw new Error('joinCollaborative: not authenticated');
      return ymPost('/users/' + encodeURIComponent(uid) +
        '/playlists/collective/join',
        token, { url: url }).then(function (pl) {
        var dto = playlistToDto(pl || {});
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        try { console.log('[YandexMusic] joinCollaborative OK', dto && dto.externalId); } catch (e) {}
        return {
          externalId: dto ? dto.externalId : '',
          playlist: dto
        };
      });
    });
  }

  // capability: playlistCollaborative
  // POST /users/{ownerUid}/playlists/{kind}/collective/leave
  // (users_playlists_collective_leave in yandex-music-api).
  function leaveCollaborative(externalId, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      return Promise.resolve({ left: true });
    }
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('leaveCollaborative: invalid externalId ' + externalId);
      }
      return ymPost('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/collective/leave',
        token, {}).then(function () {
        delete playlistRevisionCache[externalId];
        invalidateLibraryCache('playlists');
        markOpIdSeen(clientOpId);
        try { console.log('[YandexMusic] leaveCollaborative OK', externalId); } catch (e) {}
        return { left: true };
      });
    });
  }

  // capability: playlistRecommendations (read-only — NOT via outbox)
  // GET /users/{ownerUid}/playlists/{kind}/recommendations?limit=<n>
  // (users_playlists_recommendations in yandex-music-api).
  function getPlaylistRecommendations(externalId, opts) {
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      if (!p.ownerUid || !p.kind) {
        throw new Error('getPlaylistRecommendations: invalid externalId ' + externalId);
      }
      var limit = (opts && opts.limit) ? Math.max(1, Math.min(100, Number(opts.limit) | 0)) : 30;
      var path = '/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind) + '/recommendations?limit=' + limit;
      return ymGet(path, token).then(function (res) {
        var tracks = (res && Array.isArray(res.tracks)) ? res.tracks : [];
        var dtos = tracks.map(function (t) {
          // Use existing mapper — getTracksByIds /tracks/{id}/dto
          // not needed, recommendations returns full track objects.
          return (typeof trackToDto === 'function') ? trackToDto(t) : null;
        }).filter(Boolean);
        return {
          tracks: dtos,
          batchId: res && res.batchId ? String(res.batchId) : undefined
        };
      });
    });
  }

  // Helper: POST .../change with diff JSON and revision. Does retry-once on
  // revision-mismatch (re-fetch current revision from getPlaylist).
  function playlistChange(externalId, token, diff, revisionHint) {
    var p = parsePlaylistExtId(externalId);
    var path = '/users/' + encodeURIComponent(p.ownerUid) +
      '/playlists/' + encodeURIComponent(p.kind) + '/change';
    function doPost(rev) {
      return ymPost(path, token, {
        kind: p.kind,
        revision: rev,
        diff: JSON.stringify(diff)
      });
    }
    var revP = (revisionHint != null)
      ? Promise.resolve(revisionHint)
      : ensurePlaylistRevision(externalId, token);
    return revP.then(function (rev) {
      return doPost(rev).then(function (pl) {
        if (pl && pl.revision != null) playlistRevisionCache[externalId] = pl.revision;
        return pl;
      }, function (err) {
        if (!isRevisionMismatch(err)) throw err;
        try { console.warn('[YandexMusic] playlistChange: revision mismatch, retry', externalId); } catch (e) {}
        return ensurePlaylistRevision(externalId, token, true).then(function (fresh) {
          return doPost(fresh).then(function (pl2) {
            if (pl2 && pl2.revision != null) playlistRevisionCache[externalId] = pl2.revision;
            return pl2;
          });
        });
      });
    });
  }

  // 5. addTracksToPlaylist(extId, tracks, {at, revision}, opId) →
  //    POST .../change diff=[{op:'insert', at, tracks:[{id, albumId}]}]
  //
  // PLUGIN API CONTRACT (generic for all plugin providers):
  //   After applying diff, Yandex returns the updated playlist.
  //   Service filters duplicates, unavailable tracks, etc. — actual number
  //   of ADDED tracks may be less than requested.
  //
  //   Host (providerSyncOutbox) uses result.trackCount as authoritative
  //   result and result.addedExternalIds / result.skippedExternalIds for correct
  //   shadow-state handling. MUST NOT return requested ids naively —
  //   this would cause counter desync (see description in PLUGIN_API.md).
  //
  //   Honest-reporting algorithm:
  //   1. Get /change response (pl.tracks may contain current composition).
  //   2. If pl.tracks is absent — fresh GET of playlist.
  //   3. For each requested externalId — check if it's in the composition.
  //      If yes → addedExternalIds, otherwise → skippedExternalIds.
  //   4. trackCount = pl.tracks.length (or pl.trackCount), always returned.
  function addTracksToPlaylist(externalId, tracks, opts, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      var cached = recallOpIdResult(clientOpId);
      if (cached) return Promise.resolve(cached);
    }
    opts = opts || {};
    var trackList = Array.isArray(tracks) ? tracks : [];
    if (!trackList.length) {
      return Promise.resolve({
        revision: playlistRevisionCache[externalId] || 0,
        addedExternalIds: [],
        skippedExternalIds: []
      });
    }
    return withToken(function (token) {
      var diffTracks = trackList.map(function (tr) {
        return {
          id: String(tr.externalId),
          albumId: tr.albumExternalId != null ? String(tr.albumExternalId) : undefined
        };
      });
      var at = opts.at != null ? opts.at : 0;
      var diff = [{ op: 'insert', at: at, tracks: diffTracks }];
      var requestedIds = trackList.map(function (tr) { return String(tr.externalId); });

      return playlistChange(externalId, token, diff, opts.revision).then(function (pl) {
        // Get playlist tracks array: either from /change response, or
        // fresh GET if /change returned only metadata without tracks.
        function resolvePlTracks(plObj) {
          if (plObj && Array.isArray(plObj.tracks)) return Promise.resolve(plObj);
          // Fallback: fetch current playlist.
          var p = parsePlaylistExtId(externalId);
          return ymGet('/users/' + encodeURIComponent(p.ownerUid) +
            '/playlists/' + encodeURIComponent(p.kind), token).then(function (fresh) {
            if (fresh && fresh.revision != null) playlistRevisionCache[externalId] = fresh.revision;
            return fresh || plObj || {};
          }).catch(function () { return plObj || {}; });
        }

        return resolvePlTracks(pl).then(function (plFull) {
          // Extract current set of playlist track ids.
          var presentIds = {};
          var arr = (plFull && Array.isArray(plFull.tracks)) ? plFull.tracks : [];
          for (var i = 0; i < arr.length; i++) {
            var t = arr[i];
            // Yandex API: track id may be in t.id, t.trackId or t.track.id.
            var tid = null;
            if (t) {
              if (t.id != null) tid = String(t.id);
              else if (t.trackId != null) tid = String(t.trackId);
              else if (t.track && t.track.id != null) tid = String(t.track.id);
            }
            if (tid) presentIds[tid] = true;
          }

          var addedExternalIds = [];
          var skippedExternalIds = [];
          // If we extracted the current composition — do an honest diff.
          // Otherwise fallback: treat requested as added (old behavior),
          // but trackCount still returns correctly from pl.
          if (arr.length > 0) {
            for (var j = 0; j < requestedIds.length; j++) {
              if (presentIds[requestedIds[j]]) addedExternalIds.push(requestedIds[j]);
              else skippedExternalIds.push(requestedIds[j]);
            }
          } else {
            addedExternalIds = requestedIds.slice();
          }

          var tc;
          if (plFull && plFull.trackCount != null) tc = plFull.trackCount;
          else if (Array.isArray(plFull && plFull.tracks)) tc = plFull.tracks.length;
          else if (pl && pl.trackCount != null) tc = pl.trackCount;
          else if (Array.isArray(pl && pl.tracks)) tc = pl.tracks.length;

          var revision = (plFull && plFull.revision) || (pl && pl.revision) || 0;

          // APP_PLAYLIST_PLAN v17 (Session 7): seamless mutation diff.
          // Build appliedDiff.added — for each requested ref find
          // the corresponding track in current playlist composition and its position.
          // tempId is passed from ref (host-generated, see Session 6),
          // so host (PlaylistView) can match placeholder ↔ real track
          // via __tempId and replace it in-place without DOM remount.
          var appliedDiff;
          try {
            if (arr.length > 0) {
              // Index positions and raw tracks by externalId.
              var idToPos = {};
              var idToRaw = {};
              for (var k = 0; k < arr.length; k++) {
                var rawItem = arr[k];
                var rawTr = (rawItem && rawItem.track) ? rawItem.track : rawItem;
                var rid = null;
                if (rawTr) {
                  if (rawTr.id != null) rid = String(rawTr.id);
                  else if (rawTr.trackId != null) rid = String(rawTr.trackId);
                }
                if (rid && !(rid in idToPos)) {
                  // First occurrence — record position (skip duplicates,
                  // Yandex may return them in collaborative playlists).
                  idToPos[rid] = k;
                  idToRaw[rid] = rawTr;
                }
              }
              var addedItems = [];
              for (var m = 0; m < trackList.length; m++) {
                var ref = trackList[m] || {};
                var rExtId = String(ref.externalId);
                var rawTrack = idToRaw[rExtId];
                if (!rawTrack) continue; // filter matches skippedExternalIds
                var dto = (typeof trackToDto === 'function') ? trackToDto(rawTrack) : null;
                if (!dto) continue;
                addedItems.push({
                  tempId: ref.tempId || undefined,
                  track: dto,
                  position: idToPos[rExtId]
                });
              }
              appliedDiff = {
                added: addedItems,
                trackCount: (typeof tc === 'number') ? tc : arr.length,
                revision: revision
              };
            }
          } catch (eDiff) {
            try { console.warn('[YandexMusic] addTracksToPlaylist appliedDiff build failed:', eDiff); } catch (e) {}
            appliedDiff = undefined;
          }

          var result = {
            revision: revision,
            trackCount: (typeof tc === 'number') ? tc : undefined,
            addedExternalIds: addedExternalIds,
            skippedExternalIds: skippedExternalIds,
            appliedDiff: appliedDiff
          };
          markOpIdSeen(clientOpId);
          rememberOpIdResult(clientOpId, result);
          try {
            console.log('[YandexMusic] addTracksToPlaylist OK', externalId,
              'requested=', requestedIds.length,
              'added=', addedExternalIds.length,
              'skipped=', skippedExternalIds.length,
              'rev=', result.revision, 'tc=', result.trackCount,
              'appliedDiff=', appliedDiff ? appliedDiff.added.length : 'none');
          } catch (e) {}
          return result;
        });
      });
    });
  }

  // 6. removeTracksFromPlaylist(extId, ranges, {revision}, opId) →
  //    POST .../change diff=[{op:'delete', from, to}, ...]
  function removeTracksFromPlaylist(externalId, ranges, opts, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      var cached = recallOpIdResult(clientOpId);
      if (cached) return Promise.resolve(cached);
    }
    opts = opts || {};
    var rangeList = Array.isArray(ranges) ? ranges : [];
    if (!rangeList.length) {
      return Promise.resolve({ revision: playlistRevisionCache[externalId] || 0 });
    }
    return withToken(function (token) {
      // Sort ranges descending by `from` so deletion at the start doesn't
      // shift indices of subsequent ranges (standard pattern).
      var sorted = rangeList.slice().sort(function (a, b) { return b.from - a.from; });
      var diff = sorted.map(function (r) {
        return { op: 'delete', from: r.from, to: r.to };
      });
      // APP_PLAYLIST_PLAN v17 (Session 7): capture externalId+position BEFORE
      // sending the request. Yandex /change deletes by index — so
      // we need the current snapshot of playlist tracks to build
      // appliedDiff.removed: [{externalId, position}].
      var preRemoved = [];
      var preP;
      try {
        var pSnap = parsePlaylistExtId(externalId);
        preP = ymGet('/users/' + encodeURIComponent(pSnap.ownerUid) +
          '/playlists/' + encodeURIComponent(pSnap.kind), token).then(function (preSnap) {
          var preArr = (preSnap && preSnap.tracks) || [];
          for (var si = 0; si < sorted.length; si++) {
            var r = sorted[si];
            for (var idx = r.from; idx < r.to && idx < preArr.length; idx++) {
              var preItem = preArr[idx];
              var preTr = (preItem && preItem.track) ? preItem.track : preItem;
              var preId = null;
              if (preTr) {
                if (preTr.id != null) preId = String(preTr.id);
                else if (preTr.trackId != null) preId = String(preTr.trackId);
              }
              if (preId) preRemoved.push({ externalId: preId, position: idx });
            }
          }
        }, function () { /* swallow — diff will be undefined */ });
      } catch (ePre) { preP = Promise.resolve(); }

      return preP.then(function () {
        return playlistChange(externalId, token, diff, opts.revision).then(function (pl) {
          var tc = (pl && (pl.trackCount != null ? pl.trackCount : (Array.isArray(pl.tracks) ? pl.tracks.length : undefined)));
          var revision = (pl && pl.revision) || 0;

          // APP_PLAYLIST_PLAN v17 (Session 7): appliedDiff.removed for seamless UI.
          // preRemoved was collected before the request. If it failed (preP rejected) —
          // appliedDiff stays undefined and host falls back to refetch.
          var appliedDiff;
          if (preRemoved.length > 0) {
            appliedDiff = {
              removed: preRemoved,
              trackCount: (typeof tc === 'number') ? tc : 0,
              revision: revision
            };
          }

          var result = {
            revision: revision,
            trackCount: (typeof tc === 'number') ? tc : undefined,
            appliedDiff: appliedDiff
          };
          markOpIdSeen(clientOpId);
          rememberOpIdResult(clientOpId, result);
          try {
            console.log('[YandexMusic] removeTracksFromPlaylist OK', externalId,
              'ranges=', sorted.length, 'rev=', result.revision, 'tc=', result.trackCount,
              'appliedDiff=', appliedDiff ? appliedDiff.removed.length : 'none');
          } catch (e) {}
          return result;
        });
      });
    });
  }

  // 7. reorderPlaylistTracks(extId, from, to, insertAt, {revision}, opId) →
  //    Yandex has no "move", emulate as delete + insert. Track source
  //    for insert — fresh fetch of playlist (tracks in range [from, to)).
  function reorderPlaylistTracks(externalId, from, to, insertAt, opts, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      var cached = recallOpIdResult(clientOpId);
      if (cached) return Promise.resolve(cached);
    }
    opts = opts || {};
    return withToken(function (token) {
      var p = parsePlaylistExtId(externalId);
      // Fetch fresh playlist to get current tracks and revision.
      return ymGet('/users/' + encodeURIComponent(p.ownerUid) +
        '/playlists/' + encodeURIComponent(p.kind), token).then(function (pl) {
        var arr = (pl && pl.tracks) || [];
        if (pl && pl.revision != null) playlistRevisionCache[externalId] = pl.revision;
        var slice = arr.slice(from, to);
        if (!slice.length) {
          throw new Error('reorderPlaylistTracks: empty source range');
        }
        // Extract {id, albumId} from each item.
        var moveTracks = slice.map(function (item) {
          var tr = item && item.track ? item.track : item;
          var alb = (tr.albums && tr.albums.length) ? tr.albums[0] : null;
          return {
            id: String(tr.id != null ? tr.id : item.id),
            albumId: alb ? String(alb.id) : undefined
          };
        });
        // Atomic diff: first insert at new position, then delete old
        // range. If insertAt > from, after insert the old range
        // shifts by (to - from); compensate.
        var adjustedFrom = from;
        var adjustedTo = to;
        if (insertAt <= from) {
          adjustedFrom = from + moveTracks.length;
          adjustedTo = to + moveTracks.length;
        }
        var diff = [
          { op: 'insert', at: insertAt, tracks: moveTracks },
          { op: 'delete', from: adjustedFrom, to: adjustedTo }
        ];
        // APP_PLAYLIST_PLAN v17 (Session 7): collect reordered BEFORE request.
        // Each slice element has a known externalId and old position
        // (from + offset). New position — insertAt + offset (with shift
        // if insertAt > from, but host applies diff by externalId, not by
        // index, so it's enough to say "where it should end up" in the final
        // state).
        var preReordered = [];
        for (var si2 = 0; si2 < slice.length; si2++) {
          var sliceItem = slice[si2];
          var sliceTr = (sliceItem && sliceItem.track) ? sliceItem.track : sliceItem;
          var sliceId = null;
          if (sliceTr) {
            if (sliceTr.id != null) sliceId = String(sliceTr.id);
            else if (sliceTr.trackId != null) sliceId = String(sliceTr.trackId);
          }
          if (!sliceId) continue;
          var oldPos = from + si2;
          // Final position: if moving up (insertAt < from), new
          // position = insertAt + si2. If moving down (insertAt > from), after
          // deleting original range, target shifts by (to-from):
          // actual new position = insertAt - (to - from) + si2.
          var newPos = (insertAt <= from)
            ? insertAt + si2
            : insertAt - (to - from) + si2;
          preReordered.push({ externalId: sliceId, from: oldPos, to: newPos });
        }

        return playlistChange(externalId, token, diff, opts.revision != null ? opts.revision : pl.revision)
          .then(function (pl2) {
            var tc = (pl2 && (pl2.trackCount != null ? pl2.trackCount : (Array.isArray(pl2.tracks) ? pl2.tracks.length : undefined)));
            var revision = (pl2 && pl2.revision) || 0;

            var appliedDiff;
            if (preReordered.length > 0) {
              appliedDiff = {
                reordered: preReordered,
                trackCount: (typeof tc === 'number') ? tc : 0,
                revision: revision
              };
            }

            var result = {
              revision: revision,
              trackCount: (typeof tc === 'number') ? tc : undefined,
              appliedDiff: appliedDiff
            };
            markOpIdSeen(clientOpId);
            rememberOpIdResult(clientOpId, result);
            try {
              console.log('[YandexMusic] reorderPlaylistTracks OK', externalId,
                from, '→', insertAt, 'rev=', result.revision, 'tc=', result.trackCount,
                'appliedDiff=', appliedDiff ? appliedDiff.reordered.length : 'none');
            } catch (e) {}
            return result;
          });
      });
    });
  }

  // 8. setPlaylistLike(extId, liked, opId) →
  //    POST /users/{uid}/likes/playlists/{add|remove}
  //    Yandex API (see yandex-music-api/_client/likes.py:
  //    users_likes_playlists_add/remove) accepts path of form
  //    /users/{uid}/likes/playlists/add with body `ids=<ownerUid>:<kind>`.
  function setPlaylistLike(externalId, liked, clientOpId) {
    if (isOpIdSeen(clientOpId)) {
      try { console.log('[YandexMusic] setPlaylistLike dedup', clientOpId); } catch (e) {}
      return Promise.resolve({});
    }
    return withToken(function (token) {
      return loadUid().then(function (uid) {
        if (!uid) throw new Error(t('error.notAuthorized'));
        var action = liked ? 'add' : 'remove';
        return ymPost('/users/' + encodeURIComponent(uid) +
          '/likes/playlists/' + action, token,
          { 'ids': String(externalId) }).then(function () {
          if (likedPlaylistIds) {
            if (liked) likedPlaylistIds[externalId] = true;
            else delete likedPlaylistIds[externalId];
          } else {
            likedPlaylistIds = {};
            if (liked) likedPlaylistIds[externalId] = true;
          }
          invalidateLibraryCache('playlists');
          markOpIdSeen(clientOpId);
          try { console.log('[YandexMusic] setPlaylistLike OK', externalId, liked); } catch (e) {}
          return {};
        }, function (e) {
          try { API.log && API.log.warn && API.log.warn('[YandexMusic] setPlaylistLike failed:', String((e && e.message) || e)); } catch (_) {}
          throw e;
        });
      });
    });
  }


  // ===================================================================
  // Link Resolve (Plugin API v14) — capability `linkResolve`.
  // Parses public music.yandex.{tld} URLs and resolves them to DTOs. Host
  // adapts ProviderTrack/Album/Artist/Playlist via standard
  // providerAdapters; no external differences from other handlers.
  //
  // Supported patterns (per yandex-music-api/yandex_music and public
  // music.yandex.{ru,com,by,kz,uz,...} structure):
  //   - Track:     /album/{albumId}/track/{trackId}
  //   - Album:   /album/{albumId}
  //   - Artist:   /artist/{artistId}
  //   - Playlist: /users/{login}/playlists/{kind}
  // Query parameters (utm_*, from, ...) and trailing slash are allowed.
  // ===================================================================
  var YA_TLD = '(?:ru|com|by|kz|uz|kg|md|tj|tm|am|az|ge|ee|lv|lt|fi)';
  var RE_LINK_TRACK    = new RegExp('^https?://music\\.yandex\\.' + YA_TLD + '/album/(\\d+)/track/(\\d+)/?(?:[?#].*)?$', 'i');
  var RE_LINK_ALBUM    = new RegExp('^https?://music\\.yandex\\.' + YA_TLD + '/album/(\\d+)/?(?:[?#].*)?$', 'i');
  var RE_LINK_ARTIST   = new RegExp('^https?://music\\.yandex\\.' + YA_TLD + '/artist/(\\d+)/?(?:[?#].*)?$', 'i');
  var RE_LINK_PLAYLIST = new RegExp('^https?://music\\.yandex\\.' + YA_TLD + '/users/([^/]+)/playlists/([^/?#]+)/?(?:[?#].*)?$', 'i');

  // Collects unique artist list (top-N) from yandex tracks array
  // of a playlist. Needed for LinkPasteView header. Up to 4 artists in order
  // of first appearance.
  function collectPlaylistArtists(yaTracks, maxCount) {
    var limit = maxCount || 4;
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < yaTracks.length && out.length < limit; i++) {
      var tr = yaTracks[i];
      var arts = (tr && tr.artists) || [];
      for (var j = 0; j < arts.length && out.length < limit; j++) {
        var a = arts[j];
        if (!a || a.id == null) continue;
        var key = String(a.id);
        if (seen[key]) continue;
        seen[key] = true;
        var dto = artistToDto(a);
        if (dto && dto.externalId) out.push(dto);
      }
    }
    return out;
  }

  function handleResolveLink(input) {
    var url = String((input && input.url) || '').trim();
    if (!url) return Promise.reject(new Error('empty-url'));

    // Track: /album/X/track/Y
    var m = url.match(RE_LINK_TRACK);
    if (m) {
      var trackAlbumId = m[1];
      var trackId = m[2];
      return withToken(function (token) {
        return ymGet('/albums/' + encodeURIComponent(trackAlbumId) + '/with-tracks', token)
          .then(function (al) {
            if (!al || al.id == null) {
              return { kind: 'unsupported', reason: 'album-not-found' };
            }
            var album = albumToDto(al);
            // /albums/{id}/with-tracks returns tracks in volumes (array of arrays).
            var tracks = [];
            var volumes = al.volumes || [];
            for (var v = 0; v < volumes.length; v++) {
              var vol = volumes[v] || [];
              for (var t = 0; t < vol.length; t++) tracks.push(vol[t]);
            }
            var ya = null;
            for (var i = 0; i < tracks.length; i++) {
              if (String(tracks[i] && tracks[i].id) === trackId) { ya = tracks[i]; break; }
            }
            if (!ya) return { kind: 'unsupported', reason: 'track-not-in-album' };
            // trackToDto expects a yandex track; album is taken from ya.albums[0],
            // which may be absent in with-tracks payload — we inject it ourselves.
            if (!ya.albums || !ya.albums.length) {
              ya.albums = [{ id: al.id, title: al.title }];
            }
            var trackDto = trackToDto(ya);
            if (!trackDto || !trackDto.externalId) {
              return { kind: 'unsupported', reason: 'track-dto-failed' };
            }
            var artistDtos = [];
            var arts = (ya.artists || []);
            for (var k = 0; k < arts.length; k++) {
              var ad = artistToDto(arts[k]);
              if (ad && ad.externalId) artistDtos.push(ad);
            }
            return { kind: 'track', track: trackDto, artists: artistDtos, album: album };
          });
      });
    }

    // Album: /album/X (without /track/Y)
    m = url.match(RE_LINK_ALBUM);
    if (m) {
      var albumId = m[1];
      return withToken(function (token) {
        // Use /with-tracks to collect ALL artists participating in
        // the album (album-level + per-track featured), not just main
        // album artists. This is needed for LinkPasteView header, which should
        // display all participants, including featured artists on individual tracks.
        return ymGet('/albums/' + encodeURIComponent(albumId) + '/with-tracks', token)
          .then(function (al) {
            if (!al || al.id == null) {
              return { kind: 'unsupported', reason: 'album-not-found' };
            }
            var album = albumToDto(al);
            var artistDtos = [];
            var seen = Object.create(null);
            // 1) Album-level artists — come first, in the order
            // Yandex returns them in the album payload (main artists).
            var albumArts = (al.artists || []);
            for (var i = 0; i < albumArts.length; i++) {
              var a = albumArts[i];
              if (!a || a.id == null) continue;
              var key = String(a.id);
              if (seen[key]) continue;
              seen[key] = true;
              var dto = artistToDto(a);
              if (dto && dto.externalId) artistDtos.push(dto);
            }
            // 2) Additional artists from individual tracks (featured, guests).
            // /with-tracks returns tracks in volumes (array of arrays).
            var volumes = al.volumes || [];
            for (var v = 0; v < volumes.length; v++) {
              var vol = volumes[v] || [];
              for (var t = 0; t < vol.length; t++) {
                var tr = vol[t];
                var trArts = (tr && tr.artists) || [];
                for (var j = 0; j < trArts.length; j++) {
                  var ta = trArts[j];
                  if (!ta || ta.id == null) continue;
                  var tkey = String(ta.id);
                  if (seen[tkey]) continue;
                  seen[tkey] = true;
                  var tdto = artistToDto(ta);
                  if (tdto && tdto.externalId) artistDtos.push(tdto);
                }
              }
            }
            return { kind: 'album', album: album, artists: artistDtos };
          });
      });
    }

    // Artist: /artist/X
    m = url.match(RE_LINK_ARTIST);
    if (m) {
      var artistId = m[1];
      return withToken(function (token) {
        return ymGet('/artists/' + encodeURIComponent(artistId) + '/brief-info', token)
          .then(function (info) {
            var raw = (info && info.artist) || info;
            var artist = artistToDto(raw || { id: artistId, name: '' }, { stats: info && info.stats });
            if (!artist || !artist.externalId) {
              return { kind: 'unsupported', reason: 'artist-not-found' };
            }
            return { kind: 'artist', artist: artist };
          });
      });
    }

    // Playlist: /users/<login>/playlists/<kind>
    m = url.match(RE_LINK_PLAYLIST);
    if (m) {
      var owner = decodeURIComponent(m[1]);
      var kind = decodeURIComponent(m[2]);
      return withToken(function (token) {
        return ymGet('/users/' + encodeURIComponent(owner) +
                     '/playlists/' + encodeURIComponent(kind), token)
          .then(function (pl) {
            if (!pl || pl.kind == null) {
              return { kind: 'unsupported', reason: 'playlist-not-found' };
            }
            var playlist = playlistToDto(pl);
            if (!playlist || !playlist.externalId) {
              return { kind: 'unsupported', reason: 'playlist-dto-failed' };
            }
            // tracks may come as [{track: {...}}] (TrackShort)
            // or [{...}] (full track payload). Normalize.
            var rawTracks = (pl.tracks || []).map(function (x) { return (x && x.track) ? x.track : x; }).filter(Boolean);
            var artists = collectPlaylistArtists(rawTracks, 4);
            return { kind: 'playlist', playlist: playlist, artists: artists };
          });
      });
    }

    // Known domain but unrecognized path → unsupported (not an error).
    if (/music\.yandex\./i.test(url)) {
      return Promise.resolve({ kind: 'unsupported', reason: 'unknown-path' });
    }
    return Promise.reject(new Error('unsupported-domain'));
  }

  // ===================================================================
  // ARTISTISTS_VIEW_PLAN Session 3 — getArtistsBrief (Plugin API v19).
  // Batch hydration of artists via POST /artists with body `artist-ids=ID1,ID2,...`.
  // Verification with yandex-music-api:
  //   _client/artists.py:52 — artists() → _get_list('artist', ids)
  //   _client/_batch.py:91-93 — _request.post(url='/artists', {artist-ids: ids})
  // Returns an array of ProviderArtist DTOs. Used in getLibraryPage('artists')
  // for lazy hydration of photo/listeners on visible page and by host as
  // a standalone handler (if the plugin implements it — see PLUGIN_API v19).
  // ===================================================================
  var BRIEF_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
  var briefCache = Object.create(null); // externalId → { dto, expireAt }

  function getCachedBrief(externalId) {
    var c = briefCache[externalId];
    if (!c) return null;
    if (c.expireAt < Date.now()) { delete briefCache[externalId]; return null; }
    return c.dto;
  }
  function setCachedBrief(externalId, dto) {
    briefCache[externalId] = { dto: dto, expireAt: Date.now() + BRIEF_CACHE_TTL_MS };
  }

  // ===================================================================
  // ALBUM_PLAN Session 4 — Plugin API v21: `getAlbumsBrief(externalIds)`.
  // Batch hydration of ProviderAlbum by externalId. Symmetric to `getArtistsBrief`.
  // Reference: yandex-music-api/_client/albums.py:24 — albums(album_ids)
  //   → _get_list('album', album_ids) → POST /albums body 'album-ids': [...]
  //   (see _client/_batch.py — form field expands to repeated keys).
  // Returns array of ProviderAlbum. Used by host (packages/music/src/
  // plugins/providerAlbumsHydrator.ts) to hydrate underhydrated albums
  // in getArtist().albums and after some plugin couldn't fill
  // title/coverUrl in list response. 404 / deleted albums are skipped.
  // Idempotent: batches of 50; repeated calls give same result (10 min cache).
  // ===================================================================
  var albumBriefCache = Object.create(null); // externalId → { dto, expireAt }

  function getCachedAlbumBrief(externalId) {
    var c = albumBriefCache[externalId];
    if (!c) return null;
    if (c.expireAt < Date.now()) { delete albumBriefCache[externalId]; return null; }
    return c.dto;
  }
  function setCachedAlbumBrief(externalId, dto) {
    albumBriefCache[externalId] = { dto: dto, expireAt: Date.now() + BRIEF_CACHE_TTL_MS };
  }

  function getAlbumsBrief(externalIds) {
    if (!Array.isArray(externalIds) || !externalIds.length) {
      return Promise.resolve([]);
    }
    // Normalize + dedup.
    var ids = [];
    var seen = Object.create(null);
    for (var i = 0; i < externalIds.length; i++) {
      var id = String(externalIds[i] == null ? '' : externalIds[i]);
      if (!id || seen[id]) continue;
      seen[id] = true;
      ids.push(id);
    }
    if (!ids.length) return Promise.resolve([]);

    // Cache.
    var cached = [];
    var missing = [];
    for (var j = 0; j < ids.length; j++) {
      var hit = getCachedAlbumBrief(ids[j]);
      if (hit) cached.push(hit);
      else missing.push(ids[j]);
    }
    if (!missing.length) return Promise.resolve(cached);

    return withToken(function (token) {
      var BATCH = 50;
      var batches = [];
      for (var b = 0; b < missing.length; b += BATCH) batches.push(missing.slice(b, b + BATCH));
      var fetched = [];
      return batches.reduce(function (p, batch) {
        return p.then(function () {
          return ymPost('/albums', token, { 'album-ids': batch })
            .then(function (resp) {
              var list = (resp && resp.albums) ? resp.albums
                : (Array.isArray(resp) ? resp : []);
              for (var k = 0; k < list.length; k++) {
                var dto = albumToDto(list[k]);
                if (dto && dto.externalId) {
                  setCachedAlbumBrief(dto.externalId, dto);
                  fetched.push(dto);
                }
              }
            }, function (e) {
              try {
                console.warn('[YandexMusic] getAlbumsBrief batch failed:',
                  String((e && e.message) || e));
              } catch (_) {}
            });
        });
      }, Promise.resolve()).then(function () {
        return cached.concat(fetched);
      });
    });
  }

  function getArtistsBrief(externalIds) {
    if (!Array.isArray(externalIds) || !externalIds.length) {
      return Promise.resolve([]);
    }
    // Normalize + dedup.
    var ids = [];
    var seen = Object.create(null);
    for (var i = 0; i < externalIds.length; i++) {
      var id = String(externalIds[i] == null ? '' : externalIds[i]);
      if (!id || seen[id]) continue;
      seen[id] = true;
      ids.push(id);
    }
    if (!ids.length) return Promise.resolve([]);

    // First serve from cache; collect missing.
    var cached = [];
    var missing = [];
    for (var j = 0; j < ids.length; j++) {
      var hit = getCachedBrief(ids[j]);
      if (hit) cached.push(hit);
      else missing.push(ids[j]);
    }
    if (!missing.length) return Promise.resolve(cached);

    return withToken(function (token) {
      // Batches of 50 (guard against oversized body / API limits).
      var BATCH = 50;
      var batches = [];
      for (var b = 0; b < missing.length; b += BATCH) {
        batches.push(missing.slice(b, b + BATCH));
      }
      var fetched = [];
      return batches.reduce(function (p, batch) {
        return p.then(function () {
          // POST /artists body: `artist-ids=ID1&artist-ids=ID2&...`
          // (formBody expands array into repeated keys).
          return ymPost('/artists', token, { 'artist-ids': batch })
            .then(function (resp) {
              // Yandex returns { artists: [...] } or just an array (depends on API).
              var list = (resp && resp.artists) ? resp.artists
                : (Array.isArray(resp) ? resp : []);
              for (var k = 0; k < list.length; k++) {
                var dto = artistToDto(list[k]);
                if (dto && dto.externalId) {
                  setCachedBrief(dto.externalId, dto);
                  fetched.push(dto);
                }
              }
            }, function (e) {
              try {
                console.warn('[YandexMusic] getArtistsBrief batch failed:',
                  String((e && e.message) || e));
              } catch (_) {}
            });
        });
      }, Promise.resolve()).then(function () {
        return cached.concat(fetched);
      });
    });
  }

  // ===================================================================
  // Provider registration
  // ===================================================================
  var providerRegistered = false;
  function registerProvider() {
    if (providerRegistered) return;
    if (!API.provider || typeof API.provider.register !== 'function') {
      console.warn('[YandexMusic] provider.register unavailable (API < v4)');
      return;
    }

    // SHARE_CONTENT_PLAN (Plugin API v13) — capability `share`.
    // Generates public canonical Yandex.Music URL for track/album/artist/playlist.
    // Host (useShare) copies the link to clipboard or passes to system
    // share-sheet (Web Share API / NSSharingServicePicker / Intent.ACTION_SEND /
    // UIActivityViewController). Plugin has no direct clipboard access.
    //
    // URL formats (verified against yandex-music-api/yandex_music/{track,album,artist,playlist}):
    //   track:    /album/{albumId}/track/{trackId}   (canonical, with album)
    //             /track/{trackId}                   (fallback, redirects to current album)
    //   album:    /album/{albumId}                   (single = album with type==='single', same URL)
    //   artist:   /artist/{artistId}
    //   playlist: /users/{ownerLogin}/playlists/{playlistKind}
    //             plugin's playlist externalId — "{owner}:{kind}".
    //             Private playlists are link-accessible only to owner — this is acceptable.
    function getShareLink(target) {
      var t = target || {};
      var kind = t.kind;
      var externalId = t.externalId;
      var albumExternalId = t.albumExternalId || null;

      if (!externalId) {
        throw new Error('Yandex getShareLink: externalId is required');
      }

      var base = 'https://music.yandex.ru';
      var id = String(externalId);

      switch (kind) {
        case 'track': {
          if (albumExternalId) {
            return { url: base + '/album/' + String(albumExternalId) + '/track/' + id };
          }
          // /track/{id} redirects to canonical /album/.../track/{id}
          return { url: base + '/track/' + id };
        }
        case 'album':
          return { url: base + '/album/' + id };
        case 'artist':
          return { url: base + '/artist/' + id };
        case 'playlist': {
          // externalId stored as "{owner}:{playlistKind}" (see PLAYLIST_PLAN).
          var parts = id.split(':');
          var owner = parts[0];
          var pk = parts[1];
          if (owner && pk) {
            return { url: base + '/users/' + encodeURIComponent(owner) + '/playlists/' + encodeURIComponent(pk) };
          }
          throw new Error('Yandex getShareLink: playlist share link unavailable (bad externalId format, expected "owner:kind")');
        }
        default:
          throw new Error('Yandex getShareLink: unsupported share kind: ' + String(kind));
      }
    }

    // SHARE_TRACK_PLAN (Plugin API v22) — capability `shareFile`.
    // Returns audio file source for share. Plugin does NOT return bytes itself:
    // returns either {source:'local', localKey} (if file is already in provider_downloads),
    // or {source:'remote', url, headers?} (host will download via
    // plugin_download_to_temp into share_tmp/{taskId}.{ext} temporary directory).
    //
    // Yandex strategy v22:
    //   - Tracks downloaded by plugin via resolveStream + built-in
    //     provider_downloads could theoretically return as local. But Yandex
    //     has no direct host↔plugin API to check local file from background
    //     worker (getProviderDownload is only available on host-side, TS). So
    //     v22 always returns remote — host checks provider_downloads before
    //     calling getShareFile (via ProviderRegistry + tauri/providerDownloadManager)
    //     and bypasses plugin in the local case. Without this short-circuit,
    //     it would cost one extra network fetch of download-info.
    //   - For remote, reuse fetchStreamInfo → same mp3 URL as
    //     for playback (MD5-signed get-mp3, CDN storage.mds.yandex.net).
    //     Content-Type: audio/mpeg; extension always .mp3 (FLAC/AAC on Yandex
    //     only available through separate codec-negotiation, and download-info
    //     is basically mp3). When targeting HQ, opts.quality can be added.
    //
    // Return DTO matches ProviderShareFileRemote in
    // packages/music/src/plugins/providerTypes.ts:
    //   { source:'remote', url, headers?, mimeType?, extension?, fileSize?,
    //     filename?, title?, artist? }
    function getShareFile(target) {
      var tgt = target || {};
      var kind = tgt.kind;
      var externalId = tgt.externalId;

      if (kind !== 'track') {
        return Promise.reject(new Error(
          'Yandex getShareFile: unsupported kind ' + String(kind) +
          ' (v22 supports "track" only)'));
      }
      if (!externalId) {
        return Promise.reject(new Error('Yandex getShareFile: externalId is required'));
      }

      // Stream URL obtained the same way as for playback. TTL 60s
      // is enough to start downloading via plugin_download_to_temp (stream
      // downloads the file in a few seconds/minutes). If Yandex's Content-Length
      // were known, we could pass fileSize, but CDN returns it
      // only in response headers, not in download-info; leave null (modal
      // will show indeterminate or progress based on actual bytes).
      return loadToken().then(function (tok) {
        if (!tok) throw new Error(t('error.notAuthorized'));
        return fetchStreamInfo(externalId, tok, qualityCache || QUALITY_DEFAULT);
      }).then(function (info) {
        if (!info || !info.url) {
          throw new Error('Yandex getShareFile: track stream unavailable');
        }
        return {
          source: 'remote',
          url: info.url,
          // reqwest on host-side will apply these headers. Yandex CDN doesn't require
          // OAuth token for signed mp3 URL, but User-Agent is needed —
          // stock reqwest UA sometimes gets 403 from storage.mds.yandex.net.
          headers: info.headers || { 'User-Agent': STREAM_USER_AGENT },
          mimeType: info.mimeType || 'audio/mpeg',
          extension: 'mp3',
          fileSize: null
          // filename / title / artist not passed — host builds default
          // "<title> - <artist>.mp3" from track metadata that UI already
          // holds in ShareEntity (displayArtists / displayCover / title).
        };
      });
    }

    API.provider.register({
      getHome: getHome,
      search: search,
      getAlbum: getAlbum,
      getAlbumArtists: getAlbumArtists,
      getArtist: getArtist,
      getPlaylist: getPlaylist,
      getHistory: getHistory,
      getLibrary: getLibrary,
      getLibraryPage: getLibraryPage,
      // ARTISTISTS_VIEW_PLAN Session 3 — Plugin API v19 — capability `library` + `artist`.
      // Batch hydration of artists via POST /artists. Used by host for
      // lazy loading of photos/listeners of liked artists on AllArtistsView.
      getArtistsBrief: getArtistsBrief,
      // ALBUM_PLAN Session 4 — Plugin API v21.
      getAlbumsBrief: getAlbumsBrief,
      // ALBUM_PLAN Session 5 — Plugin API v21 — capability `albumLike`.
      setAlbumLike: setAlbumLike,
      getRadio: getRadio,
      getLyrics: getLyrics,
      setLike: setLike,
      setDislike: setDislike,
      setArtistLike: setArtistLike,
      getLikeStates: getLikeStates,
      resolveStream: resolveStream,
      prefetchStream: prefetchStream,
      onTrackEnded: onTrackEnded,
      checkOnline: checkOnline,
      // Plugin API v5 — capability `radioSettings`. Host calls these
      // methods only if the capability is declared in manifest.provider.capabilities.
      getRadioSettings: getRadioSettings,
      setRadioSettings: setRadioSettings,
      resetRadioSettings: resetRadioSettings,
      // Plugin API v10 — capability `playlistEdit` (7 handlers).
      createPlaylist: createPlaylist,
      renamePlaylist: renamePlaylist,
      setPlaylistVisibility: setPlaylistVisibility,
      deletePlaylist: deletePlaylist,
      addTracksToPlaylist: addTracksToPlaylist,
      removeTracksFromPlaylist: removeTracksFromPlaylist,
      reorderPlaylistTracks: reorderPlaylistTracks,
      // Plugin API v10 — capability `playlistFollow`.
      setPlaylistLike: setPlaylistLike,
      // Plugin API v13 — capability `share` (SHARE_CONTENT_PLAN). Returns
      // public canonical Yandex.Music URL. Host copies/shares the link
      // via system share-sheet / clipboard, plugin only generates the URL.
      getShareLink: getShareLink,
      // Plugin API v22 — capability `shareFile` (SHARE_TRACK_PLAN). Returns
      // audio file source ({source:'remote', url, headers, mimeType, extension})
      // — host downloads via plugin_download_to_temp and passes to native share-sheet.
      getShareFile: getShareFile,
      // Plugin API v23 — SHARE_TRACK_PLAN Session 13. Returns user choice
      // of "Share" mode: 'link' | 'file' | 'file_with_link'. Host
      // (`useShare().shareTrack`) delegates to the corresponding branch.
      // Optional method; if absent, host uses default 'link'.
      getShareMode: getShareMode,
      // Plugin API v14 — capability `linkResolve` (LINK_SEARCH_PLAN). Parses
      // public music.yandex.{tld} URL and returns discriminated-union DTO.
      resolveLink: handleResolveLink,
      // Plugin API v15 — Extended Playlist Capabilities (USER_PLAYLIST_PLAN Phase 2).
      // 10 new handlers, each under its own capability:
      setPlaylistDescription: setPlaylistDescription,         // playlistDescription
      uploadPlaylistCover: uploadPlaylistCover,               // playlistCover
      resetPlaylistCover: resetPlaylistCover,                 // playlistCover
      reorderUserPlaylists: reorderUserPlaylists,             // playlistLibraryOrder
      setPlaylistPinned: setPlaylistPinned,                   // playlistLibraryOrder
      enableCollaborative: enableCollaborative,               // playlistCollaborative
      disableCollaborative: disableCollaborative,             // playlistCollaborative
      getCollaborativeShareUrl: getCollaborativeShareUrl,     // playlistCollaborative (read-only)
      joinCollaborative: joinCollaborative,                   // playlistCollaborative
      leaveCollaborative: leaveCollaborative,                 // playlistCollaborative
      getPlaylistRecommendations: getPlaylistRecommendations  // playlistRecommendations (read-only)
    });
    providerRegistered = true;
    console.log('[YandexMusic] provider registered (full handlers, v15 extended playlists)');
  }

  // ===================================================================
  // Login flow + messaging (view ↔ background)
  // ===================================================================
  function login(token) {
    var clean = String(token || '').trim();
    if (!clean) return Promise.reject(new Error(t('error.emptyToken')));
    clean = clean.replace(/^OAuth\s+/i, '').trim();
    return fetchAccountStatus(clean).then(function (status) {
      if (!status.uid) {
        // Diagnostics: show raw /account/status response to understand
        // why uid is empty (anonymous account vs. unexpected response shape).
        var raw = '';
        try { raw = JSON.stringify(lastStatusRaw); } catch (e) { raw = String(lastStatusRaw); }
        console.warn('[YandexMusic] account/status without uid. http=',
          lastHttpStatus, 'raw=', raw);
        throw new Error(t('error.invalidToken') + ' [http=' + lastHttpStatus +
          ' status=' + (raw ? raw.slice(0, 300) : 'null') + ']');
      }
      // IMPORTANT: first write UID/login to persistent storage (cacheAccount),
      // and only then overwrite secure token. setToken() synchronously
      // nulls statusCache → if view reopens before
      // persistent storage fsyncs, getAuthState returns empty account.
      // After setToken restore statusCache so in-memory cache
      // stays continuously valid.
      return cacheAccount(status).then(function () {
        return setToken(clean);
      }).then(function () {
        statusCache = status;
        registerProvider();
        // ADD_NEW_MUSIC_API (auth-change patch): notify host that
        // auth changed → HomeView/MyAlbumsView will reload data.
        // Fire-and-forget: don't block login on this call.
        try {
          if (API.provider && typeof API.provider.notifyAuthChanged === 'function') {
            API.provider.notifyAuthChanged().catch(function () {});
          }
        } catch (_) {}
        API.notifications.show({
          title: t('app.title'),
          body: t('notify.loggedIn', { name: status.displayName || status.login || '' })
        });
        return status;
      });
    });
  }

  function logout() {
    // ADD_NEW_MUSIC_API (auth-change patch): notify host that
    // auth changed (user logged out) → HomeView/MyAlbumsView
    // will reload data (provider stays active but without token).
    // Fire-and-forget: don't block logout on this call.
    try {
      if (API.provider && typeof API.provider.notifyAuthChanged === 'function') {
        API.provider.notifyAuthChanged().catch(function () {});
      }
    } catch (_) {}
    streamCache = {};
    invalidateLibraryCache();
    likedTrackIds = null;
    dislikedTrackIds = null;
    likedArtistIds = null;
    return setToken('').then(function () {
      return Promise.all([
        API.storage.remove(KEY_UID),
        API.storage.remove(KEY_LOGIN)
      ]);
    }).then(function () {
      statusCache = null;
      return {};
    });
  }

  function getAuthState() {
    return loadToken().then(function (tok) {
      if (!tok) return { authorized: false, account: null };
      // Prefer in-memory statusCache: it's populated on login() and
      // eagerAuthWarmup, and is always current. This closes the race when
      // view reopens right after login (persistent storage hasn't
      // committed yet) — without this getAuthState would return an empty
      // account and UI would show the login screen even though auth succeeded.
      if (statusCache && (statusCache.uid || statusCache.displayName)) {
        return {
          authorized: true,
          account: {
            uid: statusCache.uid || '',
            displayName: statusCache.displayName || statusCache.uid || '',
            hasSubscription: statusCache.hasSubscription
          }
        };
      }
      return Promise.all([
        API.storage.get(KEY_UID, ''),
        API.storage.get(KEY_LOGIN, '')
      ]).then(function (r) {
        return {
          authorized: true,
          account: {
            uid: r[0] || '',
            displayName: r[1] || r[0] || '',
            hasSubscription: null
          }
        };
      });
    });
  }

  function refreshStatus() {
    return loadToken().then(function (tok) {
      if (!tok) return { authorized: false, account: null };
      return fetchAccountStatus(tok).then(function (status) {
        return cacheAccount(status).then(function (s) {
          registerProvider();
          return { authorized: true, account: s };
        });
      }, function (e) {
        return { authorized: true, account: null, error: String((e && e.message) || e) };
      });
    });
  }

  function reply(id, ok, payload) {
    API.messaging.send({ __ym: true, id: id, ok: ok, payload: payload });
  }
  function errMsg(e) { return String((e && e.message) || e || 'error'); }

  API.messaging.onMessage(function (msg) {
    if (!msg || !msg.__ym || !msg.action) return;
    var id = msg.id;
    switch (msg.action) {
      case 'getAuthState':
        getAuthState().then(function (r) { reply(id, true, r); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      case 'refreshStatus':
        refreshStatus().then(function (r) { reply(id, true, r); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      case 'login':
        login(msg.token).then(function (r) { reply(id, true, { account: r }); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      case 'startDeviceAuth':
        // Step 1: get user_code + verification_url, immediately return to UI.
        // Then (async) poll and on success send background notification
        // 'deviceAuthDone' / 'deviceAuthError' with the same id. Intermediate
        // event 'deviceAuthFinalizing' is sent as soon as Yandex
        // returns access_token, before login() completes — so UI changes
        // text from "Waiting for confirmation" to "Finalizing login..." and user
        // doesn't see a stuck spinner while account/status + registration completes.
        startDeviceAuth().then(function (info) {
          reply(id, true, info);
          waitDeviceAuth(function () {
            API.messaging.send({
              __ym: true, event: 'deviceAuthFinalizing', id: id
            });
          }).then(function (account) {
            API.messaging.send({
              __ym: true, event: 'deviceAuthDone', id: id,
              account: account
            });
          }, function (e) {
            API.messaging.send({
              __ym: true, event: 'deviceAuthError', id: id,
              error: errMsg(e)
            });
          });
        }, function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      case 'cancelDeviceAuth':
        cancelDeviceAuth().then(function (r) { reply(id, true, r); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      case 'logout':
        logout().then(function (r) { reply(id, true, r); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      case 'getRecordHistory':
        getRecordHistoryState().then(function (r) { reply(id, true, r); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      case 'setRecordHistory':
        setRecordHistory(!!msg.enabled).then(function (r) { reply(id, true, r); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      case 'getQuality':
        getQualityState().then(function (r) { reply(id, true, r); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      case 'setQuality':
        setQualityPref(msg.quality).then(function (r) { reply(id, true, r); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      // SHARE_TRACK_PLAN Session 13 — Plugin API v23. View ↔ background sync
      // for "Share Button" dropdown.
      case 'getShareMode':
        getShareModeState().then(function (r) { reply(id, true, r); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      case 'setShareMode':
        setShareModePref(msg.mode).then(function (r) { reply(id, true, r); },
          function (e) { reply(id, false, { error: errMsg(e) }); });
        break;
      // Delegated opening of http(s) links: plugin's view-iframe may
      // not have the latest MusicPluginAPI.system.openLink (old shim), so
      // view sends 'openExternalLink' action here, to the background-worker,
      // where the shim is more likely to be recent. Try different Plugin API branches.
      case 'openExternalLink':
        (function () {
          var url = msg && msg.url;
          if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
            reply(id, false, { error: 'invalid url' });
            return;
          }
          // 1) Plugin API v6: system.openLink (preferred path).
          if (API && API.system && typeof API.system.openLink === 'function') {
            API.system.openLink(url).then(function (ok) {
              reply(id, true, { ok: !!ok });
            }, function (e) {
              console.warn('[YandexMusic] system.openLink failed:', errMsg(e));
              reply(id, false, { error: errMsg(e) });
            });
            return;
          }
          // 2) Plugin API doesn't provide system.openLink — plugin has no
          // other way to open system browser from the worker.
          reply(id, false, { error: 'system.openLink not available' });
        })();
        break;
      default:
        reply(id, false, { error: 'unknown action: ' + msg.action });
    }
  });

  // ----- boot -----
  API.ready().then(function () {
    console.log('[YandexMusic] background ready, API v' + API.version);
    // SHARE_TRACK_PLAN Session 13 — Plugin API v23. Warm `shareModeCache`
    // BEFORE registering `getShareMode` in provider. Best-effort: if storage
    // is unavailable — defaults to 'link' (already set in var initializer).
    loadShareMode().catch(function (e) {
      console.warn('[YandexMusic] loadShareMode failed:', errMsg(e));
    });
    // Register provider handlers IMMEDIATELY, without waiting for refreshStatus.
    // Handlers check token themselves via withToken, so early registration
    // is safe. Without it, during offline start (or /account/status error in
    // refreshStatus) provider.* has no handlers, and host throws
    // "no handler registered for provider.getLibrary" → "Liked" is empty.
    registerProvider();
    refreshStatus().then(function (r) {
      if (r && r.authorized && r.account) {
        console.log('[YandexMusic] restored session for',
          r.account.displayName || r.account.uid);
      }
    }).catch(function (e) {
      console.warn('[YandexMusic] session restore failed:', errMsg(e));
    });
  });
})();
