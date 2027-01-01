# Xyt Space v3 · 个人主页 + 真网盘（Netlify Functions + Blobs）

## 这个版本改了什么

- 页面本身还是单文件 `index.html`（内容写死、不写 localStorage）。
- 私密区「文件柜」从「刷新即消失的临时中转」升级为**真正持久保存的网盘**：
  文件上传到 Netlify Blobs，刷新、关浏览器、换设备重新登录都还在。
- 后端只有一个函数 `netlify/functions/vault.mjs`，提供 list / upload / download / delete 四个动作。
- 如果页面没检测到 `/api/vault`（比如本地双击打开、或者静态预览环境），会自动显示「离线预览」黄条，
  退回只读示例 + 临时列表，页面不会报错崩掉。

## 目录结构

```
index.html                     # 整站（页面 + 样式 + 脚本，全部内联）
netlify.toml                   # 发布目录、函数目录、/api/* 转发、安全头
package.json                   # 唯一依赖 @netlify/blobs
netlify/functions/vault.mjs    # 网盘接口
README.md
```

## 接口约定

| 动作 | 请求 | 说明 |
| --- | --- | --- |
| `GET /api/vault?action=list` | 头 `x-vault-key` | 返回 `{files:[{id,name,path,size,type,ts,parts}]}` |
| `POST /api/vault?action=upload&path=xxx` | 头 `x-vault-key`，body 为文件原始字节 | 小文件（≤ 4 MB）一次传完 |
| `POST /api/vault?action=init&size&parts&path&name&type` | 头 `x-vault-key` | 开分片会话，返回 `{id,parts}` |
| `POST /api/vault?action=part&id=xxx&i=n` | body 为第 n 片原始字节（≤ 4.5 MB） | 逐片写入 |
| `POST /api/vault?action=finish&id=xxx` | 头 `x-vault-key` | 校验片数与总字节，标记可用 |
| `GET /api/vault?action=download&id=xxx` | 头 `x-vault-key` | 按片顺序流式返回，`x-file-name` 为 URL 编码文件名 |
| `POST /api/vault?action=delete&id=xxx` | 头 `x-vault-key` | 删除分片、文件与元数据 |

| `POST /api/vault?action=mkdir&path=课程/爬虫` | 头 `x-vault-key` | 新建文件夹（空目录也能存在） |
| `POST /api/vault?action=rmdir&id=xxx` | 头 `x-vault-key` | 删空文件夹；里面有文件时返回 409 |
| `GET /api/vault?action=msg_list` | 无 | 公开读取留言 `{messages,owner,count}` |
| `POST /api/vault?action=msg_add` | JSON `{name,text,hp}`，可带口令 | 发留言；站长带口令则署名「徐远韬」 |
| `POST /api/vault?action=msg_reply` | JSON `{pid,name,text,hp}`，可带口令 | 回复某条留言；站长带口令则署名 |
| `POST /api/vault?action=msg_del` | JSON `{id}` 或 `{id,rid}`，需口令 | 站长删整条留言 / 单条回复 |

上传策略：单文件 **≤ 200 MB**；≤ 4 MB 直接传，> 4 MB 自动按 4 MB 切片（服务端单片上限 4.5 MB，卡在 Netlify 同步函数约 6 MB 的请求体限制内）。前端**4 路并发**，多个文件的切片一起排队，不会一个一个等。

文件柜用**相对路径当目录树**：`path` 存成 `课程/爬虫/第一节.txt`，前端按 `/` 拆出文件夹层级，支持面包屑跳转、新建文件夹、上传到当前所在目录。空文件夹单独存成 `d/<id>` 记录，所以建了空目录也不会消失。

留言板规则：昵称必填（≤20 字）、内容 ≤500 字、单条留言最多 30 条回复、总量上限 500 条、同一 IP 12 秒冷却、隐藏蜜罐字段挡机器人；留言公开可读，站长用口令调接口时自动署名「徐远韬」并可删除任何留言/回复。

