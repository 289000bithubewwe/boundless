//! OpenAPI 3.1 description of boundlss' local loopback API (`/api/openapi.json`).

use crate::json::Json;
use crate::APP_VERSION;

fn json_response(desc: &str) -> Json {
    Json::obj(vec![(
        "200",
        Json::obj(vec![
            ("description", Json::Str(desc.to_string())),
            (
                "content",
                Json::obj(vec![(
                    "application/json",
                    Json::obj(vec![(
                        "schema",
                        Json::obj(vec![("type", Json::Str("object".to_string()))]),
                    )]),
                )]),
            ),
        ]),
    )])
}

fn op(summary: &str, desc: &str, tag: &str, post: bool, local: bool) -> Json {
    let mut items: Vec<(&str, Json)> = vec![
        ("summary", Json::Str(summary.to_string())),
        ("description", Json::Str(desc.to_string())),
        ("tags", Json::Arr(vec![Json::Str(tag.to_string())])),
        ("x-boundlss-local-marker", Json::Bool(local)),
    ];
    if post {
        items.push((
            "requestBody",
            Json::obj(vec![
                ("required", Json::Bool(false)),
                (
                    "content",
                    Json::obj(vec![(
                        "application/json",
                        Json::obj(vec![(
                            "schema",
                            Json::obj(vec![("type", Json::Str("object".to_string()))]),
                        )]),
                    )]),
                ),
            ]),
        ));
        items.push((
            "responses",
            Json::obj(vec![
                (
                    "200",
                    Json::obj(vec![("description", Json::Str("JSON 结果封套".to_string()))]),
                ),
                (
                    "202",
                    Json::obj(vec![("description", Json::Str("等待人工审批".to_string()))]),
                ),
            ]),
        ));
    } else {
        items.push(("responses", json_response("JSON 结果")));
    }
    Json::obj(items)
}

fn path_item(get: Option<Json>, post: Option<Json>) -> Json {
    let mut items: Vec<(&str, Json)> = Vec::new();
    if let Some(g) = get {
        items.push(("get", g));
    }
    if let Some(p) = post {
        items.push(("post", p));
    }
    Json::obj(items)
}

fn post_path(summary: &str, desc: &str, tag: &str) -> Json {
    path_item(None, Some(op(summary, desc, tag, true, true)))
}

fn get_path(summary: &str, desc: &str, tag: &str) -> Json {
    path_item(Some(op(summary, desc, tag, false, true)), None)
}

