# FDE Hot 中的 Muse X 读取组件

上游：<https://github.com/nyanshiba/muse-tan>，固定提交
`d933b691d4555c32b594f914236bef70e7cd9c0e`。MIT 许可证及原目录结构保留。
`UPSTREAM.json` 列出逐文件 SHA-256；原文件未修改。

仅引入 `workspace/custom-connectors/custom.x_thread/` 与
`workspace/custom-skills/x_post_fetch/`。这里的 `SKILL.md` 是上游用法参考，
没有安装成 ChatGPT / Codex 全局技能，也不会修改已有技能或个人身份文件。

## 运行入口

FDE Hot 调用 `scripts/x-reader-bridge.py`，需要 Python 3.9 或更新版本，
仅使用标准库，无 pip 依赖。桥接程序只运行固定版本的内容解析和串文组装。
所有请求经 JSON 行协议交给 Node，复用 FDE Hot 的 HTTPS、代理和网络边界。
不调用模型，不读取 X Cookie / 登录信息，不保存账号凭据。

原 `x_thread.py` 可独立运行，但**不是 FDE Hot 的运行入口**。
其中 `directnet.py` / `zone.hosts` 按原组件目录保留；桥接程序不导入、不调用
它们，也没有 `--direct-network` 开关。原始媒体下载与调试文件输出同样不调用。
图片由 Node 按需处理，Python 不写用户数据或访问网络。

## 适配差异

- Node 发出 `{url, mode}`；Python 逐条发出 `{type:"request", id, host, path}`。
- Node 返回对应 `{id,status,contentType,body}` 或 `{id,error:{code,message}}`。
- Python 最后发出 `{type:"result",data}` 或 `{type:"error",code,message,diagnostics?}`。
- GET 只允许固定 `x.com` 状态页和 `cdn.syndication.twimg.com` 的单条帖子接口。
- 同一次读取缓存成功及失败响应；不重复尝试页面、不等待重试。
- 读取限制交给 Node；收到限制或取消错误后保留已有内容并停止请求。
- 单篇模式也尝试补全该篇 Note / Article，不自动展开串文或引文。
- 增加正文不完整、网络失败、媒体未下载、视频/GIF不支持等状态；缺失点赞为 `null`。
- 上游返回 ID 必须与请求 ID 相同；帖子 ID 一直按字符串处理。
- `chain_ok` 只表示已读片段的连接关系；不能据此声称串文完整。
- 文章复杂版式、内嵌图片和多处代码位置仍受上游解析能力限制。

仅适合人工指定链接的低频阅读。没有搜索、作者监控、定时轮询或全量历史抓取。
遇到失败不会改用账号、Cookie、付费 API、浏览器登录或额外网络权限。

## 更新和移除

更新时先核对新上游代码，再更换固定版本、重新计算清单并运行桥接回归。
不要直接替换当前环境的同名全局连接器和技能。该项目在版本控制中保留旧版，
没有向用户工作区之外部署同名配置。

完整移除步骤与现有资料保留办法见 [X 读取说明](../../docs/X_READER.md)；只关闭功能不需要
删除研究库文章，也不需要卸载 Muse 或其他技能。
