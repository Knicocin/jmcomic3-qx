# 禁漫天堂3 (JMComic3) Quantumult X 去广告方案

一套零外部依赖、单文件自包含、兼容 Quantumult X JavaScriptCore 环境的 **JMComic3 API 去广告重写方案**，并附带可选的 **18comic 网页版 / iOS WebClip HTML 净化模块**。

---

## 一、社区现有资源调研结论

在编写本方案前，已对主流代理规则仓库与 JMComic3 逆向/去广告项目完成核查：

- **主流 QX / Surge / Loon 规则仓库**（`RuCu6/QuanX`、`fmz200/wool_scripts`、`chxm1023/Rewrite`、`chxm1023/Advertising`）：均**无** JMComic / 18comic 去广告规则。
- **网页版净化规则**（`ddgksf2013/Scripts`、`luestr/ProxyResource`、`limbopro/Adblock4limbo`、`AdguardTeam/FiltersRegistry`）：均**仅适用于 18comic 网页版**（CSS 隐藏与第三方联盟域名拦截），无法处理 JMComic3 的加密 JSON API。
- **JMComic3 专用去广告项目**（`Tom6814/JMComic3-APK-NO-Ads`、`sunlghr/jmcomic3-adblock`、`xiaopi0329/hook-JMComic3`）：目前全部为 Android 改包或 LSPosed Hook，社区尚无现成的 Quantumult X 原生脚本方案。

本方案结合上述开源逆向成果与实测解密验证，直接以纯 JS 实现 Quantumult X 侧的协议级去广告：

- **无第三方 SDK，广告同域下发**：JMComic3 广告数据全部通过自家 API 域名下发，切勿对 API 域名全局 `reject`；仅需精准改写广告接口响应体并拦截微软 Clarity 追踪脚本（`www.clarity.ms/tag/tqghr4tg54`）。
- **固定密钥预加密直出**：`/ad_content_all` 与 `/advertise_all` 的 AES-256-ECB 密钥恒为 `UTF8(md5("185Hcomic3PAPP7R"))`（不拼时间戳），脚本直出预加密安全密文，零加解密开销；其中 `/advertise_all` 保留 `stype`/`link`/`img` 空结构，严禁返回 `{}`，防止 `ThreeCover` 永久卡在 loading。
- **动态密钥自动探测**：`/advertise`、`/ad_content`、`/login`、`/setting` 使用 `md5(ts + seed)` 作为 32 字节 AES-256-ECB 密钥。脚本内置纯 JS UTF-8 / Base64 / MD5 / AES-ECB（PKCS7），大小写无关读取请求头 `Tokenparam` 提取时间戳 `ts`，并按序探测候选种子 `["185Hcomic3PAPP7R", "18comicAPPContent"]` 自动匹配服务端密钥。
- **保留 CORS 头**：全程使用 `script-response-body` 仅替换 200 响应体，天然保留服务端 `Access-Control-Allow-*` 响应头，避免 Capacitor / PWA 跨源报错。

---

## 二、文件结构

```text
.
├── README.md                              # 使用说明与调研/维护文档
├── rewrite/
│   ├── jmcomic3_adblock.conf              # JMComic3 API 去广告（QX rewrite_remote 远程订阅格式）
│   ├── jmcomic3_adblock.local.conf        # JMComic3 API 去广告（QX 本地粘贴调试格式）
│   └── jmcomic_web_adblock.conf           # 可选独立模块：18comic 网页版 / iOS WebClip 去广告（rewrite_remote）
└── scripts/
    ├── jmcomic3_adblock.js                # 核心 JMComic3 API 去广告脚本（零外部依赖，JSC 兼容）
    └── jmcomic_web_adblock.js             # 配套 HTML 内联 CSS 净化脚本（18comic 网页版 & JM3 首页 250px 留白）
```

