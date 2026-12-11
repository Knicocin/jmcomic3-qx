/*
 * 禁漫天堂3 (JMComic3) Quantumult X API 去广告脚本
 * -----------------------------------------------------------------------------
 * 特性：
 * - 单文件自包含、零外部依赖，完全兼容 Quantumult X JavaScriptCore 环境
 *   （不依赖 atob/btoa/TextEncoder/TextDecoder/window/Buffer/require/crypto）。
 * - 同时支持 script-echo-response（/ad_content_all、/advertise_all 直出，绕开
 *   256KB 响应体上限并动态回显 CORS Origin）与 script-response-body（/advertise、
 *   /ad_content、/login 解密改写重加密）。
 * - 路由精确处理：
 *   1. /ad_content_all  : 直出固定密钥预加密密文（对应明文 {}），零加解密开销。
 *   2. /advertise_all   : 直出完整防御版预加密密文（保留 stype/link/img 空结构，
 *                         防止 ThreeCover 因收到 {} 永久卡在 loading）。
 *   3. /advertise & /ad_content : 大小写无关读取 Tokenparam 提取时间戳 ts，自动
 *                         探测候选种子并动态加密 {"adv":[]}；缺失 Tokenparam 时
 *                         降级置空 obj.data = ""。
 *   4. /login (可选)    : 解密成功且存在 ad_free / memberInfo.ad_free / uid 时
 *                         覆写 ad_free = true 并按原检测种子重加密回写。
 *   5. /setting         : 不修改（保留官方 img_host、app_shunts 与纯数字字符串
 *                         ad_cache_version，避免影响图床加载或缓存版本校验）。
 * - 严格入口守卫与异常兜底：非 200、空体、超过 256KB、非 JSON 或任何异常均原样
 *   返回 $done({})，每条执行路径严格调用且仅调用一次 $done()。
 */

