/*
 * ShoufExtractor — محرك استخراج روابط «شوف» (يُحدَّث عن بُعد بدون تحديث التطبيق)
 * ---------------------------------------------------------------------------
 * Written from scratch for Shouf. Pure synchronous JS (ES5) so it runs in a
 * WebView JS engine or any embedded engine the native side chooses.
 *
 * Contract with native side:
 *   ShoufExtractor.version          -> integer
 *   ShoufExtractor.selfTest()       -> "ok:<version>" (throws on failure)
 *   ShoufExtractor.extract(url[, optsJson]) -> JSON string (synchronous)
 *     optsJson (optional JSON string or object), YouTube only:
 *       {excludeClients:["ANDROID 20.10.38", ...]}  skip clients by label
 *         (or by clientName, which skips every entry with that name) —
 *         use on download/play retry after a stream failure, passing the
 *         previous result's clientUsed, to force a different client.
 *       {clientIndex:n}  start the client fallback chain at index n
 *         (0=ANDROID, 1=IOS, 2=ANDROID_VR, 3=ANDROID android-key,
 *          4=TV embedded, 5=WEB) and fall through from there.
 *       {verify:false}   skip stream-URL verification (default: verify).
 *   All network goes through the synchronous bridge:
 *     ShoufNative.http(method, url, headersJson, body)
 *       -> JSON string {status, finalUrl, headers:{lowercase-name:value}, body}
 *     Native follows redirects and caps body size.
 *
 * Result JSON (success):
 *   {ok:true, site, title, durationSec, thumbnail, isPlaylist,
 *    items:[{url,title,durationSec,thumbnail}],            // playlist only
 *    formats:[{id,label,height,width,bitrate,sizeBytes,sizeEstimated,
 *              mime,kind,url,muxable}]  (+audioUrl,audioMime only when
 *              muxable; absent fields are OMITTED, never null — Android
 *              org.json optString turns JSON null into the string "null")
 *   kind: "progressive" (muxed, ready) | "video" (video-only, pair audioUrl)
 *         | "audio" | "direct" (plain file link)
 * Result JSON (failure):
 *   {ok:false, site, error:{code, messageAr}}
 *   code: private | login | unsupported | notfound | network | parse
 */