> `scripts/jmcomic3_adblock.js` 顶部提供两个可调开关（默认均开启）：
> - `ENABLE_AD_FREE_PATCH = true`：解密 `/login` 响应后覆写 `ad_free` / `memberInfo.ad_free` 为 `true` 并重加密回写。
> - `ENABLE_CACHE_BUST = true`：解密 `/setting` 响应后对 `ad_cache_version` 做幂等微调（字符串追加 `-qx`，数字加固定偏移并防重），辅助触发前端刷新广告缓存。

---

## 三、安装与导入步骤

### 0. 前置要求：开启 MitM 并信任 CA 证书

JMComic3（Android Capacitor 与 iOS Safari WebClip/PWA）均无自定义 SSL Pinning，但所有 API 均走 HTTPS，必须正确配置 Quantumult X 的 MitM 才会生效：

1. 打开 Quantumult X → **设置（右下角风车）** → **MitM** → **生成证书**（若尚未生成）→ **配置证书**，按提示下载描述文件。
2. 前往 iOS **设置** → **已下载描述文件**（或 **通用 → VPN 与设备管理**）安装 Quantumult X CA 证书。
3. 前往 iOS **设置** → **通用** → **关于本机** → **证书信任设置**，开启该 CA 证书的**完全信任**开关。
4. 回到 Quantumult X，确保首页/设置中的 **Rewrite（重写）** 与 **MitM** 总开关均已开启。

---

### 方式一：本地粘贴导入（推荐首次调试使用）

1. 将本仓库的 `scripts/jmcomic3_adblock.js` 复制到 Quantumult X 的本地脚本目录：
   - `iCloud Drive/Quantumult X/Scripts/jmcomic3_adblock.js`（开启 iCloud 同步时）
   - 或 `我的 iPhone/Quantumult X/Scripts/jmcomic3_adblock.js`
2. 打开 `rewrite/jmcomic3_adblock.local.conf`：
   - 将 `[rewrite_local]` 下的规则行复制并追加到你主配置现有的 `[rewrite_local]` 节内；
   - 将 `[mitm]` 下的 `hostname` 列表用英文逗号合并到你主配置现有的 `[mitm]` → `hostname = ...` 行中。
   - **注意**：主配置中切勿重复写多个 `[rewrite_local]` 或 `[mitm]` 节头，也**切勿**使用 Surge 专用的 `%APPEND%` 占位符。
3. 调试阶段可在 QX 设置中将日志级别设为 `debug`，观察脚本执行与命中情况。

---

### 方式二：远程订阅导入（`rewrite_remote`）

在 Quantumult X 主配置的 `[rewrite_remote]` 节中添加以下订阅（或通过 UI「重写 → 引用 → 右上角 +」导入）：

```ini
[rewrite_remote]
https://raw.githubusercontent.com/Knicocin/jmcomic3-qx/main/rewrite/jmcomic3_adblock.conf, tag=JMComic3去广告, update-interval=86400, opt-parser=false, enabled=true
# 可选：若同时使用 Safari 网页版或官方 iOS WebClip 访问 18comic 网页镜像，可再启用下方模块
https://raw.githubusercontent.com/Knicocin/jmcomic3-qx/main/rewrite/jmcomic_web_adblock.conf, tag=18comic网页去广告, update-interval=86400, opt-parser=false, enabled=true
```

> 远程重写文件已原生携带顶层 `hostname = ...`，保持 `opt-parser=false` 即可由 QX 直接解析合并，无需额外资源解析器。

---

### 重要提醒：首次启用必须清缓存

JMComic3 前端会将拉取过的 `adsList` 和 `adsContent` 持久化缓存在 **`localStorage`** 中，通常仅在 `/setting` 返回的 `ad_cache_version` 或 `ipcountry` 发生变化时才会重新拉取广告接口。

即使脚本默认开启了 `ENABLE_CACHE_BUST`，**首次启用本规则后仍请务必执行以下操作之一**，否则历史缓存广告可能继续显示：

