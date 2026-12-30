# Inkwell 客户端 CLI

在 Node.js 22 或更高版本下，从插件根目录执行 `npm ci` 和 `npm run build:cli`。生成的 `dist/inkwell.mjs` 可独立运行，直接访问同版本的自托管服务器。无需启动 Obsidian。

将 `INKWELL_URL` 设为 HTTPS 站点源，本机调试支持 HTTP 回环地址。可通过本地环境提供 `INKWELL_TOKEN`，或用配对码 `INKWELL_CODE` 与配对密钥 `INKWELL_LOGIN_KEY` 执行 `login`。单用户模式按服务端配置提供 `INKWELL_ACCESS_TOKEN`。已登录会话仅用于同一站点，保存在 `~/.inkwell/session.json`，可用 `logout` 注销。加密仓库还需要 `INKWELL_SECRET`。

```sh
node dist/inkwell.mjs vaults
export INKWELL_VAULT='示例仓库'
node dist/inkwell.mjs list '周记'
node dist/inkwell.mjs get '周记/本周.md'
node dist/inkwell.mjs history '周记/本周.md'
printf '# 周记\n' | node dist/inkwell.mjs create '周记/草稿.md' -
printf '整理附件\n' | node dist/inkwell.mjs append '周记/草稿.md' - 1
node dist/inkwell.mjs update '周记/草稿.md' ./draft.md 2
node dist/inkwell.mjs delete '周记/草稿.md' 3 --confirm
```

示例的 1、2、3 表示每一步读取到的当前版本号。先读取，若版本冲突则重新读取并核对差异。不要自动用最新版本号重试覆盖。路径为库内相对路径，隐藏目录和隐藏文件不可操作。使用 `-` 从标准输入读取数据。`get` 把原始内容写到标准输出，版本等信息写到标准错误，可在路径后指定一个尚不存在的本地文件。其余命令输出 JSON。

授权给 Agent 的会话具有对应账号的权限。`INKWELL_VAULT` 只选择操作的仓库，不限制账号权限。凭据应由本地环境注入，不写入提示词。可给 Agent 以下指令。

> 用 node dist/inkwell.mjs 在已配置的 Inkwell 仓库查找本周周记，读取后在末尾追加今天的总结。保留原文，版本冲突就停下，未经我明确授权不要删除文件。