pub fn document() -> Json {
    let mut paths: Vec<(&str, Json)> = Vec::new();
    paths.push((
        "/api/health",
        get_path("健康检查与能力发现", "返回版本、ToolHost 代次、MCP/检查点/OpenAPI 能力与当前协议版本；无需本机标记。", "system"),
    ));
    paths.push((
        "/api/openapi.json",
        get_path("本 OpenAPI 文档", "返回当前本机 API 的 OpenAPI 3.1 描述。", "system"),
    ));
    paths.push((
        "/api/framework",
        get_path(
            "Rust 核心框架能力",
            "返回编译进 Rust 核心的四项底层能力（browser-operator / computer-operator / coding-diagnose-fix / polyglot-runtime）、对应原生工具、动作列表与内置方法论提示词，以及始终启用的核心服务（plugin-converter 插件转换内核）。",
            "system",
        ),
    ));
    paths.push((
        "/api/framework/convert/analyze",
        post_path(
            "核心转换内核 · 分析",
            "分析源插件文件夹：识别 boundlss 清单 v2 / DSH Cordis ESM / CommonJS / 普通 JS 脚本等来源，返回转换计划与预检预测。",
            "framework",
        ),
    ));
    paths.push((
        "/api/framework/convert/run",
        post_path(
            "核心转换内核 · 转换并植入",
            "调用 Rust 核心转换服务生成兼容插件，复检后写入插件插槽；不修改原插件目录。",
            "framework",
        ),
    ));
    paths.push((
        "/api/tools/catalog",
        path_item(
            Some(op("工具目录", "返回原生工具、插件工具与 MCP 工具描述符、五档权限矩阵与工具来源。", "tools", false, true)),
            Some(op("刷新工具目录", "与 GET 等价，便于只支持 POST 的客户端。", "tools", true, true)),
        ),
    ));
    paths.push((
        "/api/tools/register",
        post_path("注册外部工具", "为插件 / GitHub / 子智能体 / 内置 / MCP 来源注册外部工具描述符。", "tools"),
    ));
    paths.push((
        "/api/tools/execute",
        post_path(
            "统一执行管线",
            "validate → policy → autoReview/approval → execute → envelope → audit。支持全部原生工具和 mcp.* 工具；请求头需 X-Boundlss-Local: 1。",
            "tools",
        ),
    ));
    paths.push((
        "/api/tools/track",
        post_path("外部工具追踪", "phase=begin/finish/review/log/progress/artifact/cancel，用于插件等前端执行工具进入 JobCenter 与审计。", "tools"),
    ));
    paths.push((
        "/api/tools/artifact/open",
        post_path("打开任务产物", "仅在产物属于该任务记录时调用资源管理器定位。", "tools"),
    ));
    paths.push(("/api/jobs/list", get_path("任务列表", "最新优先返回任务摘要、指标与最新事件序号。", "jobs")));
    paths.push(("/api/jobs/get", get_path("任务详情", "查询单个任务（含标准结果封套、日志、产物与检查点信息）。", "jobs")));
    paths.push(("/api/jobs/metrics", get_path("任务指标", "运行中任务数与最近完成任务。", "jobs")));
    paths.push(("/api/jobs/approve", post_path("审批任务", "批准或拒绝等待审批的任务；批准后在后台恢复执行。", "jobs")));
    paths.push(("/api/jobs/cancel", post_path("取消任务", "请求取消运行中的任务，原生执行器会终止进程树。", "jobs")));
    paths.push(("/api/jobs/clear", post_path("清理已结束任务", "移除所有终态任务。", "jobs")));
    paths.push(("/api/audit/tail", get_path("审计尾页", "读取最近 N 条 JSONL 审计记录与文件路径。", "audit")));
    paths.push(("/api/audit/export", get_path("导出审计", "导出完整 JSONL 审计文件（application/x-ndjson 附件）。", "audit")));
    paths.push((
        "/api/checkpoints/list",
        get_path("检查点列表", "列出 fs_write / fs_edit / fs_delete 执行前自动创建的文件检查点。", "checkpoints"),
    ));
    paths.push((
        "/api/checkpoints/restore",
        post_path("回滚检查点", "按 jobId 精确恢复写入/编辑/删除前的文件或目录状态；快照不完整时拒绝回滚。", "checkpoints"),
    ));
    paths.push((
        "/api/mcp/list",
        get_path("MCP 服务与工具", "列出已配置 MCP 服务、连接状态、已发现工具与本地 MCP 端点说明。", "mcp"),
    ));
    paths.push(("/api/mcp/add", post_path("添加或更新 MCP 服务", "保存 stdio MCP 服务配置（command/args/env/cwd/timeoutMs），并立即握手发现工具。", "mcp")));
    paths.push(("/api/mcp/refresh", post_path("刷新 MCP 工具", "重新握手并拉取 tools/list；不带 id 时刷新全部启用服务。", "mcp")));
    paths.push(("/api/mcp/remove", post_path("移除 MCP 服务", "删除配置、断开进程并移除其全部工具。", "mcp")));
    paths.push(("/api/mcp/call", post_path("调用 MCP 工具", "转发到统一 ToolHost 执行管线并返回标准结果封套。", "mcp")));
    paths.push((
        "/api/mcp/rpc",
        post_path(
            "本地 MCP JSON-RPC 2.0 端点",
            "支持 initialize / notifications/initialized / ping / tools/list / tools/call；tools/call 通过 ToolHost 执行，权限档位可由 params._meta.mode 指定（默认 readOnly）。",
            "mcp",
        ),
    ));
    paths.push(("/api/events/poll", get_path("事件轮询", "按 since 序号轮询 EventBus 事件。", "events")));
    paths.push(("/api/events", get_path("SSE 事件流", "text/event-stream，支持 Last-Event-ID 断线续传；20 秒轮换连接。无需本机标记。", "events")));
    paths.push(("/api/doctor", get_path("环境自检", "检查本机运行时、权限、插件与依赖状态。", "system")));
    paths.push(("/api/perf/report", get_path("热核与启动报告", "返回启动阶段时间线、64 字节信箱状态、热核处理器数量与最近一次微基准结果。", "system")));
    paths.push(("/api/perf/bench", post_path("热核微基准", "使用 TSC/QPC 采样热核 opcode 分发与 64B SPSC 信箱往返延迟；可选 body {iterations,warmup}。", "system")));
    paths.push(("/api/proxy", post_path("HTTPS 模型代理", "仅允许转发 https:// 上游；沿用系统代理设置，不改证书校验。", "proxy")));
    paths.push(("/api/fs/{action}", post_path("兼容文件接口", "action=list/read/search/write/edit/delete；内部同样经过 ToolHost 管线与检查点。", "compat")));
    paths.push(("/api/exec", post_path("兼容命令接口", "与 run_command 等价，经过 ToolHost 权限与审计。", "compat")));
    paths.push(("/api/plugins/{action}", post_path("插件平台 API", "插件扫描、预检、植入、启用/停用、升级/回滚、模板、官方示例、DSH 兼容等操作。", "plugins")));

    Json::obj(vec![
        ("openapi", Json::Str("3.1.0".to_string())),
        (
            "info",
            Json::obj(vec![
                ("title", Json::Str("无界 boundlss · 本地 API".to_string())),
                ("version", Json::Str(APP_VERSION.to_string())),
                (
                    "description",
                    Json::Str(
                        "boundlss 本地桌面智能工作台的回环 HTTP API。默认监听 127.0.0.1:47913（占用时依次回退到 47920）。除健康检查、OpenAPI 文档与 SSE 事件流外，/api/* 需要请求头 X-Boundlss-Local: 1，写请求同时校验同源 Origin。"
                            .to_string(),
                    ),
                ),
                ("license", Json::obj(vec![("name", Json::Str("MIT".to_string()))])),
            ]),
        ),
        (
            "servers",
            Json::Arr(vec![Json::obj(vec![
                ("url", Json::Str("http://127.0.0.1:47913".to_string())),
                ("description", Json::Str("默认本机地址（端口可能自动回退）".to_string())),
            ])]),
        ),
        (
            "components",
            Json::obj(vec![(
                "securitySchemes",
                Json::obj(vec![(
                    "LocalMarker",
                    Json::obj(vec![
                        ("type", Json::Str("apiKey".to_string())),
                        ("in", Json::Str("header".to_string())),
                        ("name", Json::Str("X-Boundlss-Local".to_string())),
                        ("description", Json::Str("固定值 1，防止网页跨站调用本机接口".to_string())),
                    ]),
                )]),
            )]),
        ),
        ("paths", Json::Obj(paths.into_iter().map(|(k, v)| (k.to_string(), v)).collect())),
        (
            "x-boundlss",
            Json::obj(vec![
                ("app", Json::Str("boundlss".to_string())),
                ("edition", Json::Str("无界".to_string())),
                ("toolHost", Json::Str("v2".to_string())),
                ("permissionModes", Json::Arr(crate::policy::PERMISSION_MODES.iter().map(|m| Json::Str((*m).to_string())).collect())),
                ("toolSources", Json::Arr(crate::policy::TOOL_SOURCES.iter().map(|m| Json::Str((*m).to_string())).collect())),
                (
                    "capabilities",
                    Json::obj(vec![
                        ("toolKernel", Json::Bool(true)),
                        ("checkpoints", Json::Bool(true)),
                        ("mcpClient", Json::Bool(true)),
                        ("mcpServer", Json::Bool(true)),
                        ("plugins", Json::Str("2.0".to_string())),
                        ("headlessBrowser", Json::Bool(true)),
                        ("computerOperator", Json::Bool(true)),
                        ("codingDiagnoseFix", Json::Bool(true)),
                        ("polyglotRuntime", Json::Bool(true)),
                        ("pluginConverterCore", Json::Bool(true)),
                        ("framework", Json::Str(crate::framework::FRAMEWORK_ENGINE.to_string())),
                        ("sse", Json::Bool(true)),
                        ("audit", Json::Bool(true)),
                    ]),
                ),
                ("frameworkCapabilities", Json::Arr(crate::framework::capabilities())),
            ]),
        ),
    ])
}