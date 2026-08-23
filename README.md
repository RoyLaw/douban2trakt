# Douban to Trakt（TV Time ZIP）

这是一个用于将豆瓣观影记录迁移至 Trakt 平台的 Tampermonkey 脚本：它按顺序收集豆瓣“已看”的全部分页，补全详情，将电影和电视剧合并生成一个可上传 Trakt TV Time importer 的 ZIP。脚本不调用 Trakt API，也不会自动修改 Trakt 账户。

## 安装与完整步骤

1. 在 Chrome 安装 Tampermonkey，新建脚本，粘贴 `douban2trakt.user.js` 并保存。
2. 登录豆瓣，打开 <https://movie.douban.com/mine?status=collect>，保持页面停留在“已看”列表。
3. 按需要设置分页、详情请求的最短/最长间隔。输入允许 0–600 秒，默认/推荐分别为分页 8–15 秒、详情 4–8 秒；0 秒更容易触发豆瓣异常访问限制。点击“保存设置”。
4. 点击“收集全部”。脚本顺序读取所有分页，页面间随机等待；暂停后再次点击“继续收集”即可恢复。
5. 点击“补全全部”。详情逐条请求并立即保存；暂停、刷新或遇到可恢复网络问题后，可点击“继续补全”。详情页 HTTP 404/410 会标记为已跳过并继续，其他异常访问通常会硬停。
6. 在 TMDB 账户设置中申请并复制 API Read Access Token：<https://www.themoviedb.org/settings/api>。官方认证说明见 <https://developer.themoviedb.org/docs/authentication-application>。将 Token 粘贴到面板；可勾选“记住 Token”并点击“保存设置”。共享电脑不建议保存。
7. 从 IMDb 官方数据集页面下载 `title.episode.tsv.gz`：<https://datasets.imdbws.com/title.episode.tsv.gz>（数据集主页：<https://datasets.imdbws.com/>）。文件是 gzip 压缩的 TSV，每日更新；仅用于个人非商业用途，许可说明见 <https://developer.imdb.com/non-commercial-datasets/>。点击“导出 TV Time ZIP”并选择该文件；若浏览器不支持 gzip 流，请先解压为 TSV。
8. 将下载的 `douban-tvtime-liberator.zip` 上传到 Trakt 设置中的 TV Time importer。另一个 `douban-tvtime-liberator-audit.json` 只用于本地检查，不上传。重复记录可重复导入，Trakt 会忽略已有记录。

## 面板与恢复

面板显示缓存记录、分页进度、待补全数量以及电影/节目数量。分页和详情进度保存在浏览器 IndexedDB；每页和每条成功结果都会立即落库。刷新页面后可继续，暂停按钮只中止当前等待或请求，不清除已完成内容。清空缓存需要二次确认，并会重置收集进度和记录；请求间隔设置不会因清空缓存而丢失。

“保存设置”保存安全间隔；Token 使用独立的 Tampermonkey 脚本存储，不进入 IndexedDB、ZIP、审计文件或状态日志。未勾选“记住 Token”时，Token 只在当前导出流程的内存中使用，导出完成或取消选文件后清空；“删除已保存 Token”会删除存储并清空输入框。

## 自动忽略与安全边界

- 列表页和详情请求始终单并发；分页和详情均允许在 0–600 秒范围内随机等待，默认/推荐为分页 8–15 秒、详情 4–8 秒。0 秒不代表安全，可能更容易触发豆瓣反爬机制。
- 403、429、验证码、登录页、异常请求、列表结构异常和其他非预期响应会硬停，避免继续触发豆瓣反爬机制；普通网络错误只做有限退避重试。
- 详情 HTTP 404/410 是单条永久不可用记录，会写入跳过终态，刷新后不重复请求。
- 缺少 IMDb、季号无法保守确定、TMDB 缺少节目/单集 TVDB ID、季不完整或本地 IMDb episode 数据无法匹配的记录/整季会自动忽略，并在审计中写明原因；脚本不提供人工补齐规则。
- 电影只需要 IMDb；电视剧还需要本地 `title.episode.tsv` 和 TMDB→TVDB 映射。
- TMDB Token 仅用于 TMDB 请求，脚本会显示 TMDB 要求的署名：`This product uses the TMDB API but is not endorsed or certified by TMDB.`

## 输出文件

ZIP 根目录包含：`shows.json`、`movies.json`、`favorites.json`、`favorites.csv`、`lists.json`、`activity_history.csv`。ZIP 和 JSON/CSV 均为本地生成；审计文件记录数量、映射、跳过和未解决原因，便于上传前检查。

## 隐私与许可

豆瓣记录、观看日期、评分和 Token 不会发送到本项目服务器；脚本只按页面流程访问豆瓣，TMDB 请求直接发送到 TMDB。请谨慎保存 Token，并自行阅读 TMDB 和 IMDb 的当前条款。IMDb 数据集仅限个人非商业用途。
