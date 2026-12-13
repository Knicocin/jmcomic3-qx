/*
 * 禁漫天堂3 (JMComic3) Quantumult X 自动签到 + 自动补签 + 全勤奖励脚本
 * -----------------------------------------------------------------------------
 * 双模式单文件自包含脚本（零外部依赖，完全兼容 Quantumult X JavaScriptCore）：
 *
 * 模式 1 — 凭证自动捕获（script-request-header，配合 rewrite/jmcomic3_checkin.conf）：
 *   在禁漫天堂3 中点击右上角日历图标（触发 GET /daily?user_id=...）时，自动从请求中提取
 *   uid、Authorization(Bearer JWT)、Cookie(AVS)、API 域名与版本号，存入本机 $prefs。
 *   （若同时启用 jmcomic3_adblock.js，POST /login 也会静默同步最新凭证到同一键。）
 *
 * 模式 2 — 每日定时自动签到与补签（[task_local] Cron 任务）：
 *   1. 多线路容错（优先上次可用线路 -> 已知 jm3_Server -> 自动解密 newsvr-2025.txt 发现新域）
 *   2. GET  /daily?user_id=...&lang=TW          读取签到日历、daily_id 与本月补签额度
 *   3. POST /daily_chk?lang=TW                  执行今日签到（未签时）
 *   4. POST /daily_chk?lang=TW (+ &date=...)    自动补签本月漏签日（消耗官方免费补签额度）
 *   5. POST /daily_list/filter?lang=TW          当月全签后自动领取全勤奖励
 *   6. 通过 $notify 汇报本次签到、补签与奖励结果
 */

