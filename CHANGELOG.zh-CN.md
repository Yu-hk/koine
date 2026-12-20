# 变更日志

这份文件有两类读者：运行插件的人，以及依赖其产物的项目。每条都注明影响面——它决定了项目升级后**是否需要重新生成源码**。

| 标签 | 含义 | 项目该做什么 |
| --- | --- | --- |
| **generated** | 生成的代码会变 | 重新生成并审阅 diff |
| **service** | 内置 Python 服务变了 | 重启服务，检查 `/health` |
| **tool** | 工具行为或参数变了，输出未变 | 通常无需动作（除非脚本调用了它） |
| **docs** | 仅文档 | 无 |

版本纪律：**generated** 或 **service** 的可见变更算 minor 或 major；两者都不变的修复算 patch；IR 变更以及删除工具参数必须 major 并附迁移说明。

## 未发布（Unreleased）

### 生成的代码

- **新增 `go-client` 目标。** 新增 `lib/gen-go.js`，产出纯 Go 1.22+ 标准库零依赖客户端（`go.mod`、`models.go`、`client.go`、`README-BRIDGE.md`），支持可空指针字段、枚举、辨别式联合接口、`multipart/form-data`、SSE `EventStream`、鉴权凭据与泛型 `DecodeError[T]`。
- **新增 `typescript-server` 目标。** 在 `lib/gen-server.js` 中新增 `generateTypeScriptServer`，产出 `models.ts`、`server.ts`（强类型 `<Service>Handlers` 接口、`ROUTES` 路由元数据表与框架无关的 Web Fetch 路由分发器 `create<Service>Router`）及 `README-BRIDGE.md`。

### 工具

- **零依赖 OpenAPI YAML 解析支持。** 新增 `lib/yaml.js`，本地与远程的 `openapi.yaml` / `openapi.yml` / `swagger.yaml` / `swagger.yml` 均直接解析并标记为 `high` 可信，不再报 `unsupported`；同时 `modelsOf` 支持带环检测的多层嵌套 `allOf` 继承展开。
- **独立 `koine` CLI 与声明式同步（`koine.config.json`）。** 新增 `bin/koine.mjs`（`discover` / `extract` / `generate` / `check` / `validate` / `sync`）与 `lib/sync.js`，提供标准 CI 退出码（`0` 通过、`1` 门禁/校验/过期检查失败、`2` 参数或运行异常），并结合 `.bridge-manifest.json` 的契约哈希实现增量跳过与 `--check` 过期检查。
- **修复 OpenAPI 3.1 可空类型数组解析。** `lib/openapi.js` 的 `typeOf` 先解包 `type: ["string", "null"]` 再做标量映射，避免误退化为 `json`。
- **MCP 服务器与插件行为对齐。** `mcp/server.mjs` 的 `bridge_generate` 补齐 `assertWritableTarget` 非空目录保护、`overwrite` 参数、`.bridge-manifest.json` 写入与正确的文件计数；`bridge_extract` 默认将契约写入 `projectDir` 内部；`bridge_check` 补充差异明细并在触发 `failOn` 门禁时返回 MCP `isError: true`。同时修复了 `index.js` 中 `bridge_validate` 传入 URL 时的路径处理。

### 仓库

- **测试分层（内核 vs 运行时）。** `test/smoke.mjs --core` 与 `scripts/verify-all.mjs --core` 可在无内置 Python 运行时与 `vendor/` 的环境中运行完整契约/CLI/MCP/文档校验；新增 `scripts/check-cli.mjs` 并在 `package.json` 中补充 `test` / `verify:core` 等脚本。

## 1.1.0

### 生成的代码

