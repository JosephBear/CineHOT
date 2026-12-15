# CineHOT 校园镜像

分工：**Oracle 主机是主站**，负责采集、模型处理和全部数据；**校园服务器只做镜像**，不运行程序和数据库，只用 Nginx 把校内访问转发到主站（`https://cinehot.bear.opik.net`）并缓存公开页面。这样校园服务器不需要跟着升级版本，也不会出现两边同时采集。2026-10-24 至 11 月中旬主站在 AWS VPS 上，之后迁到 Oracle。

## 配置

1. 在校园服务器上停掉 CineHOT 的全部容器（不再采集；数据库是否保留按当次升级说明）。
2. 先将现有站点配置备份到 Nginx 配置目录之外。把 [Nginx 镜像模板](../../deploy/campus/nginx.conf.example) 放进 `/etc/nginx/conf.d/`，替换监听端口、访问名单（模板里的 `192.0.2.0/24` 只是文档示例，要换成信息中心确认的校园网段）和主站地址。
3. 模板使用 [Ubuntu 系统证书包](https://manpages.ubuntu.com/manpages/focal/man8/update-ca-certificates.8.html)。先运行 `test -s /etc/ssl/certs/ca-certificates.crt`，其他发行版需按实机填写证书路径。保留[上游证书校验和 SNI](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_ssl_verify)，检查服务器返回的完整证书链。遇到 502 时先查 Nginx 错误日志和系统信任库，禁止关闭证书校验。
4. 执行 `sudo nginx -t && sudo systemctl reload nginx`，从校内连续打开同一公开页面。主站允许缓存且仍在有效期内时，响应头 `X-Mirror-Cache` 应从 `MISS` 变为 `HIT`。

主站换域名时，模板里 `proxy_pass` 和 `Host` 两处一起改。升级镜像规则时保留模板的新缓存键，隔离旧版忽略缓存限制时写入的响应。镜像遵循主站的缓存期限，主站断线时也只提供尚未过期的缓存。`inactive=7d` 用于清理长期无人访问的文件。

## 访问范围与验收

- 管理员通过 SSH 隧道访问主站。校园镜像和主站的公网代理都应对后台、登录、预览和管理接口返回 404。检查 `/admin`、`/admin.data`、`/admin/review`、`/admin/education.data`、`/admin/login`、`/api/admin/overview` 和 `/api/auth/login`，同时核对大小写不同的路径。
- 镜像不向主站传递 Cookie、Authorization 或 CSRF 令牌，也不向读者转发 Set-Cookie。
- `/education`、`/education.data` 和 `/api/site/education` 随[教学资料库](../education.md)开关开放。关闭时应返回 404，开启时只提供公开内容。重复访问均应带有 `no-store`，不得出现缓存命中。原有 `/topics/film-education` 不受开关影响。

## 网络前提

校园服务器访问外网要先通过学校 Dr.COM 网页登录；服务器重启后登录失效，转发会失败（只剩缓存）。重启后先重新登录，再检查首页。

先请信息中心确认服务器的固定 IP、校园域名与证书，以及哪些校园网段能访问它，再定访问名单。

参考：[Nginx 反向代理缓存](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_cache)、[按 IP 和 CIDR 控制访问](https://nginx.org/en/docs/http/ngx_http_access_module.html)。

## 交给负责校园服务器的 Agent（2026-10-27，当时主站在 AWS VPS）

校园服务器在 2026-10-22 到 10-24 曾作为主站运行完整的 CineHOT，现在改为镜像。按顺序处理，每步先确认 VPS 主站正常（`check.sh` 通过）：

1. **停掉程序**：`~/cinemahot` 里的 db、api、web、worker 全部停止（`docker compose stop -t 515`），不要再启动。数据卷先保留一周，项目负责人确认后再删除（10-22 之后在校园采集的数据不迁回 VPS）。
2. **改为镜像**：现有 nginx 入口改成上面的镜像模板（只转发、缓存 VPS），访问名单换成信息中心确认的校园网段；原来指向本机 3000 端口的配置删掉。
3. **重启后的外网登录**：服务器重启后要重新做校园网网页登录，否则转发失败、只剩缓存。登录由项目负责人输入账号密码，Agent 不代填。
4. **同一台机器上的其他加固事项**由项目负责人另行交代，不写进仓库。
