/*
 * 禁漫天堂 (18comic 网页版 / iOS WebClip / JM3 SPA) Quantumult X HTML 净化脚本
 * -----------------------------------------------------------------------------
 * 功能：
 * - 仅处理 200 OK 且体积 <= 256KB 的 HTML 响应（检查 Content-Type 含 text/html，
 *   或在未返回 Content-Type 时检查响应体含 </head>）。
 * - 向 </head> 前注入内联 <style id="jm-qx-adblock-style">，隐藏：
 *   1. 18comic 网页版弹窗、公告遮罩、悬浮与横幅广告容器；
 *   2. JMComic3 SPA 首页固定 250px 高度的广告 Swiper 留白容器。
 * - 防重复注入、零外部依赖、严格异常容错（每条路径严格调用且仅调用一次 $done）。
 */

(function () {
  "use strict";

  var MAX_BODY_SIZE = 256 * 1024;
  var STYLE_ID = "jm-qx-adblock-style";

  var AD_CSS =
    "#guide-modal," +
    "#billboard-modal," +
    ".modal-backdrop," +
    ".modal-body > ul.pop-list," +
    ".top-a2db," +
    ".bot-per," +
    ".float-right-daily," +
    ".float-right-image," +
    ".web-right-float-button," +
    ".div-bf-pv," +
    'div[data-group^="skyscraper_"],' +
    'div[data-group^="photo_center_games_"],' +
    "div[data-exo]{display:none!important}" +
    '[class~="mySwiper"][class~="h-[250px]"]{display:none!important}';

  var INJECT_STYLE = '<style id="' + STYLE_ID + '">' + AD_CSS + "</style>";

  // ===================== 入口守卫 =====================
  if (typeof $response === "undefined" || !$response) {
    return $done({});
  }
  if (
    typeof $response.statusCode !== "undefined" &&
    $response.statusCode !== null &&
    Number($response.statusCode) !== 200
  ) {
    return $done({});
  }
  var body = $response.body;
  if (typeof body !== "string" || body.length === 0 || body.length > MAX_BODY_SIZE) {
    return $done({});
  }

  function getHeader(headers, name) {
    if (!headers || typeof headers !== "object") return "";
    var target = name.toLowerCase();
    for (var k in headers) {
      if (
        Object.prototype.hasOwnProperty.call(headers, k) &&
        k.toLowerCase() === target
      ) {
        var v = headers[k];
        return v === undefined || v === null ? "" : String(v);
      }
    }
    return "";
  }

  try {
    var contentType = getHeader($response.headers, "content-type").toLowerCase();
    var hasHeadClose = /<\/head>/i.test(body);
    var isHtml = contentType ? contentType.indexOf("text/html") !== -1 : hasHeadClose;

    if (!isHtml || !hasHeadClose) {
      return $done({});
    }

    // 防重复注入
    if (body.indexOf('id="' + STYLE_ID + '"') !== -1) {
      return $done({});
    }

    var modified = body.replace(/<\/head>/i, function (match) {
      return INJECT_STYLE + match;
    });

    if (modified === body) {
      return $done({});
    }

    return $done({ body: modified });
  } catch (err) {
    console.log(
      "[JMComic-Web-AdBlock] skip on error: " +
        (err && err.message ? err.message : String(err))
    );
    return $done({});
  }
})();