- **分页约定被记录进契约。** 列表端点的查询参数含页码（`page`/`size`）或游标（`cursor`/`limit`），且响应包装里有列表字段时，会得到一个显式的 `pagination` 块。检测是保守的：没有列表字段就不记录。随后 Python 与 TypeScript 客户端会提供迭代方法（`iter_list_orders` / `iterListOrders`），遍历所有页并 yield 条目；Java 客户端不提供，因为它没有可用于 yield 的生成器。
- **新增 `python-client-tests` 目标：反方向的验证。** `python-contract-tests` 检查服务返回什么；这个新目标检查生成的客户端发出去什么。它启动一个记录请求的 stdlib 桩服务，驱动客户端调用，并断言方法、路径、必填查询参数、声明的请求头、内容类型与请求体是否存在。破坏客户端（例如丢掉一个请求头）会让套件失败并指名缺失的头。
- **SSE 事件被解析，而不是原样转交。** 流式端点现在 yield 事件负载而非原始块：收集 `data:` 行，空行结束一个事件，注释与心跳被跳过，多行负载会被拼接。Python（同步与异步）和 TypeScript 都已实现；Java 客户端仍返回原始 `InputStream`，因为 Java 没有可用于 yield 事件的生成器。
- **multipart 上传，端到端打通。** 声明为 `multipart/form-data` 的请求体被建模为一条 record，字段即部件；`format: binary` 的部件映射为 `bytes`。客户端发送真正的 multipart 请求体（Python 自行编码，异步客户端用 httpx 的 `files`/`data`，TypeScript 用 `FormData`，Java 用 `MultiValueMap` 搭配每个文件一个 `ByteArrayResource`），生成的契约测试发送真实文件部件而不再跳过，服务端骨架也接收部件（FastAPI 用 `UploadFile`/`File`/`Form`，Spring 用 `@RequestPart` + `MultipartFile`）。FastAPI 骨架需要 `python-multipart`，生成器会把它作为 note 报告出来。
- **multipart 上传。** 声明为 `multipart/form-data` 的请求体被建模为一条 record，其字段即各部件；`format: binary` 的部件映射为 `bytes`。客户端发送真正的 multipart 请求体：Python 自行编码（`bytes` 部件作为文件发送），异步客户端用 httpx 的 `files`/`data`，TypeScript 用 `FormData`，Java 用 `MultiValueMap` 搭配每个文件一个 `ByteArrayResource`。生成的契约测试对这类路由**显式 skip**，而不是把 JSON 发给 multipart 端点。服务端骨架尚未声明上传部件。
- **二进制与文本响应体。** 声明为 `text/*` 的响应映射为 `string`，其它非 JSON 响应体（`application/octet-stream`、`image/*` 等）映射为 `bytes`。客户端不再尝试对下载内容做 JSON 解码：Python 返回原始 `bytes`、TypeScript 返回 `ArrayBuffer`、Java 返回 `byte[]`。无响应体或 SSE 仍为 `void`，契约测试对二进制响应只断言状态码，不假装能校验字节形状。
- **`nullable` 已建模。** 字段与参数现在可以带 `nullable: true`——来自 OpenAPI 3.0 的 `nullable`，或 3.1 中 `type` 里的 `null`。它与 `required` 是不同的承诺：值本身可以是 `null`，Python 渲染为 `str | None`、TypeScript 为 `string | null`、Java 用装箱类型（`Long` 而非 `long`）。契约测试只在契约允许处接受 `null`，而可空性的任何变化在两个方向上都判为 breaking。
- **header 参数现在会真正发送。** 契约里声明 `in: header` 的参数过去会被记录然后丢掉：没有客户端发送它、没有测试覆盖它、没有骨架接收它。现在五个目标都带上它——客户端设置、契约测试发送必填项、FastAPI 与 Spring 骨架分别用 `Header(..., alias=…)` 与 `@RequestHeader` 声明。
- **basic 凭据只编码一次。** 所有客户端统一接收 `user:password` 并自行编码；此前 TypeScript 与 Java 期望已编码的值，同一凭据在不同语言里会发出不同的头。
- **契约测试按方案读取凭据。** `BRIDGE_API_KEY_<SCHEME>` 与 `BRIDGE_TOKEN_<SCHEME>` 优先于通用变量，因此两个方案可以用两个不同的值验证。
- **鉴权建模。** 契约携带具名方案（`http` bearer/basic、header 或 query 中的 `apiKey`、按 bearer 处理的 `oauth2`）、契约级默认与按路由的覆盖；凭据如何放置由客户端负责，比对把需求的变更判为 breaking。Python 与 TypeScript 客户端每个方案接收一个凭据，缺必需凭据时在发送前报错；生成的契约测试从 `BRIDGE_TOKEN` / `BRIDGE_API_KEY` 读取，缺失时**显式 skip**。
- **`python-async-client` 目标**：面向 await 风格代码库的 `httpx.AsyncClient` 客户端。它复用同步目标产出的模型与错误类型，因此两个客户端不可能对同一类型给出不同定义——只有传输层不同。它需要 httpx，而同步目标不需要。
- **TypeScript 客户端目标**（`typescript-client`）：`fetch` + 接口，枚举变字面量联合，判别式联合变真正的 TypeScript 联合。由 `scripts/check-typescript.mjs` 用 `tsc --noEmit`（strict）验证。
- **流式端点**在三种客户端里都产出真正的消费者：TypeScript 的 `AsyncGenerator`（基于 `ReadableStream`）、Java 的 `InputStream`、Python 的生成器。此前 Java 与 Python 只抛 `UnsupportedOperationException`。
- **枚举类型**：具名枚举变成带显式线值的 `enum`/`Enum`（Java 用 `@JsonValue`），且枚举模型不再需要有字段才会被发射。
- **判别式联合**：具名 `oneOf` + `discriminator` 成为联合模型，发射为 `@JsonTypeInfo` 接口（Java）或联合类型（TypeScript、Python）。
- **错误响应体**：操作在成功响应之外另有 `errors`；客户端暴露 `ErrorBodies.decode`（Java）、`decode_error`（Python）、`decodeError`（TypeScript）。
- **操作 summary** 在存在 Javadoc 时取自它；两份生成的 README 都带 Summary 列的路由表。
- **`.bridge-manifest.json`** 写在生成源码旁边：插件版本、IR 版本、契约哈希、目标、时间戳。

