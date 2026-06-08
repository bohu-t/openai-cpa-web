# openai-cpa-email

这是一个openai-cpa-email专属邮箱项目极简 Cloudflare Email Worker。

核心作用：

- 收到 Cloudflare Email Routing 邮件后读取原始邮件内容（`raw_content`）
- 继续转发给本地 `openai-cpa` 项目收件
- 同时提供一个极简 Web 页面查看邮件、验证码、解码正文和 Raw 原文

如果只需要转发到本地项目，仍然只需要原来的 3 个变量。
如果要稳定使用 Web 页面查看验证码，建议额外绑定 Cloudflare KV，绑定变量名为 `EMAIL_STORE`。

---

## 一、需要的文件

你现在只需要这一个文件：

- `worker.js`

---

## 二、怎么部署到 Cloudflare Worker

### 1. 登录 Cloudflare
进入：

- `Cloudflare Dashboard`
- `Workers & Pages`

### 2. 新建 Worker
点击：

- `Create application`
- `Create Worker`

### 3. 粘贴代码
打开 Worker 在线编辑器后：

- 删除默认代码
- 把 `worker.js` 文件内容全部复制进去
- 点击保存 / 部署

### 4. 添加环境变量
进入：

- `Worker`
- `Settings`
- `Variables`

添加下面 3 个基础变量。

如果要使用 Web 页面稳定查看邮件，再额外绑定 KV：

- `Worker`
- `Settings`
- `Bindings`
- `KV Namespace Bindings`
- 变量名填写：`EMAIL_STORE`

### 5. 绑定邮件路由
进入你的域名：

- `Email Routing`
- 配置 `Catch-all` 或某条收信规则
- 目标选择这个 Worker

不做这一步，Worker 收不到邮件。

---

## 三、3 个变量怎么填

### 1）`EMAIL_WEBHOOK_URL`

**推荐填写：**

```text
http://域名:8000 也就是启动openai-cpa项目后的web控制台地址，必须要在公网能访问才行。不要用IP
http://域名A:8000,http://域名A:8001 如果多台机器跑相同域名可以填多个项目地址，用英文逗号分开
```

### 2）`EMAIL_WEBHOOK_SECRET`

**作用：**
鉴权密钥。

请求项目时，会在请求头里带：


openai-cpa里要用同样的值校验。

**示例：**

```text
123456
```

---

### 3）`EMAIL_WEBHOOK_TIMEOUT_MS`

**作用：**
请求时的超时时间，单位是毫秒。

**示例：**

```text
10000
```

表示：

- 最多等待 10 秒
- 10 秒还没响应，就当这次请求失败

一般保持 `10000` 就够用了。

---

## 四、变量示例

你可以在 Cloudflare 里这样填：

```text
EMAIL_WEBHOOK_URL = http://域名:8000   #也就是启动openai-cpa项目后的web控制台地址，必须要在公网能访问才行。不要用IP
EMAIL_WEBHOOK_URL = http://域名A:8000,http://域名A:8001 如果多台机器跑相同域名可以填多个项目地址，用英文逗号分开
EMAIL_WEBHOOK_SECRET = 123456
EMAIL_WEBHOOK_TIMEOUT_MS = 10000
```

---

## 一句话总结

这个 Worker 的工作流程就是：

```text
Cloudflare 收到邮件
-> Worker 读取原始邮件
-> 本地项目收件
```

你只需要配置这 3 个变量：

- `EMAIL_WEBHOOK_URL`
- `EMAIL_WEBHOOK_SECRET`
- `EMAIL_WEBHOOK_TIMEOUT_MS`

然后把 Email Routing 绑定到这个 Worker 就可以用了。

---

## 五、内存池 Web 页面

新版 `worker.js` 同时提供一个极简 Web 页面，用来查看 Worker 收到的原始邮件。

访问地址：

```text
https://你的-worker域名/
```

页面能力：

- 查看邮件列表
- 自动提取 OpenAI / ChatGPT 这类邮件里的验证码
- 解码 quoted-printable / HTML 正文，支持“正文 / Raw”切换
- 搜索 `subject/from/to/raw`
- 复制原始邮件
- 清空当前邮件池
- 兼容旧 KV 记录：读取旧邮件时会自动从 `raw_content` 重新解析正文和验证码

> 注意：如果不绑定 KV，这只是 Worker 单实例内存池。Cloudflare Email 事件和网页请求可能落在不同实例，页面会出现 `total: 0`。想稳定查看验证码，请绑定 KV，变量名用 `EMAIL_STORE`。

### 新增/可选变量

除了原来的 3 个变量，还可以配置：

```text
EMAIL_WEB_PAGE_SECRET = 页面访问密钥；不填时复用 EMAIL_WEBHOOK_SECRET
EMAIL_MEMORY_POOL_SIZE = 内存池最多保留多少封，默认 100，最大 1000
EMAIL_COPY_WEBHOOK_URL = 可选；把邮件额外发送一份给另一个页面/Worker/服务
EMAIL_COPY_WEBHOOK_SECRET = 可选；额外发送时使用的 X-Webhook-Secret
```

如果页面和收邮件跑在同一个 Worker：

- 不需要配置 `EMAIL_COPY_WEBHOOK_URL`
- 强烈建议绑定 KV，绑定变量名必须叫 `EMAIL_STORE`
- Worker 收到邮件后会放入 KV；未绑定 KV 时才退回单实例内存池

如果你把 Web 页面单独部署成另一个 Worker：

```text
EMAIL_COPY_WEBHOOK_URL = https://另一个-worker域名/api/webhook/email
EMAIL_COPY_WEBHOOK_SECRET = 和另一个 Worker 的 EMAIL_WEB_PAGE_SECRET 保持一致
```

### API

```text
GET    /api/health
GET    /api/emails?secret=密钥&limit=100&q=关键词
GET    /api/emails/{id}?secret=密钥
DELETE /api/emails/{id}?secret=密钥
DELETE /api/emails?secret=密钥
POST   /api/webhook/email    # body: { message_id, to_addr, raw_content }
```

鉴权支持：

- `?secret=密钥`
- `Authorization: Bearer 密钥`
- `X-Webhook-Secret: 密钥`



### 为什么页面 `total: 0`？

如果接口返回类似：

```json
{
  "ok": true,
  "total": 0,
  "emails": [],
  "stats": { "received": 0 }
}
```

并且容器已经正常收到验证码，说明原 webhook 转发没问题。页面为空通常是因为没有绑定 KV：Cloudflare 的收邮件事件和网页请求不保证在同一个 Worker 实例，单纯 `globalThis` 内存会读不到。

解决：给 Worker 绑定一个 KV Namespace，绑定变量名必须是：

```text
EMAIL_STORE
```

然后重新部署 Worker，再发一封新测试邮件。


### 页面显示 Raw HTML 怎么办？

如果点开邮件后看到大量类似下面的内容：

```text
<html> <head> <title>Your temporary ChatGPT login code</title> ...
```

通常是旧版本已经写入 KV 的邮件没有 `text_content` 字段。新版 Worker 已经做了兼容：读取旧邮件时会自动从 `raw_content` 重新解析正文、验证码，并回写 KV。

如果页面仍显示旧内容：

- 先确认已经重新部署新版 `worker.js`
- 浏览器强刷页面
- 再点开旧邮件，或重新发送一封测试邮件