鉴权：`x-vault-key` 必须等于环境变量 `VAULT_KEY`（没配置时回落到默认密码 `242520@Xyt`，**强烈建议改成你自己的强密码**）。

## 部署方式一：GitHub + Netlify（最稳，推荐）

1. 在 GitHub 新建仓库，把本文件夹所有文件推上去（注意 `netlify/functions/` 要一起提交）。
2. Netlify → **Add new site → Import an existing project** → 选这个仓库。
3. 构建设置：Build command **留空**，Publish directory 填 `.`，Functions directory 填 `netlify/functions`
   （`netlify.toml` 里已经写好，通常会自动识别）。
4. 部署前先加环境变量：**Site configuration → Environment variables → Add a variable**
   `VAULT_KEY` = 你想要的密码。
5. Deploy site。之后每次 push 自动重新部署。

## 部署方式二：Netlify CLI（本地命令行，能立刻上传）

```bash
npm i -g netlify-cli
cd netlify-vault
netlify login                 # 浏览器授权
netlify init                  # 新建站点并关联，或 netlify link 关联已有站点
netlify env:set VAULT_KEY '你的密码'
netlify deploy --prod         # 会安装依赖并打包函数
```

本地联调（会真的跑函数，需要先 `npm install`）：

```bash
npm install
netlify dev                   # 打开 http://localhost:8888
```

## 部署方式三：拖拽文件夹

把**整个文件夹**（不是 zip）拖到 Netlify 的 Deploy 区，函数目录会一起发布。
但拖拽没有 `npm install` 步骤，`@netlify/blobs` 可能没被装上，函数会报 `Cannot find module '@netlify/blobs'`。
所以拖拽只适合先看页面；要网盘能用，请走 GitHub 或 CLI。

## 免费额度与限制（以 Netlify 官网当期为准）

- Functions：免费版每月 125k 次调用、单次 10 秒。
- Blobs：免费版约 1 GB 存储 + 每月 1 GB 流量。
- 单文件 ≤ 200 MB（已用分片实现）；单片 ≤ 4.5 MB，因为同步函数请求体上限约 6 MB。
- 并发上传是 4 路请求同时跑；Netlify 免费版函数并发上限足够个人用，但一次拖几百个文件会排队，页面会显示「完成 x/y」。
- 分片文件下载是「按片流式转发」，函数最长执行约 10 秒（Pro 可到 26 秒），约 50–80 MB 以上的文件在免费版可能中途超时；超大文件建议压缩或拆成几个文件。
- 上传 200 MB 需要约 50 个分片请求，免费版每月 12.5 万次调用，正常个人使用足够。

## 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 文件柜顶部出现黄条「离线预览」 | 没检测到 `/api/vault`：本地双击打开，或 Functions 没部署成功。检查 Deploy log 里有没有 `vault` 函数 |
| 提示「服务器认为密码不对」 | 页面密码通过了，但 `VAULT_KEY` 与输入不一致。去 Environment variables 改一致后重新部署 |
| 建文件夹失败 | 名字里有 `/`，或没解锁（接口需要 `x-vault-key`） |
| 上传报 413 `use_chunked` | 走了单请求通道且文件 > 4.5 MB，刷新页面后用新前端（会自动分片） |
| 上传报 413 `too_large` | 单文件超过 200 MB |
| 下载中断 | 文件太大超过函数时长，压缩或拆分后再传 |
| 上传报 401 | `x-vault-key` 没带上或不对，重新锁定再解锁一次 |
| 文件列表是空的但确实传过 | Blobs 面板确认站点/store 名 `vault`；强一致性已开启，正常应立刻出现 |

## 安全提醒

- 密码在前端做 SHA-256 比对，同时以明文放在请求头里发给自己的函数（HTTPS 传输），**不要在公共网络随意解锁**。
- 任何知道密码的人都能上传、下载、删除。建议 `VAULT_KEY` 用长随机串，并定期更换。
- 文件不在公开 CDN 上，必须带 `x-vault-key` 才能通过接口取到。