### 内置服务

- SSE 路由声明了 `text/event-stream`，任何 OpenAPI 消费方都能识别它是流式。
- 编排在专用线程池上运行，阻塞的 `graph.invoke` 不再占用事件循环：run 进行期间 `/health` 保持响应。
- 暂停的 run 不再占线程：worker 报告暂停，图停在检查点，恢复后重放节点。
- 检查点持久化到 SQLite，停在人工确认门的 run 在服务重启后仍可恢复。

### 工具

- **`bridge_validate`**（新增）：按契约规则校验，逐条返回带位置的问题，用于手写或模型生成的契约。同一校验也通过 MCP 暴露，并配 `bridge://schema/contract` 说明该写成什么样。
- **`bridge_discover`**（新增）：在项目或运行中的服务上寻找候选文档，按证据排序。机器可读文档为 `high`，Markdown 为 `pointer-only`，YAML 为 `unsupported`。
- **`bridge_extract`**：接受运行中的服务（`url`，可带 `headers`）；优先使用导出的 OpenAPI 文档；读取 Postman 集合（`framework: "postman"`，标记为 `partial`）；识别 SSE 端点；探测六条常见文档路径。
- **`bridge_check`**：任一侧可以是 http(s) URL；`failOn` 把比对变成门禁（A 是基线，B 是候选）。
- **`bridge_service`**：`detached` 让服务脱离编辑器会话存活；`restart` 可从卡死状态恢复。
- 依赖树按内容哈希校验（`scripts/check-vendor.mjs --record`）。

### 仓库

- 内置服务契约冻结在 `service/bridge-contract.json`，由 `scripts/check-service-contract.mjs` 守卫（破坏性漂移即失败）。
- `scripts/parity.mjs` 与 `scripts/verify-orchestration.mjs` 放在项目仓库里。
- 文档：`README.md`、`ROADMAP.md`、`VENDOR.md`、`PLATFORMS.md`、`docs/ADDING-A-LANGUAGE.md`、`docs/INTEGRATING.md`，以及对应的中文版。

## 1.0.0

首个版本：FastAPI / Flask / Spring 的契约提取；Java 与 Python 客户端；Java 与 Python 服务端骨架；带分级的契约比对；自带 CPython 运行时，以及由 `bridge_service` 管理的 LangGraph 服务。