var ShoufExtractor = (function () {
  'use strict';

  // Lowercase name on purpose: ExtractorEngine.bundledVersion() scans the
  // file for /version\s*[:=]\s*(\d+)/ to learn the bundled version.
  var version = 4;

  var UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  // MUST match Http.UA in the native side: the downloader and the player
  // fetch stream URLs with exactly this UA, so stream verification uses it
  // too — a URL that verifies here is one the downloader can actually open.
  var UA_NATIVE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';
  var UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) ' +
    'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

  /* ---------------- small helpers (no URL constructor: engine-safe) ------- */

  function trim(s) { return String(s == null ? '' : s).replace(/^\s+|\s+$/g, ''); }

  function parseUrl(raw) {
    var s = trim(raw);
    if (!s) return null;
    // Pull the first http(s) link out of shared text ("شوف ده https://...").
    var m = s.match(/https?:\/\/[^\s<>"'\)\]]+/i);
    if (m) s = m[0];
    else if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s)) s = 'https://' + s;
    else return null;
    s = s.replace(/[.,;]+$/, '');
    var mm = s.match(/^(https?):\/\/([^\/\?#]+)([^\?#]*)(\?[^#]*)?(#.*)?$/i);
    if (!mm) return null;
    var host = mm[2].toLowerCase();
    var at = host.lastIndexOf('@');
    if (at >= 0) host = host.substring(at + 1);
    host = host.replace(/:\d+$/, '').replace(/^www\./, '');
    var query = {};
    var qs = (mm[4] || '').replace(/^\?/, '');
    if (qs) {
      var pairs = qs.split('&');
      for (var i = 0; i < pairs.length; i++) {
        var eq = pairs[i].indexOf('=');
        var k = eq >= 0 ? pairs[i].substring(0, eq) : pairs[i];
        var v = eq >= 0 ? pairs[i].substring(eq + 1) : '';
        try { query[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' ')); }
        catch (e) { query[k] = v; }
      }
    }
    var path = mm[3] || '/';
    try { path = decodeURIComponent(path); } catch (e2) { /* keep raw */ }
    return { href: s, scheme: mm[1].toLowerCase(), host: host, path: path, query: query };
  }

  function hostIs(host, names) {
    for (var i = 0; i < names.length; i++) {
      if (host === names[i] || host.slice(-(names[i].length + 1)) === '.' + names[i]) return true;
    }
    return false;
  }

  function detectSite(u) {
    if (!u) return 'unknown';
    var h = u.host;
    if (hostIs(h, ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'music.youtube.com'])) return 'youtube';
    if (hostIs(h, ['tiktok.com'])) return 'tiktok';
    if (hostIs(h, ['facebook.com', 'fb.watch', 'fb.com', 'facebook.watch'])) return 'facebook';
    if (hostIs(h, ['instagram.com', 'instagr.am'])) return 'instagram';
    if (hostIs(h, ['x.com', 'twitter.com', 't.co'])) return 'x';
    if (directExt(u.path)) return 'direct';
    return 'unknown';
  }

  var DIRECT_EXTS = {
    mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mov: 'video/quicktime',
    avi: 'video/x-msvideo', '3gp': 'video/3gpp', m4v: 'video/mp4', ts: 'video/mp2t',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg',
    opus: 'audio/opus', wav: 'audio/wav', flac: 'audio/flac',
    pdf: 'application/pdf', zip: 'application/zip', rar: 'application/x-rar-compressed',
    '7z': 'application/x-7z-compressed', apk: 'application/vnd.android.package-archive',
    epub: 'application/epub+zip', doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp'
  };

  function directExt(path) {
    var m = String(path || '').match(/\.([a-z0-9]{2,5})$/i);
    if (!m) return null;
    var ext = m[1].toLowerCase();
    return DIRECT_EXTS.hasOwnProperty(ext) ? ext : null;
  }

  function unescapeStr(s) {
    if (!s) return '';
    var out = String(s)
      .replace(/\\u0026/g, '&').replace(/\\u003c/gi, '<').replace(/\\u003e/gi, '>')
      .replace(/\\u002f/gi, '/').replace(/\\\//g, '/')
      .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    out = out.replace(/&#x([0-9a-fA-F]+);/g, function (_, hex) {
      return String.fromCharCode(parseInt(hex, 16));
    }).replace(/&#(\d+);/g, function (_, dec) {
      return String.fromCharCode(parseInt(dec, 10));
    });
    // Remaining \uXXXX escapes.
    out = out.replace(/\\u([0-9a-fA-F]{4})/g, function (_, hex) {
      return String.fromCharCode(parseInt(hex, 16));
    });
    return out;
  }

  function metaContent(html, prop) {
    var re = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop.replace(/[:]/g, '\\:') +
      '["\'][^>]*>', 'i');
    var tag = html.match(re);
    if (!tag) return '';
    var c = tag[0].match(/content=["']([^"']*)["']/i);
    return c ? unescapeStr(c[1]) : '';
  }

  function firstMatch(html, patterns) {
    for (var i = 0; i < patterns.length; i++) {
      var m = html.match(patterns[i]);
      if (m && m[1]) return unescapeStr(m[1]);
    }
    return '';
  }

  function parseDurationText(t) {
    // "1:27:41" or "12:34" -> seconds
    var m = String(t || '').match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
    if (!m) return 0;
    return (parseInt(m[1] || '0', 10) * 3600) + (parseInt(m[2], 10) * 60) + parseInt(m[3], 10);
  }

  function errResult(site, code, messageAr) {
    return { ok: false, site: site, error: { code: code, messageAr: messageAr } };
  }

  var MSG = {
    badUrl: 'الرابط مش مفهوم. اتأكد إنك ناسخ الرابط كامل وحاول تاني.',
    network: 'مفيش اتصال أو الموقع مردّش. اتأكد من النت وحاول تاني.',
    unsupported: 'الموقع ده مش مدعوم لسه. جرّب رابط يوتيوب أو تيك توك أو فيسبوك أو إنستجرام أو إكس، أو رابط ملف مباشر.',
    notfound: 'المحتوى ده مش موجود أو اتحذف. اتأكد من الرابط وحاول تاني.',
    privateYt: 'الفيديو ده خاص (Private) ومش متاح للعامة، فمش هينفع يتنزّل. لو صاحب الفيديو غيّره لعام أو غير مدرج هيشتغل.',
    loginYt: 'الفيديو ده محتاج تسجيل دخول أو تأكيد سن على يوتيوب، فمش متاح للتنزيل المباشر.',
    drm: 'الفيديو ده محمي بحقوق نشر (DRM) ومش هينفع يتنزّل.',
    loginWall: 'الموقع طالب تسجيل دخول عشان يعرض المحتوى ده، فمش هينفع نوصله. جرّب رابط عام مفتوح للكل.',
    parse: 'الموقع غيّر شكله ومعرفناش نقرا الرابط. حدّث محرك الاستخراج من الإعدادات وحاول تاني.'
  };

  /* ---------------- native bridge ---------------------------------------- */

  function http(method, url, headers, body) {
    if (typeof ShoufNative === 'undefined' || !ShoufNative.http) {
      throw new Error('bridge-missing');
    }
    var raw = ShoufNative.http(method, url, JSON.stringify(headers || {}), body || '');
    var res = typeof raw === 'string' ? JSON.parse(raw) : raw;
    res.headers = res.headers || {};
    res.body = res.body || '';
    res.status = res.status || 0;
    res.finalUrl = res.finalUrl || url;
    return res;
  }

  function fetchPage(url, ua) {
    return http('GET', url, {
      'User-Agent': ua || UA_DESKTOP,
      'Accept-Language': 'ar-EG,ar;q=0.9,en;q=0.8',
      'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8'
    }, '');
  }

  /* ---------------- YouTube ---------------------------------------------- */

  var YT_WEB_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
  var YT_ANDROID_KEY = 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w';
  var YT_IOS_KEY = 'AIzaSyB-63vPrdThhKuerbB2N_l7Kwwcxj6yUAc';

  // Fallback order verified from the build VM on 2026-12-19 (see EXTRACTOR.md):
  // ANDROID / IOS / ANDROID_VR returned playability OK + direct URLs;
  // TVHTML5 embedded got HTTP 403 and WEB/MWEB "page needs to be reloaded"
  // from a datacenter IP, so they stay last (they may work on a phone IP).
  var YT_CLIENTS = [
    { label: 'ANDROID 20.10.38', key: YT_WEB_KEY,
      ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
      client: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 34,
                hl: 'en', gl: 'US', utcOffsetMinutes: 0 } },
    { label: 'IOS 20.10.4', key: YT_IOS_KEY,
      ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3 like Mac OS X)',
      client: { clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple',
                deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.0.22D63',
                hl: 'en', gl: 'US', utcOffsetMinutes: 0 } },
    { label: 'ANDROID_VR 1.60.19', key: YT_WEB_KEY,
      ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
      client: { clientName: 'ANDROID_VR', clientVersion: '1.60.19', deviceMake: 'Oculus',
                deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android',
                osVersion: '12L', hl: 'en', gl: 'US', utcOffsetMinutes: 0 } },
    { label: 'ANDROID 20.10.38 (android key)', key: YT_ANDROID_KEY,
      ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
      client: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 34,
                hl: 'en', gl: 'US', utcOffsetMinutes: 0 } },
    { label: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', key: YT_WEB_KEY, embedded: true,
      ua: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/2.0 Chrome/85.0.4183.120 TV Safari/537.36',
      client: { clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', clientVersion: '2.0',
                hl: 'en', gl: 'US', utcOffsetMinutes: 0 } },
    { label: 'WEB', key: YT_WEB_KEY,
      ua: UA_DESKTOP,
      client: { clientName: 'WEB', clientVersion: '2.20241201.00.00',
                hl: 'en', gl: 'US', utcOffsetMinutes: 0 } }
  ];

  function youtubeVideoId(u) {
    var id = '';
    if (u.host === 'youtu.be' || u.host.slice(-9) === '.youtu.be') {
      id = u.path.replace(/^\//, '').split('/')[0];
    } else if (u.query.v) {
      id = u.query.v;
    } else {
      var m = u.path.match(/^\/(?:shorts|live|embed|v|clip)\/([A-Za-z0-9_-]{6,})/);
      if (m) id = m[1];
    }
    return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : '';
  }

  function youtubePlaylistId(u) {
    var list = u.query.list || '';
    return /^[A-Za-z0-9_-]{10,}$/.test(list) ? list : '';
  }

  function ytPlayerRequest(spec, videoId) {
    var context = { client: spec.client };
    if (spec.embedded) {
      context.thirdParty = { embedUrl: 'https://www.youtube.com/embed/' + videoId };
    }
    var payload = {
      context: context,
      videoId: videoId,
      playbackContext: { contentPlaybackContext: {
        vis: 0, splay: false, lactMilliseconds: '-1', signatureTimestamp: 20073 } },
      racyCheckOk: true,
      contentCheckOk: true
    };
    return http('POST',
      'https://www.youtube.com/youtubei/v1/player?key=' + spec.key + '&prettyPrint=false',
      { 'Content-Type': 'application/json', 'User-Agent': spec.ua },
      JSON.stringify(payload));
  }

  function classifyPlayability(status, reason) {
    var r = String(reason || '').toLowerCase();
    if (status === 'LOGIN_REQUIRED' || r.indexOf('sign in') >= 0 ||
        r.indexOf('age') >= 0 || r.indexOf('confirm your age') >= 0) return 'login';
    if (r.indexOf('private') >= 0) return 'private';
    if (r.indexOf('unavailable') >= 0 || r.indexOf('removed') >= 0 ||
        r.indexOf('does not exist') >= 0 || status === 'ERROR') return 'notfound';
    return 'parse';
  }

  function sizeOf(f, durationSec) {
    var cl = parseInt(f.contentLength || '0', 10);
    if (cl > 0) return { bytes: cl, estimated: false };
    var br = f.bitrate || f.averageBitrate || 0;
    if (br > 0 && durationSec > 0) {
      return { bytes: Math.round(br * durationSec / 8), estimated: true };
    }
    return { bytes: 0, estimated: true };
  }

  function buildYoutubeFormats(sd, durationSec) {
    var progressive = [], adaptiveVideo = [], audio = [];
    var i, f, mime;
    var prog = sd.formats || [];
    for (i = 0; i < prog.length; i++) {
      f = prog[i];
      if (!f.url) continue; // signatureCipher-only: skipped, no cipher decoding
      mime = f.mimeType || '';
      if (mime.indexOf('video/') !== 0) continue;
      if ((f.height || 0) > 720) continue;
      var ps = sizeOf(f, durationSec);
      progressive.push({
        id: 'yt-' + f.itag, label: (f.qualityLabel || ((f.height || 0) + 'p')) + ' (جاهز)',
        height: f.height || 0, width: f.width || 0, bitrate: f.bitrate || 0,
        sizeBytes: ps.bytes, sizeEstimated: ps.estimated,
        mime: mime.split(';')[0], kind: 'progressive', url: f.url,
        muxable: false
      });
    }
    var adap = sd.adaptiveFormats || [];
    var bestAac = null;
    for (i = 0; i < adap.length; i++) {
      f = adap[i];
      if (!f.url) continue;
      mime = f.mimeType || '';
      if (mime.indexOf('audio/') === 0) {
        audio.push(f);
        if (mime.indexOf('mp4a') >= 0 &&
            (!bestAac || (f.bitrate || 0) > (bestAac.bitrate || 0))) bestAac = f;
      }
    }
    var seenHeight = {};
    for (i = 0; i < adap.length; i++) {
      f = adap[i];
      if (!f.url) continue;
      mime = f.mimeType || '';
      // H.264 (avc1) only, up to 1080p: muxes cleanly with AAC into MP4 and
      // plays on every phone. VP9/AV1 are intentionally left out.
      if (mime.indexOf('video/') !== 0 || mime.indexOf('avc1') < 0) continue;
      var h = f.height || 0;
      if (!h || h > 1080) continue;
      if (seenHeight[h] && seenHeight[h].bitrate >= (f.bitrate || 0)) continue;
      var vs = sizeOf(f, durationSec);
      var entry = {
        id: 'yt-' + f.itag, label: (f.qualityLabel || (h + 'p')),
        height: h, width: f.width || 0, bitrate: f.bitrate || 0,
        sizeBytes: vs.bytes, sizeEstimated: vs.estimated,
        mime: mime.split(';')[0], kind: 'video', url: f.url,
        muxable: false,
        videoSizeBytes: vs.bytes, audioSizeBytes: 0
      };
      if (bestAac) {
        var as = sizeOf(bestAac, durationSec);
        entry.audioUrl = bestAac.url;
        entry.audioMime = (bestAac.mimeType || 'audio/mp4').split(';')[0];
        entry.muxable = true;
        entry.audioSizeBytes = as.bytes;
        entry.sizeBytes = vs.bytes + as.bytes; // total download size
        entry.sizeEstimated = vs.estimated || as.estimated;
      }
      if (seenHeight[h]) {
        for (var j = 0; j < adaptiveVideo.length; j++) {
          if (adaptiveVideo[j].height === h) { adaptiveVideo[j] = entry; break; }
        }
      } else {
        adaptiveVideo.push(entry);
      }
      seenHeight[h] = entry;
    }
    var audioFormats = [];
    var seenAudio = {};
    audio.sort(function (a, b) { return (b.bitrate || 0) - (a.bitrate || 0); });
    for (i = 0; i < audio.length; i++) {
      f = audio[i];
      mime = f.mimeType || '';
      var isOpus = mime.indexOf('opus') >= 0;
      var kbps = Math.round((f.bitrate || 0) / 1000);
      var akey = (isOpus ? 'opus' : 'm4a') + '-' + Math.round(kbps / 16);
      if (seenAudio[akey]) continue;
      seenAudio[akey] = true;
      var sz = sizeOf(f, durationSec);
      audioFormats.push({
        id: 'yt-' + f.itag,
        label: 'صوت ' + (isOpus ? 'opus' : 'm4a') + (kbps ? ' ' + kbps + 'K' : ''),
        height: 0, width: 0, bitrate: f.bitrate || 0,
        sizeBytes: sz.bytes, sizeEstimated: sz.estimated,
        mime: mime.split(';')[0], kind: 'audio', url: f.url,
        muxable: false
      });
    }
    var videoFormats = progressive.concat(adaptiveVideo);
    videoFormats.sort(function (a, b) {
      if (b.height !== a.height) return b.height - a.height;
      // At the same height prefer the ready progressive file.
      if (a.kind !== b.kind) return a.kind === 'progressive' ? -1 : 1;
      return b.bitrate - a.bitrate;
    });
    return videoFormats.concat(audioFormats);
  }

  // A client can answer playability OK with direct URLs that googlevideo
  // then rejects (403 — e.g. PO-token-bound ANDROID/IOS URLs on a phone IP:
  // v2.0 extracted fine but every download failed on device). So before a
  // client wins, probe ONE representative stream URL (the smallest format)
  // with a real bounded Range GET (bytes=0-1048575, like the player's first
  // chunk) using the exact UA the player/downloader send (UA_NATIVE ==
  // Http.UA mobile Chrome). v2.2 lesson: a 1-byte probe passed (206) while
  // the player, sending a different UA, got 403 on every format — the probe
  // must mimic the real request or it proves nothing. Only the status is
  // read; the native bridge caps how much body it pulls.
  // Returns {verified, status, rejected}: only a definitive HTTP rejection
  // (400/401/403/404/410) rejects the client and moves to the next one;
  // a network error / 5xx is inconclusive and the client is accepted
  // unverified rather than failing the whole extraction.
  function verifyStreamUrl(formats) {
    var pick = null;
    for (var i = 0; i < formats.length; i++) {
      var f = formats[i];
      if (!f.url) continue;
      if (!pick || (f.sizeBytes > 0 &&
          (pick.sizeBytes <= 0 || f.sizeBytes < pick.sizeBytes))) pick = f;
    }
    if (!pick) return { verified: false, status: 0, rejected: true };
    var res;
    try {
      res = http('GET', pick.url,
        { 'User-Agent': UA_NATIVE, 'Range': 'bytes=0-1048575' }, '');
    } catch (e) {
      return { verified: false, status: 0, rejected: false };
    }
    var st = res.status || 0;
    if (st === 200 || st === 206) return { verified: true, status: st, rejected: false };
    if (st === 400 || st === 401 || st === 403 || st === 404 || st === 410) {
      return { verified: false, status: st, rejected: true };
    }
    return { verified: false, status: st, rejected: false };
  }

  function clientExcluded(spec, excludeClients) {
    if (!excludeClients) return false;
    for (var i = 0; i < excludeClients.length; i++) {
      var x = String(excludeClients[i] || '').toLowerCase();
      if (!x) continue;
      if (x === spec.label.toLowerCase() ||
          x === String(spec.client.clientName).toLowerCase()) return true;
    }
    return false;
  }

  function extractYoutubeVideo(videoId, opts) {
    opts = opts || {};
    var failures = [];
    var probeLog = []; // per-client probe outcome for diagnostics (no URLs)
    var sawNetwork = false;
    var unverified = null; // first formats-bearing result no client verified
    var start = parseInt(opts.clientIndex, 10);
    if (!(start >= 0 && start < YT_CLIENTS.length)) start = 0;
    for (var i = start; i < YT_CLIENTS.length; i++) {
      var spec = YT_CLIENTS[i];
      if (clientExcluded(spec, opts.excludeClients)) {
        failures.push(spec.label + ': excluded');
        continue;
      }
      var res;
      try {
        res = ytPlayerRequest(spec, videoId);
      } catch (e) {
        sawNetwork = true;
        failures.push(spec.label + ': network');
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        failures.push(spec.label + ': HTTP ' + res.status);
        continue;
      }
      var root;
      try { root = JSON.parse(res.body); }
      catch (e2) { failures.push(spec.label + ': bad json'); continue; }
      var ps = root.playabilityStatus || {};
      if (ps.status !== 'OK') {
        failures.push(spec.label + ': ' + (ps.status || '?') + ' ' + (ps.reason || ''));
        continue;
      }
      var sd = root.streamingData;
      if (!sd) { failures.push(spec.label + ': no streamingData'); continue; }
      if (sd.licenseInfos && sd.licenseInfos.length) {
        return errResult('youtube', 'private', MSG.drm);
      }
      var vd = root.videoDetails || {};
      var durationSec = parseInt(vd.lengthSeconds || '0', 10) || 0;
      var formats = buildYoutubeFormats(sd, durationSec);
      if (!formats.length) {
        failures.push(spec.label + ': no direct formats');
        continue;
      }
      var thumb = '';
      var thumbs = vd.thumbnail && vd.thumbnail.thumbnails;
      if (thumbs && thumbs.length) thumb = thumbs[thumbs.length - 1].url || '';
      if (!thumb) thumb = 'https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg';
      var result = {
        ok: true, site: 'youtube', title: vd.title || 'فيديو يوتيوب',
        durationSec: durationSec, thumbnail: thumb, isPlaylist: false,
        items: [], formats: formats, clientUsed: spec.label, clientIndex: i,
        verified: false, verifyStatus: 0
      };
      result.probeLog = probeLog;
      if (opts.verify === false) return result;
      var v = verifyStreamUrl(formats);
      result.verified = v.verified;
      result.verifyStatus = v.status;
      probeLog.push({ client: spec.label, status: v.status,
                      verified: v.verified });
      if (!v.rejected) return result;
      // Stream URLs from this client are dead on this connection: keep the
      // result as a last resort, but try the next client first.
      failures.push(spec.label + ': stream verify HTTP ' + v.status);
      if (!unverified) unverified = result;
    }
    // No client verified, but at least one produced formats: return the
    // first such result (verified:false) instead of an error — playback or
    // a later retry with excludeClients may still succeed, and this is
    // never worse than the pre-verification behaviour.
    if (unverified) return unverified;
    // Classify from everything the clients said, most specific first.
    var joined = failures.join(' | ').toLowerCase();
    if (joined.indexOf('private') >= 0) return errResult('youtube', 'private', MSG.privateYt);
    if (joined.indexOf('login_required') >= 0 || joined.indexOf('sign in') >= 0 ||
        joined.indexOf('age') >= 0) return errResult('youtube', 'login', MSG.loginYt);
    if (joined.indexOf('unavailable') >= 0 || joined.indexOf('removed') >= 0) {
      return errResult('youtube', 'notfound', MSG.notfound);
    }
    if (sawNetwork && failures.length &&
        joined.replace(/network/g, '').indexOf(':') < 0) {
      return errResult('youtube', 'network', MSG.network);
    }
    if (sawNetwork) return errResult('youtube', 'network', MSG.network);
    return errResult('youtube', 'parse', MSG.parse);
  }

  /* ---------------- YouTube playlist ------------------------------------- */

  // Extract a balanced {...} JSON object starting at the first '{' at/after
  // `from`, respecting strings and escapes. Returns the object or null.
  function extractJsonObject(text, from) {
    var start = text.indexOf('{', from);
    if (start < 0) return null;
    var depth = 0, inStr = false, esc = false;
    for (var i = start; i < text.length; i++) {
      var c = text.charAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(text.substring(start, i + 1)); }
          catch (e) { return null; }
        }
      }
    }
    return null;
  }

  function textOf(node) {
    if (!node) return '';
    if (typeof node === 'string') return node;
    if (node.simpleText) return node.simpleText;
    if (node.content) return node.content;
    if (node.runs && node.runs.length) {
      var out = '';
      for (var i = 0; i < node.runs.length; i++) out += node.runs[i].text || '';
      return out;
    }
    return '';
  }

  function collectPlaylistItems(node, items, seen, depth) {
    if (!node || depth > 40 || items.length >= 500) return;
    var i, key;
    if (Object.prototype.toString.call(node) === '[object Array]') {
      for (i = 0; i < node.length; i++) collectPlaylistItems(node[i], items, seen, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;

    // New layout: lockupViewModel
    var lock = node.lockupViewModel;
    if (lock && lock.contentId &&
        (!lock.contentType || lock.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') &&
        !seen[lock.contentId]) {
      seen[lock.contentId] = true;
      var md = (lock.metadata || {}).lockupMetadataViewModel || {};
      var thumb = '', dur = 0;
      var tv = (lock.contentImage || {}).thumbnailViewModel || {};
      var sources = (tv.image || {}).sources || [];
      if (sources.length) thumb = sources[sources.length - 1].url || '';
      var overlays = tv.overlays || [];
      for (i = 0; i < overlays.length && !dur; i++) {
        var badges = ((overlays[i].thumbnailBottomOverlayViewModel || {}).badges) || [];
        for (var b = 0; b < badges.length; b++) {
          var bt = (badges[b].thumbnailBadgeViewModel || {}).text || '';
          dur = parseDurationText(bt);
          if (dur) break;
        }
      }
      items.push({
        url: 'https://www.youtube.com/watch?v=' + lock.contentId,
        title: textOf(md.title) || 'فيديو',
        durationSec: dur,
        thumbnail: thumb || ('https://i.ytimg.com/vi/' + lock.contentId + '/hqdefault.jpg')
      });
      return; // do not descend: nested commands repeat the same videoId
    }

    // Classic layout: playlistVideoRenderer
    var pvr = node.playlistVideoRenderer;
    if (pvr && pvr.videoId && !seen[pvr.videoId]) {
      seen[pvr.videoId] = true;
      var pthumbs = (pvr.thumbnail || {}).thumbnails || [];
      items.push({
        url: 'https://www.youtube.com/watch?v=' + pvr.videoId,
        title: textOf(pvr.title) || 'فيديو',
        durationSec: parseInt(pvr.lengthSeconds || '0', 10) ||
                     parseDurationText(textOf(pvr.lengthText)),
        thumbnail: pthumbs.length ? (pthumbs[pthumbs.length - 1].url || '')
                   : ('https://i.ytimg.com/vi/' + pvr.videoId + '/hqdefault.jpg')
      });
      return;
    }

    for (key in node) {
      if (Object.prototype.hasOwnProperty.call(node, key)) {
        collectPlaylistItems(node[key], items, seen, depth + 1);
      }
    }
  }

  function playlistTitle(data) {
    try {
      var t = data.metadata.playlistMetadataRenderer.title;
      if (t) return t;
    } catch (e) { /* fall through */ }
    try {
      var h = data.header.playlistHeaderRenderer.title;
      var s = textOf(h);
      if (s) return s;
    } catch (e2) { /* ignore */ }
    return 'قائمة تشغيل يوتيوب';
  }

  function extractYoutubePlaylist(listId) {
    var items = [], seen = {}, title = '';
    // 1) Playlist page + ytInitialData (works without login for public lists).
    try {
      var res = fetchPage('https://www.youtube.com/playlist?list=' + listId, UA_DESKTOP);
      if (res.status >= 200 && res.status < 300) {
        var idx = res.body.indexOf('ytInitialData');
        var data = idx >= 0 ? extractJsonObject(res.body, idx) : null;
        if (data) {
          title = playlistTitle(data);
          collectPlaylistItems(data, items, seen, 0);
        }
        if (!title || title === 'قائمة تشغيل يوتيوب') {
          var og = metaContent(res.body, 'og:title');
          if (og) title = og;
        }
      }
    } catch (e) { /* try browse below */ }

    // 2) Innertube browse fallback (ANDROID client, browseId = VL<list>).
    if (!items.length) {
      try {
        var spec = YT_CLIENTS[0];
        var payload = { context: { client: spec.client }, browseId: 'VL' + listId };
        var r2 = http('POST',
          'https://www.youtube.com/youtubei/v1/browse?key=' + spec.key + '&prettyPrint=false',
          { 'Content-Type': 'application/json', 'User-Agent': spec.ua },
          JSON.stringify(payload));
        if (r2.status >= 200 && r2.status < 300) {
          var d2 = JSON.parse(r2.body);
          collectPlaylistItems(d2, items, seen, 0);
          if (!title) title = playlistTitle(d2);
        }
      } catch (e2) { /* handled below */ }
    }

    if (!items.length) {
      return {
        ok: true, site: 'youtube', title: title || 'قائمة تشغيل يوتيوب',
        durationSec: 0, thumbnail: '', isPlaylist: true, items: [], formats: [],
        noteAr: 'معرفناش نقرا عناصر القائمة دي (ممكن تكون خاصة أو فاضية). جرّب تفتحها وتتأكد إنها عامة.'
      };
    }
    return {
      ok: true, site: 'youtube', title: title || 'قائمة تشغيل يوتيوب',
      durationSec: 0, thumbnail: items[0].thumbnail || '', isPlaylist: true,
      items: items, formats: []
    };
  }

  /* ---------------- generic page sites ----------------------------------- */

  function pageFormat(id, label, url, height) {
    return {
      id: id, label: label, height: height || 0, width: 0, bitrate: 0,
      sizeBytes: 0, sizeEstimated: true, mime: 'video/mp4', kind: 'progressive',
      url: url, muxable: false
    };
  }

  function looksLikeLoginWall(html, finalUrl) {
    var f = String(finalUrl || '').toLowerCase();
    if (f.indexOf('/login') >= 0 || f.indexOf('login.php') >= 0 ||
        f.indexOf('/accounts/login') >= 0) return true;
    var h = html.slice(0, 60000).toLowerCase();
    return h.indexOf('log in to') >= 0 && h.indexOf('og:video') < 0;
  }

  function extractTiktok(url, u) {
    var res;
    try { res = fetchPage(url, UA_DESKTOP); }
    catch (e) { return errResult('tiktok', 'network', MSG.network); }
    var html = res.body;
    var play = firstMatch(html, [
      /"playAddr"\s*:\s*"([^"]+)"/,
      /"downloadAddr"\s*:\s*"([^"]+)"/,
      /"playUrl"\s*:\s*"([^"]+)"/
    ]) || metaContent(html, 'og:video') || metaContent(html, 'og:video:url');
    if (!play) {
      if (res.status === 404) return errResult('tiktok', 'notfound', MSG.notfound);
      if (looksLikeLoginWall(html, res.finalUrl)) return errResult('tiktok', 'login', MSG.loginWall);
      return errResult('tiktok', 'parse',
        'معرفناش نلاقي الفيديو في صفحة تيك توك (ممكن يكون خاص أو الموقع حاجب الوصول). جرّب رابط فيديو عام تاني.');
    }
    var dur = 0;
    var dm = html.match(/"duration"\s*:\s*(\d{1,5})/);
    if (dm) dur = parseInt(dm[1], 10);
    return {
      ok: true, site: 'tiktok',
      title: metaContent(html, 'og:title') ||
             firstMatch(html, [/"desc"\s*:\s*"([^"]+)"/]) || 'فيديو تيك توك',
      durationSec: dur, thumbnail: metaContent(html, 'og:image'),
      isPlaylist: false, items: [],
      formats: [pageFormat('tiktok-1', 'فيديو (بدون علامة مائية لو متاح)', play, 0)]
    };
  }

  // Numeric video id from any Facebook URL shape, or '' when the URL only
  // carries an opaque share code (/share/v/<code>, fb.watch/<code>) whose
  // id is known only after the redirect lands.
  function facebookVideoId(u) {
    if (!u) return '';
    if (/^\d{5,}$/.test(u.query.v || '')) return u.query.v;
    if (/^\d{5,}$/.test(u.query.story_fbid || '')) return u.query.story_fbid;
    var m = u.path.match(/\/(?:reel|reels|videos|watch)\/(\d{5,})(?:\/|$)/);
    return m ? m[1] : '';
  }

  function facebookWatchUrl(id) {
    return 'https://www.facebook.com/watch/?v=' + id;
  }

  function parseFacebookPage(html) {
    var hd = firstMatch(html, [
      /"playable_url_quality_hd"\s*:\s*"([^"]+)"/,
      /"browser_native_hd_url"\s*:\s*"([^"]+)"/,
      /"hd_src"\s*:\s*"([^"]+)"/
    ]);
    var sd = firstMatch(html, [
      /"playable_url"\s*:\s*"([^"]+)"/,
      /"browser_native_sd_url"\s*:\s*"([^"]+)"/,
      /"sd_src"\s*:\s*"([^"]+)"/
    ]) || metaContent(html, 'og:video') || metaContent(html, 'og:video:url');
    var formats = [];
    if (hd) formats.push(pageFormat('fb-hd', 'جودة عالية HD', hd, 720));
    if (sd && sd !== hd) formats.push(pageFormat('fb-sd', 'جودة عادية SD', sd, 360));
    return {
      formats: formats,
      title: metaContent(html, 'og:title') || 'فيديو فيسبوك',
      thumbnail: metaContent(html, 'og:image')
    };
  }

  function extractFacebook(url, u) {
    // /reel/<id> (and /reels/, /videos/, /<page>/videos/) pages do not
    // reliably carry the video — /reel/ answered HTTP 400 in testing while
    // /watch/?v=<id> worked. Normalize every id-bearing shape to the watch
    // URL before fetching. Opaque shapes (/share/v/<code>, fb.watch/<code>)
    // are fetched as-is; the bridge follows the redirect and the landed
    // finalUrl then reveals the id.
    var id = facebookVideoId(u);
    var target = id ? facebookWatchUrl(id) : url;
    var res;
    try { res = fetchPage(target, UA_DESKTOP); }
    catch (e) { return errResult('facebook', 'network', MSG.network); }
    var page = parseFacebookPage(res.body);
    // If the fetch landed on a different video id than the input (share
    // links, redirects), re-extract once from that id's normalized watch
    // URL and prefer its formats.
    var finalId = facebookVideoId(parseUrl(res.finalUrl));
    if (finalId && finalId !== id) {
      try {
        var res2 = fetchPage(facebookWatchUrl(finalId), UA_DESKTOP);
        var page2 = parseFacebookPage(res2.body);
        if (page2.formats.length) { res = res2; page = page2; }
      } catch (e2) { /* keep the first page's result/error below */ }
    }
    if (!page.formats.length) {
      if (res.status === 404) return errResult('facebook', 'notfound', MSG.notfound);
      if (looksLikeLoginWall(res.body, res.finalUrl)) return errResult('facebook', 'login', MSG.loginWall);
      return errResult('facebook', 'parse',
        'معرفناش نلاقي الفيديو في صفحة فيسبوك (ممكن يكون خاص أو محتاج تسجيل دخول). جرّب رابط فيديو عام.');
    }
    return {
      ok: true, site: 'facebook',
      title: page.title,
      durationSec: 0, thumbnail: page.thumbnail,
      isPlaylist: false, items: [], formats: page.formats
    };
  }

  function extractInstagram(url, u) {
    var res;
    try { res = fetchPage(url, UA_MOBILE); }
    catch (e) { return errResult('instagram', 'network', MSG.network); }
    var html = res.body;
    var video = firstMatch(html, [
      /"video_url"\s*:\s*"([^"]+)"/,
      /"video_versions"\s*:\s*\[\s*\{\s*"type"\s*:\s*\d+\s*,\s*"url"\s*:\s*"([^"]+)"/
    ]) || metaContent(html, 'og:video') || metaContent(html, 'og:video:url');
    if (!video) {
      // Embed page fallback: often served without the login wall and still
      // carries "video_url" for public reels/posts.
      var code = (u.path.match(/^\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/) || [])[1];
      if (code) {
        try {
          var emb = fetchPage('https://www.instagram.com/p/' + code + '/embed/captioned/', UA_MOBILE);
          // Embed JSON is double-escaped (\"video_url\":\"https:\\/\\/..\").
          var normalized = emb.body.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
          video = firstMatch(normalized, [/"video_url"\s*:\s*"([^"]+)"/]);
          if (video) video = unescapeStr(video);
        } catch (e2) { /* fall through to error below */ }
      }
    }
    if (!video) {
      if (res.status === 404) return errResult('instagram', 'notfound', MSG.notfound);
      if (looksLikeLoginWall(html, res.finalUrl)) return errResult('instagram', 'login', MSG.loginWall);
      return errResult('instagram', 'parse',
        'معرفناش نلاقي الفيديو في صفحة إنستجرام (ممكن الحساب خاص أو الموقع طالب تسجيل دخول). جرّب رابط ريل عام.');
    }
    return {
      ok: true, site: 'instagram',
      title: metaContent(html, 'og:title') || 'فيديو إنستجرام',
      durationSec: 0, thumbnail: metaContent(html, 'og:image'),
      isPlaylist: false, items: [],
      formats: [pageFormat('ig-1', 'فيديو', video, 0)]
    };
  }

  function extractX(url, u) {
    var res;
    try { res = fetchPage(url, UA_DESKTOP); }
    catch (e) { return errResult('x', 'network', MSG.network); }
    var html = res.body;
    var formats = [];
    // video_info variants embedded in page JSON: [{"bitrate":..,"content_type":"video/mp4","url":".."}]
    var vre = /\{\s*"bitrate"\s*:\s*(\d+)\s*,\s*"content_type"\s*:\s*"video\/mp4"\s*,\s*"url"\s*:\s*"([^"]+)"\s*\}/g;
    var m, seenUrl = {};
    while ((m = vre.exec(html)) !== null) {
      var vurl = unescapeStr(m[2]);
      if (seenUrl[vurl]) continue;
      seenUrl[vurl] = true;
      var dim = vurl.match(/\/(\d+)x(\d+)\//);
      var f = pageFormat('x-' + formats.length,
        dim ? (dim[2] + 'p') : 'فيديو', vurl, dim ? parseInt(dim[2], 10) : 0);
      f.bitrate = parseInt(m[1], 10);
      if (dim) f.width = parseInt(dim[1], 10);
      formats.push(f);
    }
    if (!formats.length) {
      var og = metaContent(html, 'og:video') || metaContent(html, 'og:video:url') ||
               metaContent(html, 'twitter:player:stream');
      if (og && /\.mp4(\?|$)/i.test(og)) formats.push(pageFormat('x-og', 'فيديو', og, 0));
    }
    if (!formats.length) {
      if (res.status === 404) return errResult('x', 'notfound', MSG.notfound);
      if (looksLikeLoginWall(html, res.finalUrl)) return errResult('x', 'login', MSG.loginWall);
      return errResult('x', 'parse',
        'معرفناش نلاقي فيديو في المنشور ده (ممكن المنشور من غير فيديو أو الحساب محمي). اتأكد إن الرابط لمنشور فيه فيديو عام.');
    }
    formats.sort(function (a, b) { return b.bitrate - a.bitrate; });
    var dur = 0;
    var dm = html.match(/"duration_millis"\s*:\s*(\d+)/);
    if (dm) dur = Math.round(parseInt(dm[1], 10) / 1000);
    return {
      ok: true, site: 'x',
      title: metaContent(html, 'og:title') || metaContent(html, 'og:description') || 'فيديو إكس',
      durationSec: dur, thumbnail: metaContent(html, 'og:image'),
      isPlaylist: false, items: [], formats: formats
    };
  }

  function extractUnknown(url, u, opts) {
    // Last resort for any other site: og:video / twitter stream meta tags.
    var res;
    try { res = fetchPage(url, UA_DESKTOP); }
    catch (e) { return errResult('unknown', 'network', MSG.network); }
    // Short links may have landed on a known site.
    var fu = parseUrl(res.finalUrl);
    if (fu && fu.href !== url) {
      var site = detectSite(fu);
      if (site !== 'unknown' && site !== 'direct') return dispatch(site, res.finalUrl, fu, opts);
    }
    var og = metaContent(res.body, 'og:video') || metaContent(res.body, 'og:video:url') ||
             metaContent(res.body, 'twitter:player:stream');
    if (og && /^https?:\/\//i.test(og)) {
      return {
        ok: true, site: 'unknown',
        title: metaContent(res.body, 'og:title') || 'فيديو',
        durationSec: 0, thumbnail: metaContent(res.body, 'og:image'),
        isPlaylist: false, items: [],
        formats: [pageFormat('og-1', 'فيديو', og, 0)]
      };
    }
    return errResult('unknown', 'unsupported', MSG.unsupported);
  }

  /* ---------------- direct file ------------------------------------------ */

  function extractDirect(url, u) {
    var ext = directExt(u.path);
    var name = u.path.split('/').pop() || ('file.' + ext);
    var title = name;
    try { title = decodeURIComponent(name); } catch (e) { /* keep */ }
    var size = 0, mime = DIRECT_EXTS[ext] || 'application/octet-stream';
    try {
      var res = http('HEAD', url, { 'User-Agent': UA_DESKTOP }, '');
      var cl = parseInt((res.headers || {})['content-length'] || '0', 10);
      if (cl > 0) size = cl;
      var ct = (res.headers || {})['content-type'];
      if (ct) mime = ct.split(';')[0];
    } catch (e2) { /* size stays unknown; download still offered */ }
    return {
      ok: true, site: 'direct', title: title, durationSec: 0, thumbnail: '',
      isPlaylist: false, items: [],
      formats: [{
        id: 'direct-1', label: 'الملف المباشر (' + ext.toUpperCase() + ')',
        height: 0, width: 0, bitrate: 0, sizeBytes: size, sizeEstimated: !size,
        mime: mime, kind: 'direct', url: url,
        muxable: false
      }]
    };
  }

  /* ---------------- result sanitizing ------------------------------------ */

  // Defense in depth: strip every null/undefined-valued key (and any
  // null/undefined array element) from a result before it is serialized.
  // The native side reads fields with org.json optString, which turns a
  // JSON null into the literal string "null" — v2 emitted
  // audioUrl:null/audioMime:null on progressive formats, the player then
  // built a media source from "null", and all streaming failed on device.
  // Constructors now omit those fields; this guarantees no future field
  // (thumbnail/title/clientUsed/headers/...) can reintroduce the bug.
  function cleanResult(value) {
    var i, key, out;
    if (Object.prototype.toString.call(value) === '[object Array]') {
      out = [];
      for (i = 0; i < value.length; i++) {
        if (value[i] !== null && typeof value[i] !== 'undefined') {
          out.push(cleanResult(value[i]));
        }
      }
      return out;
    }
    if (value && typeof value === 'object') {
      out = {};
      for (key in value) {
        if (Object.prototype.hasOwnProperty.call(value, key) &&
            value[key] !== null && typeof value[key] !== 'undefined') {
          out[key] = cleanResult(value[key]);
        }
      }
      return out;
    }
    return value;
  }

  /* ---------------- dispatch / public API -------------------------------- */

  function dispatch(site, url, u, opts) {
    if (site === 'youtube') {
      var listId = youtubePlaylistId(u);
      var videoId = youtubeVideoId(u);
      var isPlaylistPage = /^\/(playlist|watch)/.test(u.path) && listId && !videoId;
      if (listId && (isPlaylistPage || u.path.indexOf('/playlist') === 0)) {
        return extractYoutubePlaylist(listId);
      }
      if (!videoId) {
        if (listId) return extractYoutubePlaylist(listId);
        return errResult('youtube', 'unsupported',
          'رابط يوتيوب ده مش رابط فيديو أو قائمة تشغيل. انسخ رابط الفيديو نفسه وحاول تاني.');
      }
      var r = extractYoutubeVideo(videoId, opts);
      if (r.ok && listId) r.playlistId = listId; // watch?v=..&list=.. : video first
      return r;
    }
    if (site === 'tiktok') return extractTiktok(url, u);
    if (site === 'facebook') return extractFacebook(url, u);
    if (site === 'instagram') return extractInstagram(url, u);
    if (site === 'x') return extractX(url, u);
    if (site === 'direct') return extractDirect(url, u);
    return extractUnknown(url, u, opts);
  }

  // opts: optional object or JSON string (see header contract).
  function extract(url, opts) {
    var result;
    try {
      if (typeof opts === 'string') {
        try { opts = opts ? JSON.parse(opts) : null; } catch (e0) { opts = null; }
      }
      var u = parseUrl(url);
      if (!u) {
        result = errResult('unknown', 'unsupported', MSG.badUrl);
      } else {
        result = dispatch(detectSite(u), u.href, u, opts || null);
      }
    } catch (e) {
      var msg = String(e && e.message || e);
      if (msg.indexOf('bridge-missing') >= 0 || msg.indexOf('network') >= 0) {
        result = errResult('unknown', 'network', MSG.network);
      } else {
        result = errResult('unknown', 'parse', MSG.parse);
      }
    }
    return JSON.stringify(cleanResult(result));
  }

  function selfTest() {
    var checks = [
      /^[A-Za-z0-9_-]{6,20}$/.test('dQw4w9WgXcQ'),
      JSON.parse('{"a":[1,2]}').a[1] === 2,
      unescapeStr('a\\u0026b\\/c') === 'a&b/c',
      parseDurationText('1:02:03') === 3723,
      youtubeVideoId(parseUrl('https://youtu.be/dQw4w9WgXcQ?t=3')) === 'dQw4w9WgXcQ',
      youtubeVideoId(parseUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')) === 'dQw4w9WgXcQ',
      detectSite(parseUrl('https://example.com/a.mp4')) === 'direct',
      extractJsonObject('x={"a":{"b":"}"}};', 0).a.b === '}',
      facebookVideoId(parseUrl('https://www.facebook.com/reel/2291497711462569/')) === '2291497711462569',
      facebookVideoId(parseUrl('https://www.facebook.com/watch/?v=2291497711462569')) === '2291497711462569',
      facebookVideoId(parseUrl('https://www.facebook.com/SomePage/videos/2291497711462569/')) === '2291497711462569',
      facebookVideoId(parseUrl('https://www.facebook.com/share/v/AbC123xYz/')) === '',
      facebookVideoId(parseUrl('https://fb.watch/AbC123xYz/')) === '',
      facebookWatchUrl('12345') === 'https://www.facebook.com/watch/?v=12345',
      clientExcluded(YT_CLIENTS[0], ['ANDROID 20.10.38']) === true,
      clientExcluded(YT_CLIENTS[1], ['ANDROID 20.10.38']) === false,
      clientExcluded(YT_CLIENTS[3], ['ANDROID']) === true,
      (function () {
        var c = cleanResult({ a: null, b: undefined, c: { d: null, e: 1 },
                              f: [null, { g: null, h: 2 }] });
        return !('a' in c) && !('b' in c) && !('d' in c.c) && c.c.e === 1 &&
               c.f.length === 1 && !('g' in c.f[0]) && c.f[0].h === 2 &&
               JSON.stringify(c).indexOf('null') < 0;
      })(),
      (function () {
        var pf = pageFormat('t', 't', 'https://example.com/v.mp4', 360);
        return !('audioUrl' in pf) && !('audioMime' in pf) && pf.muxable === false;
      })()
    ];
    for (var i = 0; i < checks.length; i++) {
      if (!checks[i]) throw new Error('selfTest failed at check ' + i);
    }
    return 'ok:' + version;
  }

  return { version: version, selfTest: selfTest, extract: extract };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = ShoufExtractor;
}