(function () {
  "use strict";

  // ===================== 可配置开关 =====================
  var ENABLE_AD_FREE_PATCH = true; // /login 响应覆写 ad_free = true

  // ===================== 常量定义 =====================
  var MAX_BODY_SIZE = 256 * 1024; // QX script-response-body 安全上限 (256 KB)
  var PRIMARY_SEED = "185Hcomic3PAPP7R";
  var CANDIDATE_SEEDS = ["185Hcomic3PAPP7R", "18comicAPPContent"];

  // 固定密钥 UTF8(md5("185Hcomic3PAPP7R")) 预加密静态密文（零算力开销）
  // 对应明文：{}
  var STATIC_AD_CONTENT_ALL_DATA = "dX0+bVp3SRiz9JgJKje5Gw==";

  // 对应明文：{"stype":{"app_detail_between_author_and_related":[]},"link":{"exchange_link":{"show_max":1,"first_links":[],"second_links":[]}},"img":{"splash_top":{"advs":[]},"pop1_list":{"advs":[]}}}
  var STATIC_ADVERTISE_ALL_DATA =
    "E85GEiYAWbIxlTaAd9FS/hV1ZIgh3/7CLDz+K7/urrTltQw4CU16UCPM3pumB2vm" +
    "CsnyuBk2q9yX3/NDU9zLkYkEt3DJ7fvNNJM221fpSn8MJCOZcFlQkRmMCQ1Vhvbz" +
    "sHZJyG+9xKHEpbEXq4xXX3nfoRrHluFEQ4uUo62rY0bV8D1qUhReMG5bgVFbn4g5" +
    "vS8ogxLJ2F0+XyvNbny9tf0y9BvXPLVqL99+fMSs5gxs/p+PQ32MwiXpoSJkq+Jg";

  // ===================== 基础工具函数 =====================
  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isPlainObject(val) {
    return val !== null && typeof val === "object" && !Array.isArray(val);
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

  function extractPathname(url) {
    if (typeof url !== "string" || url.length === 0) return "";
    var m = url.match(/^https?:\/\/[^/?#]+(\/[^?#]*)?/i);
    if (m) {
      return m[1] || "/";
    }
    var end = url.length;
    var q = url.indexOf("?");
    var h = url.indexOf("#");
    if (q !== -1 && q < end) end = q;
    if (h !== -1 && h < end) end = h;
    return url.slice(0, end);
  }

  function extractTimestamp(headers) {
    var tp = getHeader(headers, "Tokenparam");
    if (!tp) return "";
    var commaIdx = tp.indexOf(",");
    var ts = (commaIdx === -1 ? tp : tp.slice(0, commaIdx)).trim();
    return ts;
  }

  function buildCorsHeaders(reqHeaders, isPreflight) {
    var origin = getHeader(reqHeaders, "Origin");
    var out = {
      "Cache-Control": "no-store"
    };
    if (!isPreflight) {
      out["Content-Type"] = "application/json; charset=utf-8";
    }
    if (origin) {
      out["Access-Control-Allow-Origin"] = origin;
      out["Access-Control-Allow-Credentials"] = "true";
      out["Vary"] = "Origin";
    } else {
      out["Access-Control-Allow-Origin"] = "*";
    }
    if (isPreflight) {
      var reqAllowHeaders = getHeader(reqHeaders, "Access-Control-Request-Headers");
      out["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
      out["Access-Control-Allow-Headers"] =
        reqAllowHeaders || "Token, Tokenparam, Authorization, Content-Type, Cookie";
      out["Access-Control-Max-Age"] = "86400";
    }
    return out;
  }

  // ===================== script-echo-response 快速通道 =====================
  // 当以 script-echo-response 触发时，不存在 $response；直接构造带 CORS 头的安全空载荷，
  // 避免下载 165KB+ 广告包并彻底绕开 QX script-response-body 的 256KB 解压上限。
  if (typeof $response === "undefined" || !$response) {
    try {
      var echoUrl =
        typeof $request !== "undefined" && $request && $request.url ? $request.url : "";
      var echoPath = extractPathname(echoUrl);
      var echoHeaders =
        typeof $request !== "undefined" && $request ? $request.headers : null;
      var echoMethod =
        typeof $request !== "undefined" && $request && $request.method
          ? String($request.method).toUpperCase()
          : "GET";

      if (echoMethod === "OPTIONS") {
        return $done({
          status: "HTTP/1.1 204 No Content",
          headers: buildCorsHeaders(echoHeaders, true),
          body: ""
        });
      }
      if (/\/ad_content_all\/?$/i.test(echoPath)) {
        return $done({
          status: "HTTP/1.1 200 OK",
          headers: buildCorsHeaders(echoHeaders, false),
          body: JSON.stringify({ code: 200, data: STATIC_AD_CONTENT_ALL_DATA })
        });
      }
      if (/\/advertise_all\/?$/i.test(echoPath)) {
        return $done({
          status: "HTTP/1.1 200 OK",
          headers: buildCorsHeaders(echoHeaders, false),
          body: JSON.stringify({ code: 200, data: STATIC_ADVERTISE_ALL_DATA })
        });
      }
      return $done({});
    } catch (echoErr) {
      console.log(
        "[JMComic3-AdBlock] echo skip on error: " +
          (echoErr && echoErr.message ? echoErr.message : String(echoErr))
      );
      return $done({});
    }
  }

  // ===================== script-response-body 入口守卫 =====================
  if (
    typeof $response.statusCode !== "undefined" &&
    $response.statusCode !== null &&
    Number($response.statusCode) !== 200
  ) {
    return $done({});
  }
  var rawBody = $response.body;
  if (
    typeof rawBody !== "string" ||
    rawBody.length === 0 ||
    rawBody.length > MAX_BODY_SIZE
  ) {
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

  // ===================== 纯 JS Base64 编解码 =====================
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

  function base64Encode(bytes) {
    var out = [];
    var len = bytes.length;
    for (var i = 0; i < len; i += 3) {
      var b0 = bytes[i];
      var hasB1 = i + 1 < len;
      var hasB2 = i + 2 < len;
      var b1 = hasB1 ? bytes[i + 1] : 0;
      var b2 = hasB2 ? bytes[i + 2] : 0;
      var triplet = (b0 << 16) | (b1 << 8) | b2;
      out.push(
        B64_CHARS[(triplet >> 18) & 0x3f],
        B64_CHARS[(triplet >> 12) & 0x3f],
        hasB1 ? B64_CHARS[(triplet >> 6) & 0x3f] : "=",
        hasB2 ? B64_CHARS[triplet & 0x3f] : "="
      );
    }
    return out.join("");
  }

  function base64Decode(str) {
    if (typeof str !== "string") return null;
    var clean = str.replace(/[\r\n\t ]+/g, "");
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

  // ===================== 纯 JS AES-128/192/256 ECB + PKCS7 =====================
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
    var nk = keyBytes.length >>> 2; // 4 (128), 6 (192), 8 (256)
    var nr = nk + 6;                // 10, 12, 14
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

  function aesEncryptBlock(block, offset, rk, nr, out, outOffset) {
    var s = new Uint8Array(16);
    var i;
    for (i = 0; i < 16; i++) s[i] = block[offset + i];

    addRoundKey(s, rk, 0);

    for (var r = 1; r <= nr; r++) {
      // SubBytes
      for (i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]];

      // ShiftRows (column-major: index = col*4 + row)
      var t = s[1];
      s[1] = s[5];
      s[5] = s[9];
      s[9] = s[13];
      s[13] = t;

      t = s[2];
      s[2] = s[10];
      s[10] = t;
      t = s[6];
      s[6] = s[14];
      s[14] = t;

      t = s[15];
      s[15] = s[11];
      s[11] = s[7];
      s[7] = s[3];
      s[3] = t;

      // MixColumns (skip on final round)
      if (r < nr) {
        for (var c = 0; c < 4; c++) {
          var idx = c * 4;
          var a0 = s[idx];
          var a1 = s[idx + 1];
          var a2 = s[idx + 2];
          var a3 = s[idx + 3];
          var xorAll = a0 ^ a1 ^ a2 ^ a3;
          s[idx] = a0 ^ xorAll ^ xtime(a0 ^ a1);
          s[idx + 1] = a1 ^ xorAll ^ xtime(a1 ^ a2);
          s[idx + 2] = a2 ^ xorAll ^ xtime(a2 ^ a3);
          s[idx + 3] = a3 ^ xorAll ^ xtime(a3 ^ a0);
        }
      }

      addRoundKey(s, rk, r);
    }

    for (i = 0; i < 16; i++) out[outOffset + i] = s[i];
  }

  function aesDecryptBlock(block, offset, rk, nr, out, outOffset) {
    var s = new Uint8Array(16);
    var i;
    for (i = 0; i < 16; i++) s[i] = block[offset + i];

    addRoundKey(s, rk, nr);

    for (var r = nr - 1; r >= 0; r--) {
      // InvShiftRows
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

      // InvSubBytes
      for (i = 0; i < 16; i++) s[i] = AES_INV_SBOX[s[i]];

      addRoundKey(s, rk, r);

      // InvMixColumns (skip on round 0)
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

  function aesEcbEncryptToBase64(plainText, keyStr) {
    var keyBytes = utf8ToBytes(keyStr);
    if (keyBytes.length !== 16 && keyBytes.length !== 24 && keyBytes.length !== 32) {
      throw new Error("Invalid AES key length: " + keyBytes.length);
    }
    var expanded = aesExpandKey(keyBytes);
    var plainBytes = utf8ToBytes(plainText);
    var padLen = 16 - (plainBytes.length % 16);
    var paddedLen = plainBytes.length + padLen;
    var padded = new Uint8Array(paddedLen);
    var i;
    for (i = 0; i < plainBytes.length; i++) padded[i] = plainBytes[i];
    for (i = plainBytes.length; i < paddedLen; i++) padded[i] = padLen;

    var cipher = new Uint8Array(paddedLen);
    for (i = 0; i < paddedLen; i += 16) {
      aesEncryptBlock(padded, i, expanded.rk, expanded.nr, cipher, i);
    }
    return base64Encode(cipher);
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

    // Strict PKCS7 unpad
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

  // ===================== JMComic3 种子探测与加解密封装 =====================
  function tryDecryptJsonWithSeeds(cipherB64, ts) {
    if (typeof cipherB64 !== "string" || cipherB64.length === 0) {
      return null;
    }
    for (var i = 0; i < CANDIDATE_SEEDS.length; i++) {
      var seed = CANDIDATE_SEEDS[i];
      var keyHex = md5Hex(ts + seed);
      var plain = aesEcbDecryptFromBase64(cipherB64, keyHex);
      if (plain === null || plain.length === 0) continue;
      try {
        var parsed = JSON.parse(plain);
        return { seed: seed, keyHex: keyHex, parsed: parsed };
      } catch (_e) {
        // 密钥不匹配时尝试下一个候选种子
      }
    }
    return null;
  }

  function encryptWithSeed(jsonObj, ts, seed) {
    var keyHex = md5Hex(ts + seed);
    return aesEcbEncryptToBase64(JSON.stringify(jsonObj), keyHex);
  }

  // ===================== 主路由处理 =====================
  try {
    var url = typeof $request !== "undefined" && $request && $request.url ? $request.url : "";
    var pathname = extractPathname(url);
    if (!pathname) {
      return $done({});
    }

    var obj = JSON.parse(rawBody);
    if (!isPlainObject(obj)) {
      return $done({});
    }
    if (typeof obj.code !== "undefined" && Number(obj.code) !== 200) {
      return $done({});
    }

    // 1. /ad_content_all : 固定密钥预加密静态密文 ({})
    if (/\/ad_content_all\/?$/i.test(pathname)) {
      obj.data = STATIC_AD_CONTENT_ALL_DATA;
      return $done({ body: JSON.stringify(obj) });
    }

    // 2. /advertise_all : 固定密钥完整防御版静态密文（防止 ThreeCover 卡 loading）
    if (/\/advertise_all\/?$/i.test(pathname)) {
      obj.data = STATIC_ADVERTISE_ALL_DATA;
      return $done({ body: JSON.stringify(obj) });
    }

    // 3. /advertise 与 /ad_content : 动态密钥（精确匹配路径末尾，不误伤 _all）
    if (/\/(advertise|ad_content)\/?$/i.test(pathname)) {
      var headers = typeof $request !== "undefined" && $request ? $request.headers : null;
      var ts = extractTimestamp(headers);
      if (!ts) {
        obj.data = "";
        return $done({ body: JSON.stringify(obj) });
      }
      var detected = tryDecryptJsonWithSeeds(obj.data, ts);
      var activeSeed = detected ? detected.seed : PRIMARY_SEED;
      obj.data = encryptWithSeed({ adv: [] }, ts, activeSeed);
      return $done({ body: JSON.stringify(obj) });
    }

    // 4. /login : 可选覆写 ad_free = true
    if (/\/login\/?$/i.test(pathname)) {
      if (!ENABLE_AD_FREE_PATCH) {
        return $done({});
      }
      var loginHeaders = typeof $request !== "undefined" && $request ? $request.headers : null;
      var loginTs = extractTimestamp(loginHeaders);
      if (!loginTs || typeof obj.data !== "string" || obj.data.length === 0) {
        return $done({});
      }
      var loginDec = tryDecryptJsonWithSeeds(obj.data, loginTs);
      if (!loginDec || !isPlainObject(loginDec.parsed)) {
        return $done({});
      }
      var userObj = loginDec.parsed;

      // 被动同步登录凭证到本机 $prefs（供 jmcomic3_checkin.js 自动签到/补签复用）
      try {
        if (typeof $prefs !== "undefined" && $prefs && typeof $prefs.setValueForKey === "function") {
          var syncUid =
            hasOwn(userObj, "uid") && userObj.uid !== undefined && userObj.uid !== null
              ? String(userObj.uid).trim()
              : isPlainObject(userObj.memberInfo) && userObj.memberInfo.uid
              ? String(userObj.memberInfo.uid).trim()
              : "";
          var syncJwt =
            hasOwn(userObj, "jwttoken") && typeof userObj.jwttoken === "string"
              ? userObj.jwttoken.trim()
              : isPlainObject(userObj.memberInfo) && typeof userObj.memberInfo.jwttoken === "string"
              ? userObj.memberInfo.jwttoken.trim()
              : "";
          if (syncUid && syncJwt) {
            var syncSession =
              hasOwn(userObj, "s") && typeof userObj.s === "string"
                ? userObj.s.trim()
                : isPlainObject(userObj.memberInfo) && typeof userObj.memberInfo.s === "string"
                ? userObj.memberInfo.s.trim()
                : "";
            var hostMatch = url.match(/^(https?:\/\/[^/?#]+)/i);
            var tpHeader = getHeader(loginHeaders, "Tokenparam");
            var appVer =
              tpHeader && tpHeader.indexOf(",") !== -1
                ? tpHeader.slice(tpHeader.indexOf(",") + 1).trim() || "2.1.15"
                : "2.1.15";
            var prevCredsRaw =
              typeof $prefs.valueForKey === "function"
                ? $prefs.valueForKey("jmcomic3_checkin_creds")
                : null;
            var prevCreds = null;
            if (prevCredsRaw) {
              try {
                prevCreds = JSON.parse(prevCredsRaw);
              } catch (_pe) {}
            }
            var syncedCreds = {
              uid: syncUid,
              jwt: syncJwt,
              cookie: syncSession
                ? "AVS=" + syncSession
                : prevCreds && prevCreds.cookie
                ? prevCreds.cookie
                : "",
              apiHost: hostMatch
                ? hostMatch[1]
                : prevCreds && prevCreds.apiHost
                ? prevCreds.apiHost
                : "",
              appVersion: appVer,
              updatedAt: Date.now()
            };
            $prefs.setValueForKey(JSON.stringify(syncedCreds), "jmcomic3_checkin_creds");
          }
        }
      } catch (_syncErr) {}

      var patchedLogin = false;
      if (hasOwn(userObj, "ad_free") || hasOwn(userObj, "uid")) {
        userObj.ad_free = true;
        patchedLogin = true;
      }
      if (isPlainObject(userObj.memberInfo) && hasOwn(userObj.memberInfo, "ad_free")) {
        userObj.memberInfo.ad_free = true;
        patchedLogin = true;
      }
      if (!patchedLogin) {
        return $done({});
      }
      obj.data = encryptWithSeed(userObj, loginTs, loginDec.seed);
      return $done({ body: JSON.stringify(obj) });
    }

    return $done({});
  } catch (err) {
    console.log(
      "[JMComic3-AdBlock] skip on error: " +
        (err && err.message ? err.message : String(err))
    );
    return $done({});
  }
})();