- **iOS WebClip / Safari**：在 iOS **设置 → Safari 浏览器 → 清除历史记录与网站数据**（或在「高级 → 网站数据」中定向删除对应站点数据），必要时删除桌面 WebClip 后重新安装。
- **Android 混合 App**：在系统应用信息中清除应用缓存/数据后重新打开。

---

## 四、动态域名轮换自助更新方法

JMComic3 会不定期通过字节云 TOS 加密清单轮换 API 域名（目前已从早期的 `cdnaspa` / `cdnplaystation6` 轮换至 `cdnutc` / `cdngwc`）：

- **当前规则已覆盖的 9 个 API 域名**（2026-12-11 实时解密核实）：
  - 实时线路（`jm3_Server`）：`www.cdnutc.club`、`www.cdnutc.cc`、`www.cdnutc.me`、`www.cdngwc.net`、`www.cdngwc.club`
  - 离线内置兜底（`hostCode`）：`www.cdnaspa.vip`、`www.cdnaspa.club`、`www.cdnplaystation6.vip`、`www.cdnplaystation6.cc`
- **动态域名下发源**：
  - 首选：`https://rup4a04-c02.tos-cn-hongkong.bytepluses.com/newsvr-2025.txt`
  - 备选：`https://rup4a04-c01.tos-ap-southeast-1.bytepluses.com/newsvr-2025.txt`
  - 解密方式：去除 UTF-8 BOM / 非 ASCII 前缀后做 Base64 解码，再以 `AES-256-ECB`（PKCS7）、密钥 `UTF8(md5("diosfjckwpqpdfjkvnqQjsik"))` 解密即可看到最新 `jm3_Server` 域名列表。
- **后续失效时的更新步骤**：
  1. 在 QX「最近请求」日志中查看 JMComic3 实际请求的 `/ad_content_all` 或 `/advertise_all` 对应的新域名（或按上述方式解密 `newsvr-2025.txt`）。
  2. 将新域名同步添加到 `.conf` 的 **URL 正则主机段** 与 **`hostname = ...`** 列表中（切勿在 `hostname` 中填写裸 `*` 全局解密，以免破坏其他使用 SSL Pinning 的应用）。

---

## 五、已知局限与待实机核实项

### 已知局限

1. **动态域名维护成本**：Quantumult X 的 `hostname` 不支持全局通配，官方轮换 `jm3_Server` 域名后需按第四节同步更新配置。
2. **首页顶部 `250px` 占位高度**：JMComic3 首页顶部 `app_home_top` 的 Swiper 容器写死了 `h-[250px]` 高度。若仅清空广告 API 数据而不触发 `ad_free: true` 或向托管页 HTML 注入 CSS（`scripts/jmcomic_web_adblock.js` 已包含 `[class~="mySwiper"][class~="h-[250px]"]{display:none!important}`），首页顶部可能保留空白高度。
3. **前端状态机覆盖层**：冷启动选线弹窗与年龄确认覆盖层由前端本地状态机控制，纯网络层 API 拦截无法自动点击跳过。

### 待实机核实项

1. **官方 iOS WebClip 托管页形态**：官方 iOS 安装页（`https://18comic.vip/ios_app/index.php`、备用 `https://jmcomic1.me/ios_app/index.php`）受 Cloudflare 质询保护，未绕过验证抓取其内部 `.mobileconfig` 内容。官方 WebClip 实际打开的托管页 URL 究竟指向 18comic 网页版镜像域名，还是独立的 JM3 SPA 托管域名，需你在 iOS 端安装后查看描述文件或 QX 请求日志核实，从而决定仅启用 `jmcomic3_adblock.conf` 还是同时启用 `jmcomic_web_adblock.conf`。
2. **`memberInfo.ad_free` 的其他刷新端点**：目前仅源码确认 `/login` 会写入 `memberInfo` 并包含 `ad_free` 字段；是否存在其他用户信息刷新接口（如 `/useredit` 等）会在登录态期间覆写 `memberInfo.ad_free`，建议在实机启用 QX 抓包观察实际命中接口后再按需补充。