(function () {
  "use strict";

  // ===================== 可配置开关 =====================
  var ENABLE_AUTO_MAKEUP = true;      // 是否自动补签本月漏签日期（使用官方补签额度）
  var ENABLE_FULL_ATTENDANCE = true;  // 当月全签后是否自动领取全勤奖励
  var MAX_MAKEUP_PER_RUN = 5;         // 单次定时运行最多补签天数
  var FETCH_TIMEOUT_MS = 6500;        // 单次 HTTP 请求超时（毫秒，快速跳过死节点防止 QX 任务总超时）
  var HTTP_5XX_MAX_ATTEMPTS = 6;      // 单线路遇 HTTP 500/502/503/504 源站抖动时的快速重试次数
  var HTTP_5XX_RETRY_DELAY_MS = 400;  // 5xx 重试固定间隔（毫秒，6 次总等待仅 ~2s）

  // ===================== 常量定义 =====================
  var PREFS_CREDS_KEY = "jmcomic3_checkin_creds";
  var PREFS_MAKEUP_KEY = "jmcomic3_makeup_state";
  var PREFS_FULL_BONUS_KEY = "jmcomic3_full_bonus_month";

  var PRIMARY_SEED = "185Hcomic3PAPP7R";
  var CANDIDATE_SEEDS = ["185Hcomic3PAPP7R", "18comicAPPContent"];
  var TOS_DOMAIN_SECRET = "diosfjckwpqpdfjkvnqQjsik";
  var TOS_DOMAIN_URLS = [
    "https://rup4a04-c02.tos-cn-hongkong.bytepluses.com/newsvr-2025.txt",
    "https://rup4a04-c01.tos-ap-southeast-1.bytepluses.com/newsvr-2025.txt",
    "https://rup4a04-c03.tos-cn-beijing.bytepluses.com.cn/newsvr-2025.txt"
  ];
  // 优先响应快的 Cloudflare 存活线路，官方已弃用的線路5 (cdnutc.me) 置底兜底
  var DEFAULT_API_HOSTS = [
    "https://www.cdnutc.cc",
    "https://www.cdnutc.club",
    "https://www.cdngwc.club",
    "https://www.cdngwc.net",
    "https://www.cdnutc.me"
  ];
  var DEFAULT_APP_VERSION = "2.1.15";
  var DEFAULT_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

  // ===================== 基础工具函数 =====================
  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isPlainObject(val) {
    return val !== null && typeof val === "object" && !Array.isArray(val);
  }

  function log(msg) {
    console.log("[JMComic3-Checkin] " + msg);
  }

  function notify(title, subtitle, body) {
    if (typeof $notify === "function") {
      $notify(title, subtitle || "", body || "");
    } else {
      log("NOTIFY | " + title + " | " + (subtitle || "") + " | " + (body || ""));
    }
  }

  function prefsGet(key) {
    if (typeof $prefs !== "undefined" && $prefs && typeof $prefs.valueForKey === "function") {
      return $prefs.valueForKey(key);
    }
    return null;
  }

  function prefsSet(key, val) {
    if (typeof $prefs !== "undefined" && $prefs && typeof $prefs.setValueForKey === "function") {
      return $prefs.setValueForKey(String(val), key);
    }
    return false;
  }

  function getHeader(headers, name) {
    if (!headers || typeof headers !== "object") return "";
    var target = name.toLowerCase();
    for (var k in headers) {
      if (hasOwn(headers, k) && k.toLowerCase() === target) {
        var v = headers[k];
        return v === undefined || v === null ? "" : String(v);
      }
    }
    return "";
  }

  function getQueryParam(url, name) {
    if (typeof url !== "string") return "";
    var qIdx = url.indexOf("?");
    if (qIdx === -1) return "";
    var hashIdx = url.indexOf("#", qIdx);
    var query = hashIdx === -1 ? url.slice(qIdx + 1) : url.slice(qIdx + 1, hashIdx);
    var parts = query.split("&");
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf("=");
      var k = eq === -1 ? parts[i] : parts[i].slice(0, eq);
      if (k === name) {
        var rawVal = eq === -1 ? "" : parts[i].slice(eq + 1);
        try {
          return decodeURIComponent(rawVal.replace(/\+/g, " "));
        } catch (_e) {
          return rawVal;
        }
      }
    }
    return "";
  }

  function extractOrigin(url) {
    if (typeof url !== "string") return "";
    var m = url.match(/^(https?:\/\/[^/?#]+)/i);
    return m ? m[1] : "";
  }

  function normalizeHost(host) {
    var raw = host;
    if (Array.isArray(raw)) {
      raw = raw.length > 0 ? raw[0] : "";
    } else if (isPlainObject(raw)) {
      raw = raw.host || raw.domain || raw.url || "";
    }
    if (typeof raw !== "string") return "";
    // 剥离 newsvr-2025.txt jm3_Server 二元数组转字符串或手工配置遗留的 ",線路1" 标签与路径后缀
    var h = raw.split(",")[0].split(";")[0].trim();
    if (!h) return "";
    var proto = "https://";
    if (/^http:\/\//i.test(h)) {
      proto = "http://";
      h = h.slice(7);
    } else if (/^https:\/\//i.test(h)) {
      h = h.slice(8);
    }
    var slashIdx = h.search(/[/?#\s]/);
    if (slashIdx !== -1) {
      h = h.slice(0, slashIdx);
    }
    if (!/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?$/i.test(h)) {
      return "";
    }
    return proto + h.toLowerCase();
  }

  function delayMs(ms) {
    if (typeof setTimeout === "function" && ms > 0) {
      return new Promise(function (resolve) {
        setTimeout(resolve, ms);
      });
    }
    return Promise.resolve();
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function getUtc8DateParts() {
    var d = new Date(Date.now() + 8 * 3600 * 1000);
    var year = d.getUTCFullYear();
    var month = d.getUTCMonth() + 1;
    var day = d.getUTCDate();
    var daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return {
      year: year,
      month: month,
      day: day,
      daysInMonth: daysInMonth,
      dateStr: year + "-" + pad2(month) + "-" + pad2(day),
      monthKey: year + "-" + month
    };
  }

  // ===================== 模式 1：MitM 自动捕获凭证 =====================
  if (typeof $request !== "undefined" && $request && $request.url) {
    try {
      var reqUrl = String($request.url);
      var reqHeaders = $request.headers || {};
      var uid = getQueryParam(reqUrl, "user_id").trim();
      var auth = getHeader(reqHeaders, "Authorization").trim();
      var jwt = auth.replace(/^Bearer\s+/i, "").trim();
      var cookie = getHeader(reqHeaders, "Cookie").trim();
      var tp = getHeader(reqHeaders, "Tokenparam").trim();
      var appVersion = DEFAULT_APP_VERSION;
      if (tp && tp.indexOf(",") !== -1) {
        var verPart = tp.slice(tp.indexOf(",") + 1).trim();
        if (verPart) appVersion = verPart;
      }
      var apiHost = extractOrigin(reqUrl);

      if (uid && jwt) {
        var prevRaw = prefsGet(PREFS_CREDS_KEY);
        var prev = null;
        if (prevRaw) {
          try {
            prev = JSON.parse(prevRaw);
          } catch (_e) {
            prev = null;
          }
        }
        var nextCreds = {
          uid: uid,
          jwt: jwt,
          cookie: cookie || (prev && prev.cookie ? prev.cookie : ""),
          apiHost: apiHost || (prev && prev.apiHost ? prev.apiHost : ""),
          appVersion: appVersion,
          updatedAt: Date.now()
        };
        var changed =
          !prev ||
          prev.uid !== nextCreds.uid ||
          prev.jwt !== nextCreds.jwt ||
          prev.cookie !== nextCreds.cookie ||
          prev.apiHost !== nextCreds.apiHost;

        prefsSet(PREFS_CREDS_KEY, JSON.stringify(nextCreds));
        log("captured creds from /daily: uid=" + uid + " host=" + nextCreds.apiHost);
        if (changed) {
          notify(
            "禁漫天堂3 自动签到",
            "登录凭证已捕获",
            "UID: " + uid + "\n线路: " + (nextCreds.apiHost || "默认") + "\n后续将按定时任务自动签到与补签"
          );
        }
      } else {
        log("skip /daily capture: missing uid or Authorization (uid=" + uid + ", hasJwt=" + !!jwt + ")");
      }
    } catch (capErr) {
      log("capture error: " + (capErr && capErr.message ? capErr.message : String(capErr)));
    }
    return $done({});
  }

  // ===================== 纯 JS UTF-8 编解码 =====================
  function utf8ToBytes(str) {
    var out = [];
    var len = str.length;
    for (var i = 0; i < len; i++) {
      var cp = str.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < len) {
        var low = str.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = ((cp - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          i++;
        }
      }
      if (cp < 0x80) {
        out.push(cp);
      } else if (cp < 0x800) {
        out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      } else if (cp < 0x10000) {
        out.push(
          0xe0 | (cp >> 12),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
      } else {
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
      }
    }
    return out;
  }

  function bytesToUtf8(bytes) {
    var chunks = [];
    var i = 0;
    var len = bytes.length;
    while (i < len) {
      var b0 = bytes[i++];
      if (b0 < 0x80) {
        chunks.push(String.fromCharCode(b0));
      } else if (b0 >= 0xc2 && b0 <= 0xdf) {
        if (i >= len) return null;
        var b1 = bytes[i++];
        if ((b1 & 0xc0) !== 0x80) return null;
        chunks.push(String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f)));
      } else if (b0 >= 0xe0 && b0 <= 0xef) {
        if (i + 1 >= len) return null;
        var c1 = bytes[i++];
        var c2 = bytes[i++];
        if ((c1 & 0xc0) !== 0x80 || (c2 & 0xc0) !== 0x80) return null;
        var cp3 = ((b0 & 0x0f) << 12) | ((c1 & 0x3f) << 6) | (c2 & 0x3f);
        if (cp3 < 0x800 || (cp3 >= 0xd800 && cp3 <= 0xdfff)) return null;
        chunks.push(String.fromCharCode(cp3));
      } else if (b0 >= 0xf0 && b0 <= 0xf4) {
        if (i + 2 >= len) return null;
        var d1 = bytes[i++];
        var d2 = bytes[i++];
        var d3 = bytes[i++];
        if (
          (d1 & 0xc0) !== 0x80 ||
          (d2 & 0xc0) !== 0x80 ||
          (d3 & 0xc0) !== 0x80
        ) {
          return null;
        }
        var cp4 =
          ((b0 & 0x07) << 18) |
          ((d1 & 0x3f) << 12) |
          ((d2 & 0x3f) << 6) |
          (d3 & 0x3f);
        if (cp4 < 0x10000 || cp4 > 0x10ffff) return null;
        cp4 -= 0x10000;
        chunks.push(
          String.fromCharCode(0xd800 | (cp4 >> 10), 0xdc00 | (cp4 & 0x3ff))
        );
      } else {
        return null;
      }
    }
    return chunks.join("");
  }

  // ===================== 纯 JS Base64 解码 =====================
  var B64_CHARS =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var B64_MAP = (function () {
    var map = new Int16Array(128);
    for (var i = 0; i < 128; i++) map[i] = -1;
    for (var j = 0; j < B64_CHARS.length; j++) {
      map[B64_CHARS.charCodeAt(j)] = j;
    }
    return map;
  })();

  function base64Decode(str) {
    if (typeof str !== "string") return null;
    var clean = str.replace(/[^A-Za-z0-9+/=]+/g, "");
    var len = clean.length;
    if (len === 0 || len % 4 !== 0) return null;

    var pad = 0;
    if (clean.charCodeAt(len - 1) === 61) pad++;
    if (clean.charCodeAt(len - 2) === 61) pad++;

    var out = [];
    for (var i = 0; i < len; i += 4) {
      var c0 = clean.charCodeAt(i);
      var c1 = clean.charCodeAt(i + 1);
      var c2 = clean.charCodeAt(i + 2);
      var c3 = clean.charCodeAt(i + 3);

      var v0 = c0 < 128 ? B64_MAP[c0] : -1;
      var v1 = c1 < 128 ? B64_MAP[c1] : -1;
      var isLast = i + 4 === len;
      var v2 = c2 === 61 && isLast && pad >= 2 ? 0 : c2 < 128 ? B64_MAP[c2] : -1;
      var v3 = c3 === 61 && isLast && pad >= 1 ? 0 : c3 < 128 ? B64_MAP[c3] : -1;

      if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;

      var triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
      out.push((triplet >> 16) & 0xff);
      if (!(isLast && pad >= 2)) out.push((triplet >> 8) & 0xff);
      if (!(isLast && pad >= 1)) out.push(triplet & 0xff);
    }
    return out;
  }

  // ===================== 纯 JS MD5 (RFC 1321) =====================
  var MD5_S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
  ];
  var MD5_K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
    0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
    0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
    0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
    0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
    0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
  ];

  function md5Hex(str) {
    var msg = utf8ToBytes(str);
    var origLen = msg.length;
    var bitLenLow = (origLen * 8) >>> 0;
    var bitLenHigh = Math.floor((origLen * 8) / 4294967296) >>> 0;

    msg.push(0x80);
    while (msg.length % 64 !== 56) {
      msg.push(0);
    }
    msg.push(
      bitLenLow & 0xff,
      (bitLenLow >>> 8) & 0xff,
      (bitLenLow >>> 16) & 0xff,
      (bitLenLow >>> 24) & 0xff,
      bitLenHigh & 0xff,
      (bitLenHigh >>> 8) & 0xff,
      (bitLenHigh >>> 16) & 0xff,
      (bitLenHigh >>> 24) & 0xff
    );

    var a0 = 0x67452301;
    var b0 = 0xefcdab89;
    var c0 = 0x98badcfe;
    var d0 = 0x10325476;
    var M = new Int32Array(16);

    for (var offset = 0; offset < msg.length; offset += 64) {
      for (var j = 0; j < 16; j++) {
        var p = offset + j * 4;
        M[j] =
          msg[p] |
          (msg[p + 1] << 8) |
          (msg[p + 2] << 16) |
          (msg[p + 3] << 24);
      }

      var A = a0;
      var B = b0;
      var C = c0;
      var D = d0;

      for (var i = 0; i < 64; i++) {
        var F, g;
        if (i < 16) {
          F = (B & C) | (~B & D);
          g = i;
        } else if (i < 32) {
          F = (D & B) | (~D & C);
          g = (5 * i + 1) & 15;
        } else if (i < 48) {
          F = B ^ C ^ D;
          g = (3 * i + 5) & 15;
        } else {
          F = C ^ (B | ~D);
          g = (7 * i) & 15;
        }
        var sum = (A + F + MD5_K[i] + M[g]) | 0;
        var s = MD5_S[i];
        var rot = (sum << s) | (sum >>> (32 - s));
        A = D;
        D = C;
        C = B;
        B = (B + rot) | 0;
      }

      a0 = (a0 + A) | 0;
      b0 = (b0 + B) | 0;
      c0 = (c0 + C) | 0;
      d0 = (d0 + D) | 0;
    }

    var words = [a0, b0, c0, d0];
    var hex = "";
    var digits = "0123456789abcdef";
    for (var w = 0; w < 4; w++) {
      var val = words[w];
      for (var b = 0; b < 4; b++) {
        var byteVal = (val >>> (b * 8)) & 0xff;
        hex += digits[(byteVal >>> 4) & 0x0f] + digits[byteVal & 0x0f];
      }
    }
    return hex;
  }

  // ===================== 纯 JS AES-128/192/256 ECB 解密 + PKCS7 =====================
  var AES_SBOX = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16
  ];

  var AES_INV_SBOX = (function () {
    var inv = new Uint8Array(256);
    for (var i = 0; i < 256; i++) {
      inv[AES_SBOX[i]] = i;
    }
    return inv;
  })();

  var AES_RCON = [0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

  function xtime(x) {
    return ((x << 1) ^ (x & 0x80 ? 0x1b : 0x00)) & 0xff;
  }

  function gfMul(a, b) {
    var res = 0;
    var cur = a;
    var m = b;
    while (m > 0) {
      if (m & 1) res ^= cur;
      cur = xtime(cur);
      m >>>= 1;
    }
    return res;
  }

  function aesExpandKey(keyBytes) {
    var nk = keyBytes.length >>> 2;
    var nr = nk + 6;
    var totalWords = 4 * (nr + 1);
    var w = new Uint8Array(totalWords * 4);
    for (var i = 0; i < keyBytes.length; i++) {
      w[i] = keyBytes[i];
    }

    var temp0, temp1, temp2, temp3, t;
    for (var wordIdx = nk; wordIdx < totalWords; wordIdx++) {
      var prev = (wordIdx - 1) * 4;
      temp0 = w[prev];
      temp1 = w[prev + 1];
      temp2 = w[prev + 2];
      temp3 = w[prev + 3];

      if (wordIdx % nk === 0) {
        t = temp0;
        temp0 = AES_SBOX[temp1] ^ AES_RCON[wordIdx / nk];
        temp1 = AES_SBOX[temp2];
        temp2 = AES_SBOX[temp3];
        temp3 = AES_SBOX[t];
      } else if (nk > 6 && wordIdx % nk === 4) {
        temp0 = AES_SBOX[temp0];
        temp1 = AES_SBOX[temp1];
        temp2 = AES_SBOX[temp2];
        temp3 = AES_SBOX[temp3];
      }

      var back = (wordIdx - nk) * 4;
      var cur = wordIdx * 4;
      w[cur] = w[back] ^ temp0;
      w[cur + 1] = w[back + 1] ^ temp1;
      w[cur + 2] = w[back + 2] ^ temp2;
      w[cur + 3] = w[back + 3] ^ temp3;
    }

    return { rk: w, nr: nr };
  }

  function addRoundKey(s, rk, round) {
    var off = round * 16;
    for (var i = 0; i < 16; i++) {
      s[i] ^= rk[off + i];
    }
  }

  function aesDecryptBlock(block, offset, rk, nr, out, outOffset) {
    var s = new Uint8Array(16);
    var i;
    for (i = 0; i < 16; i++) s[i] = block[offset + i];

    addRoundKey(s, rk, nr);

    for (var r = nr - 1; r >= 0; r--) {
      var t = s[13];
      s[13] = s[9];
      s[9] = s[5];
      s[5] = s[1];
      s[1] = t;

      t = s[2];
      s[2] = s[10];
      s[10] = t;
      t = s[6];
      s[6] = s[14];
      s[14] = t;

      t = s[3];
      s[3] = s[7];
      s[7] = s[11];
      s[11] = s[15];
      s[15] = t;

      for (i = 0; i < 16; i++) s[i] = AES_INV_SBOX[s[i]];

      addRoundKey(s, rk, r);

      if (r > 0) {
        for (var c = 0; c < 4; c++) {
          var idx = c * 4;
          var a0 = s[idx];
          var a1 = s[idx + 1];
          var a2 = s[idx + 2];
          var a3 = s[idx + 3];
          s[idx] = gfMul(a0, 0x0e) ^ gfMul(a1, 0x0b) ^ gfMul(a2, 0x0d) ^ gfMul(a3, 0x09);
          s[idx + 1] = gfMul(a0, 0x09) ^ gfMul(a1, 0x0e) ^ gfMul(a2, 0x0b) ^ gfMul(a3, 0x0d);
          s[idx + 2] = gfMul(a0, 0x0d) ^ gfMul(a1, 0x09) ^ gfMul(a2, 0x0e) ^ gfMul(a3, 0x0b);
          s[idx + 3] = gfMul(a0, 0x0b) ^ gfMul(a1, 0x0d) ^ gfMul(a2, 0x09) ^ gfMul(a3, 0x0e);
        }
      }
    }

    for (i = 0; i < 16; i++) out[outOffset + i] = s[i];
  }

  function aesEcbDecryptFromBase64(b64Str, keyStr) {
    var cipher = base64Decode(b64Str);
    if (!cipher || cipher.length === 0 || cipher.length % 16 !== 0) {
      return null;
    }
    var keyBytes = utf8ToBytes(keyStr);
    if (keyBytes.length !== 16 && keyBytes.length !== 24 && keyBytes.length !== 32) {
      return null;
    }
    var expanded = aesExpandKey(keyBytes);
    var plain = new Uint8Array(cipher.length);
    for (var i = 0; i < cipher.length; i += 16) {
      aesDecryptBlock(cipher, i, expanded.rk, expanded.nr, plain, i);
    }

    var padLen = plain[plain.length - 1];
    if (padLen < 1 || padLen > 16 || padLen > plain.length) {
      return null;
    }
    for (var j = plain.length - padLen; j < plain.length; j++) {
      if (plain[j] !== padLen) return null;
    }
    var unpadded = plain.subarray(0, plain.length - padLen);
    return bytesToUtf8(unpadded);
  }

  // ===================== JMComic3 接口请求与解密 =====================
  function decodeEnvelope(rawBody, ts) {
    if (typeof rawBody !== "string" || rawBody.length === 0) {
      return { ok: false, reason: "空响应体" };
    }
    var env;
    try {
      env = JSON.parse(rawBody);
    } catch (_e) {
      return { ok: false, reason: "非 JSON 响应" };
    }
    if (!isPlainObject(env)) {
      return { ok: false, reason: "外层格式异常" };
    }
    if (Number(env.code) !== 200) {
      var errText = env.errorMsg || env.msg || env.message || ("code=" + env.code);
      return { ok: false, authError: Number(env.code) === 401 || Number(env.code) === 403, reason: String(errText) };
    }
    if (isPlainObject(env.data) || Array.isArray(env.data)) {
      return { ok: true, data: env.data };
    }
    if (typeof env.data !== "string" || env.data.length === 0) {
      return { ok: false, reason: "data 为空" };
    }
    for (var i = 0; i < CANDIDATE_SEEDS.length; i++) {
      var keyHex = md5Hex(String(ts) + CANDIDATE_SEEDS[i]);
      var plain = aesEcbDecryptFromBase64(env.data, keyHex);
      if (!plain) continue;
      try {
        var parsed = JSON.parse(plain.trim());
        return { ok: true, data: parsed };
      } catch (_pe) {
        // 尝试下一个候选种子
      }
    }
    return { ok: false, reason: "AES 解密失败" };
  }

  function buildApiHeaders(creds, ts, isPost) {
    var appVer = creds.appVersion || DEFAULT_APP_VERSION;
    var headers = {
      Tokenparam: String(ts) + "," + appVer,
      Token: md5Hex(String(ts) + PRIMARY_SEED),
      Authorization: "Bearer " + creds.jwt,
      "User-Agent": DEFAULT_UA
    };
    if (creds.cookie) {
      headers.Cookie = creds.cookie;
    }
    if (isPost) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
    return headers;
  }

  function fetchApi(method, url, body, creds, ts) {
    var req = {
      url: url,
      method: method,
      headers: buildApiHeaders(creds, ts, method === "POST"),
      timeout: FETCH_TIMEOUT_MS
    };
    if (body !== null && typeof body !== "undefined") {
      req.body = body;
    }
    return $task.fetch(req).then(
      function (resp) {
        var status = resp && typeof resp.statusCode !== "undefined" ? Number(resp.statusCode) : 0;
        if (status === 401 || status === 403) {
          return { ok: false, authError: true, status: status, reason: "HTTP " + status };
        }
        if (status < 200 || status >= 300) {
          return { ok: false, status: status, reason: "HTTP " + status };
        }
        var dec = decodeEnvelope(resp.body, ts);
        dec.status = status;
        return dec;
      },
      function (err) {
        var msg = err && err.error ? String(err.error) : String(err || "网络请求失败");
        return { ok: false, status: 0, reason: msg };
      }
    );
  }

  function isTransient5xx(res) {
    if (!res || res.ok || res.authError) return false;
    var st = Number(res.status || 0);
    if (st >= 500 && st <= 599) return true;
    // 偶发空包 / 非 JSON 错误页（Cloudflare/Nginx HTML 网关页）也视为源站瞬时抖动
    if (st === 200 && (res.reason === "空响应体" || res.reason === "非 JSON 响应")) return true;
    return false;
  }

  function fetchApiWithRetry(method, host, pathAndQuery, body, creds, maxAttempts) {
    var limit = maxAttempts && maxAttempts > 0 ? maxAttempts : HTTP_5XX_MAX_ATTEMPTS;
    var attempt = 0;

    function runOnce() {
      attempt++;
      var ts = Math.floor(Date.now() / 1000);
      var url = host + pathAndQuery;
      return fetchApi(method, url, body, creds, ts).then(function (res) {
        res.ts = ts;
        res.attempts = attempt;
        if (res.ok || res.authError) {
          return res;
        }
        if (attempt < limit && isTransient5xx(res)) {
          log(
            "transient " + res.reason + " on " + host + pathAndQuery.split("?")[0] +
            " (retry " + attempt + "/" + (limit - 1) + ")"
          );
          return delayMs(HTTP_5XX_RETRY_DELAY_MS).then(runOnce);
        }
        return res;
      });
    }

    return runOnce();
  }

  function discoverHostsFromTos() {
    var keyHex = md5Hex(TOS_DOMAIN_SECRET);
    var idx = 0;

    function nextUrl() {
      if (idx >= TOS_DOMAIN_URLS.length) {
        return Promise.resolve([]);
      }
      var u = TOS_DOMAIN_URLS[idx++];
      return $task.fetch({ url: u, method: "GET", timeout: 6000 }).then(
        function (resp) {
          if (!resp || Number(resp.statusCode) < 200 || Number(resp.statusCode) >= 300 || !resp.body) {
            return nextUrl();
          }
          var plain = aesEcbDecryptFromBase64(resp.body, keyHex);
          if (!plain) return nextUrl();
          try {
            var parsed = JSON.parse(plain.trim());
            var out = [];
            var deprioritized = [];

            // jm3_Server 格式为 [["www.cdnutc.club", "線路1"], ...]；对齐官方前端将 "線路5" 置底
            if (Array.isArray(parsed.jm3_Server)) {
              for (var k = 0; k < parsed.jm3_Server.length; k++) {
                var entry = parsed.jm3_Server[k];
                var label = Array.isArray(entry) && entry.length > 1 ? String(entry[1] || "") : "";
                var nhJm3 = normalizeHost(entry);
                if (!nhJm3) continue;
                if (label === "線路5") {
                  if (deprioritized.indexOf(nhJm3) === -1) deprioritized.push(nhJm3);
                } else if (out.indexOf(nhJm3) === -1) {
                  out.push(nhJm3);
                }
              }
            }

            var otherLists = [parsed.Server, parsed.Setting];
            for (var li = 0; li < otherLists.length; li++) {
              if (Array.isArray(otherLists[li])) {
                for (var j = 0; j < otherLists[li].length; j++) {
                  var nh = normalizeHost(otherLists[li][j]);
                  if (nh && out.indexOf(nh) === -1 && deprioritized.indexOf(nh) === -1) {
                    out.push(nh);
                  }
                }
              }
            }

            for (var d = 0; d < deprioritized.length; d++) {
              if (out.indexOf(deprioritized[d]) === -1) out.push(deprioritized[d]);
            }
            return out.length > 0 ? out : nextUrl();
          } catch (_e) {
            return nextUrl();
          }
        },
        function () {
          return nextUrl();
        }
      );
    }

    return nextUrl();
  }

  function fetchDailyPanelWithFailover(creds) {
    var tried = {};
    var responsive5xxHosts = [];
    var queue = [];
    if (creds.apiHost) {
      var nh0 = normalizeHost(creds.apiHost);
      if (nh0) queue.push(nh0);
    }
    for (var i = 0; i < DEFAULT_API_HOSTS.length; i++) {
      var nh = normalizeHost(DEFAULT_API_HOSTS[i]);
      if (nh && queue.indexOf(nh) === -1) queue.push(nh);
    }

    var sawAuthError = false;
    var lastReason = "";
    var dailyPath = "/daily?user_id=" + encodeURIComponent(creds.uid) + "&lang=TW";

    function tryList(hosts, allowRevisit, attemptsPerHost) {
      var pos = 0;
      function step() {
        while (pos < hosts.length && !allowRevisit && tried[hosts[pos]]) {
          pos++;
        }
        if (pos >= hosts.length) {
          return Promise.resolve(null);
        }
        var host = hosts[pos++];
        tried[host] = true;
        return fetchApiWithRetry("GET", host, dailyPath, null, creds, attemptsPerHost).then(function (res) {
          if (res.ok && isPlainObject(res.data)) {
            return { host: host, ts: res.ts, panel: res.data };
          }
          if (res.authError) sawAuthError = true;
          if (isTransient5xx(res) && responsive5xxHosts.indexOf(host) === -1) {
            responsive5xxHosts.push(host);
          }
          lastReason = host + " (" + res.reason + ")";
          log("daily failed on " + lastReason);
          return step();
        });
      }
      return step();
    }

    return tryList(queue, false, HTTP_5XX_MAX_ATTEMPTS).then(function (found) {
      if (found) return found;
      if (sawAuthError) {
        return { authError: true, reason: lastReason };
      }
      return discoverHostsFromTos().then(function (discovered) {
        var nextAttempt = (!discovered || discovered.length === 0)
          ? Promise.resolve(null)
          : tryList(discovered, false, HTTP_5XX_MAX_ATTEMPTS);
        return nextAttempt.then(function (found2) {
          if (found2) return found2;
          if (sawAuthError || responsive5xxHosts.length === 0) {
            return { authError: sawAuthError, reason: lastReason || "全部线路不可用" };
          }
          // 二次兜底：若存在能快速返回 5xx 的存活网关（如源站 PHP 进程池高负载抖动），停顿 1.2s 后再做一轮快刷
          log("re-trying " + responsive5xxHosts.length + " responsive 5xx host(s) after cooldown...");
          return delayMs(1200).then(function () {
            return tryList(responsive5xxHosts, true, 3).then(function (found3) {
              return found3 || { authError: sawAuthError, reason: lastReason || "全部线路不可用" };
            });
          });
        });
      });
    });
  }

  // ===================== 日历解析与结果判定 =====================
  function parseDailyRecord(record) {
    var cells = [];
    if (!Array.isArray(record)) return cells;

    function pushCell(cell) {
      if (!isPlainObject(cell)) return;
      var day = parseInt(String(cell.date || "0"), 10);
      if (!day || day <= 0) return;
      var signed = cell.signed;
      var state = 2; // 0=漏签(false), 1=已签(true), 2=未来(null)
      if (signed === true || signed === 1 || signed === "true") {
        state = 1;
      } else if (signed === false || signed === 0 || signed === "false") {
        state = 0;
      }
      cells.push({ day: day, state: state });
    }

    for (var i = 0; i < record.length; i++) {
      var entry = record[i];
      if (Array.isArray(entry)) {
        for (var j = 0; j < entry.length; j++) {
          pushCell(entry[j]);
        }
      } else {
        pushCell(entry);
      }
    }

    cells.sort(function (a, b) {
      return a.day - b.day;
    });
    return cells;
  }

  function extractMsg(data) {
    if (typeof data === "string") return data;
    if (!isPlainObject(data)) return "";
    if (typeof data.msg === "string" && data.msg) return data.msg;
    if (typeof data.message === "string" && data.message) return data.message;
    if (typeof data.errorMsg === "string" && data.errorMsg) return data.errorMsg;
    return JSON.stringify(data);
  }

  function isQuotaExhaustedMsg(msg) {
    return /次數已用|次数已用|已用完|額度|额度|不足|上限|無法補簽|无法补签|超過|超过/.test(msg);
  }

  function isAlreadySignedMsg(msg) {
    return /已經簽到|已经签到|已簽到|已签到|重複|重复/.test(msg);
  }

  function isSuccessMsg(msg) {
    if (!msg) return false;
    if (/失敗|失败|錯誤|错误|無法|无法|不足|上限|用完|未登入|未登录/.test(msg)) {
      return false;
    }
    return /成功|獲得|获得|領取|领取|完成|JCoin|jcoin|經驗|经验/.test(msg);
  }

  function readMakeupState(monthKey) {
    var raw = prefsGet(PREFS_MAKEUP_KEY);
    if (raw) {
      try {
        var obj = JSON.parse(raw);
        if (isPlainObject(obj) && obj.month === monthKey && typeof obj.used === "number") {
          return { month: monthKey, used: Math.max(0, obj.used) };
        }
      } catch (_e) {}
    }
    return { month: monthKey, used: 0 };
  }

  // ===================== 模式 2：定时任务主流程 =====================
  function runCheckinTask() {
    var rawCreds = prefsGet(PREFS_CREDS_KEY);
    if (!rawCreds) {
      notify(
        "禁漫天堂3 自动签到",
        "未检测到登录凭证",
        "请先启用 jmcomic3_checkin.conf，打开禁漫天堂3并点一次右上角日历图标 📅 自动获取凭证。"
      );
      return Promise.resolve();
    }

    var creds;
    try {
      creds = JSON.parse(rawCreds);
    } catch (_e) {
      creds = null;
    }
    if (!isPlainObject(creds) || !creds.uid || !creds.jwt) {
      notify(
        "禁漫天堂3 自动签到",
        "登录凭证不完整",
        "请打开禁漫天堂3并点击右上角日历图标 📅 重新捕获凭证。"
      );
      return Promise.resolve();
    }

    var now = getUtc8DateParts();

    return fetchDailyPanelWithFailover(creds).then(function (panelRes) {
      if (!panelRes || !panelRes.panel) {
        if (panelRes && panelRes.authError) {
          notify(
            "禁漫天堂3 自动签到",
            "登录凭证已过期",
            "接口鉴权失败（" + panelRes.reason + "），请打开禁漫天堂3点一下日历图标 📅 刷新凭证。"
          );
        } else {
          notify(
            "禁漫天堂3 自动签到",
            "获取签到面板失败",
            "所有线路均请求失败，最后错误：" + (panelRes ? panelRes.reason : "未知")
          );
        }
        return;
      }

      var host = panelRes.host;
      var panel = panelRes.panel;

      // 记住本次可用线路，下次优先尝试
      if (host && creds.apiHost !== host) {
        creds.apiHost = host;
        prefsSet(PREFS_CREDS_KEY, JSON.stringify(creds));
      }

      var dailyId =
        panel.daily_id !== undefined && panel.daily_id !== null
          ? String(panel.daily_id).trim()
          : "";
      var makeupLimit = parseInt(String(panel.makeup_limit !== undefined ? panel.makeup_limit : "5"), 10);
      if (isNaN(makeupLimit) || makeupLimit < 0) makeupLimit = 5;

      var cells = parseDailyRecord(panel.record);
      var todayCell = null;
      var missedCells = [];
      for (var i = 0; i < cells.length; i++) {
        if (cells[i].day === now.day) {
          todayCell = cells[i];
        }
        if (cells[i].state === 0 && cells[i].day < now.day && cells[i].day <= now.daysInMonth) {
          missedCells.push(cells[i]);
        }
      }

      var todaySigned = !!(todayCell && todayCell.state === 1);
      var lines = [];
      var subtitleParts = [];

      // 步骤 1：今日签到
      var pToday;
      if (todaySigned) {
        lines.push("今日(" + now.dateStr + ")：已签到，无需重复");
        subtitleParts.push("今日已签");
        pToday = Promise.resolve();
      } else if (!dailyId) {
        lines.push("今日(" + now.dateStr + ")：未获取到 daily_id，已跳过");
        subtitleParts.push("缺少 daily_id");
        pToday = Promise.resolve();
      } else {
        var bodyToday =
          "user_id=" + encodeURIComponent(creds.uid) +
          "&daily_id=" + encodeURIComponent(dailyId);
        pToday = fetchApiWithRetry("POST", host, "/daily_chk?lang=TW", bodyToday, creds, HTTP_5XX_MAX_ATTEMPTS).then(
          function (r) {
            if (r.ok) {
              var msg = extractMsg(r.data);
              if (!msg && Array.isArray(r.data) && r.data.length === 0) {
                lines.push("今日(" + now.dateStr + ")：服务端返回空数组（登录凭证可能已失效，请打开禁漫3点一次日历图标刷新）");
                subtitleParts.push("凭证待刷新");
              } else {
                lines.push("今日(" + now.dateStr + ")：" + (msg || "已提交签到请求"));
                if (isSuccessMsg(msg) || isAlreadySignedMsg(msg)) {
                  if (todayCell) todayCell.state = 1;
                  subtitleParts.push(isAlreadySignedMsg(msg) ? "今日已签" : "签到成功");
                } else {
                  subtitleParts.push("签到返回提示");
                }
              }
            } else {
              lines.push("今日(" + now.dateStr + ")：签到失败（" + r.reason + "）");
              subtitleParts.push("签到失败");
            }
          }
        );
      }

      // 步骤 2：自动补签本月漏签日
      var pMakeup = pToday.then(function () {
        if (!ENABLE_AUTO_MAKEUP) {
          if (missedCells.length > 0) {
            lines.push("补签：检测到 " + missedCells.length + " 天漏签（自动补签开关已关闭）");
          }
          return;
        }
        if (missedCells.length === 0) {
          lines.push("补签：本月无漏签记录");
          return;
        }
        if (!dailyId) {
          lines.push("补签：未获取到 daily_id，已跳过");
          return;
        }

        var mkState = readMakeupState(now.monthKey);
        var remainingQuota = Math.max(0, makeupLimit - mkState.used);
        if (remainingQuota <= 0) {
          lines.push(
            "补签：发现 " + missedCells.length + " 天漏签，本月额度已用尽（" +
              mkState.used + "/" + makeupLimit + "）"
          );
          subtitleParts.push("补签额度已满");
          return;
        }

        var maxToRun = Math.min(remainingQuota, MAX_MAKEUP_PER_RUN, missedCells.length);
        var mkIdx = 0;
        var mkDone = 0;
        var mkDetails = [];

        function nextMakeup() {
          if (mkIdx >= maxToRun) {
            return Promise.resolve();
          }
          var targetCell = missedCells[mkIdx++];
          var dateStr = now.year + "-" + pad2(now.month) + "-" + pad2(targetCell.day);
          var bodyMk =
            "user_id=" + encodeURIComponent(creds.uid) +
            "&daily_id=" + encodeURIComponent(dailyId) +
            "&date=" + encodeURIComponent(dateStr);

          return fetchApiWithRetry("POST", host, "/daily_chk?lang=TW", bodyMk, creds, HTTP_5XX_MAX_ATTEMPTS).then(
            function (r) {
              if (!r.ok) {
                mkDetails.push(dateStr + " 失败(" + r.reason + ")");
                if (r.authError) return; // 停止后续补签
                return nextMakeup();
              }
              var msg = extractMsg(r.data);
              log("makeup " + dateStr + " -> " + msg);
              if (isAlreadySignedMsg(msg)) {
                targetCell.state = 1;
                mkDetails.push(dateStr + " 已签");
                return nextMakeup();
              }
              if (isSuccessMsg(msg)) {
                targetCell.state = 1;
                mkDone++;
                mkDetails.push(dateStr + " " + msg);
                return nextMakeup();
              }
              mkDetails.push(dateStr + " " + (msg || "未成功"));
              if (isQuotaExhaustedMsg(msg)) {
                mkState.used = makeupLimit; // 与服务端同步为额度已满
                return;
              }
              return nextMakeup();
            }
          );
        }

        return nextMakeup().then(function () {
          var newUsed = Math.min(makeupLimit, mkState.used + mkDone);
          prefsSet(
            PREFS_MAKEUP_KEY,
            JSON.stringify({ month: now.monthKey, used: newUsed })
          );
          if (mkDone > 0) {
            subtitleParts.push("补签 " + mkDone + " 天");
          }
          lines.push(
            "补签：本次成功 " + mkDone + " 天（本月记录 " + newUsed + "/" + makeupLimit + "）" +
              (mkDetails.length > 0 ? " [" + mkDetails.join("; ") + "]" : "")
          );
        });
      });

      // 步骤 3：当月全签后自动领取全勤奖励
      var pBonus = pMakeup.then(function () {
        if (!ENABLE_FULL_ATTENDANCE || cells.length < now.daysInMonth) return;
        var allSigned = true;
        for (var k = 0; k < cells.length; k++) {
          if (cells[k].state !== 1) {
            allSigned = false;
            break;
          }
        }
        if (!allSigned) return;
        if (prefsGet(PREFS_FULL_BONUS_KEY) === now.monthKey) {
          lines.push("全勤：本月全勤奖励已领取");
          return;
        }
        var bodyBonus = "data=" + encodeURIComponent(String(now.month));
        return fetchApiWithRetry("POST", host, "/daily_list/filter?lang=TW", bodyBonus, creds, HTTP_5XX_MAX_ATTEMPTS).then(
          function (r) {
            if (r.ok) {
              var msg = extractMsg(r.data);
              prefsSet(PREFS_FULL_BONUS_KEY, now.monthKey);
              subtitleParts.push("已领全勤");
              lines.push("全勤奖励：" + (msg || "领取成功"));
            } else {
              lines.push("全勤奖励：请求失败（" + r.reason + "）");
            }
          }
        );
      });

      return pBonus.then(function () {
        lines.push("线路：" + host.replace(/^https?:\/\//i, ""));
        var subtitle = subtitleParts.length > 0 ? subtitleParts.join(" · ") : "执行完成";
        log(subtitle + " | " + lines.join(" | "));
        notify("禁漫天堂3 自动签到", subtitle, lines.join("\n"));
      });
    });
  }

  runCheckinTask().then(
    function () {
      $done();
    },
    function (err) {
      log("fatal error: " + (err && err.message ? err.message : String(err)));
      notify(
        "禁漫天堂3 自动签到",
        "脚本运行异常",
        err && err.message ? err.message : String(err)
      );
      $done();
    }
  );
})();
