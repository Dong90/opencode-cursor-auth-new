import path from "node:path";
import { getCursorAuth } from "./cursor/auth.js";
const CURSOR_PROVIDER_ID = "cursor";
// Local proxy server that translates OpenAI-compatible HTTP to cursor-agent CLI.
const CURSOR_PROXY_HOST = "127.0.0.1";
const CURSOR_PROXY_DEFAULT_PORT = 32123;
const CURSOR_PROXY_DEFAULT_BASE_URL = `http://${CURSOR_PROXY_HOST}:${CURSOR_PROXY_DEFAULT_PORT}/v1`;
function openAIError(status, message, details) {
    const body = {
        error: {
            message: details ? `${message}\n${details}` : message,
            type: "cursor_agent_error",
            param: null,
            code: null,
        },
    };
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}
/**
 * Default keeps native `cursor-agent --model auto` (same routing flow as CLI).
 * If Cursor routes `auto` to a broken id, set `OPENCODE_CURSOR_AUTO_MODEL=<id>` to override only then
 * (missing model and explicit `auto` both use this when set).
 */
function effectiveAutoModelForCli() {
    const o = process.env.OPENCODE_CURSOR_AUTO_MODEL?.trim();
    return o || "auto";
}
/** Map OpenCode / legacy display names to cursor-agent `--model` IDs (see `cursor-agent models`). */
const CURSOR_AGENT_MODEL_ALIASES = {
    "gpt-5": "gpt-5.2",
    "sonnet-4": "claude-4-sonnet",
    "sonnet-4-thinking": "claude-4-sonnet-thinking",
    "sonnet-4.5": "claude-4.5-sonnet",
    "sonnet-4.5-thinking": "claude-4.5-sonnet-thinking",
};
/** Strip zero-width / BOM so alias lookup still matches. */
function stripInvisibleModelString(s) {
    return s.replace(/[\u200B-\u200D\uFEFF\u00A0]/g, "").trim();
}
/**
 * OpenAI-compatible clients differ: `model` may be a string, or an object (`id` / `modelId`),
 * or live under `model_id` / metadata.
 */
function extractModelFromChatBody(body) {
    if (!body || typeof body !== "object")
        return undefined;
    const tryString = (v) => typeof v === "string" && v.length > 0 ? stripInvisibleModelString(v) : undefined;
    const fromObject = (o) => tryString(o.id) ?? tryString(o.modelId) ?? tryString(o.name) ?? tryString(o.model);
    const direct = body.model;
    if (typeof direct === "string")
        return tryString(direct);
    if (direct && typeof direct === "object") {
        const s = fromObject(direct);
        if (s)
            return s;
    }
    const alt = tryString(body.modelId) ?? tryString(body.model_id);
    if (alt)
        return alt;
    const meta = body.metadata;
    if (meta && typeof meta === "object") {
        const s = fromObject(meta);
        if (s)
            return s;
    }
    return undefined;
}
function normalizeCursorAgentModel(model) {
    const autoModel = effectiveAutoModelForCli();
    if (!model)
        return autoModel;
    let clean = stripInvisibleModelString(model);
    // `org/pkg/id` or `provider:namespace:id` → use last segment as model id
    const segments = clean
        .split(/[/:]/)
        .map((p) => p.trim())
        .filter(Boolean);
    if (segments.length > 1) {
        clean = segments[segments.length - 1];
    }
    if (clean.toLowerCase() === "auto") {
        return autoModel;
    }
    const canonical = CURSOR_AGENT_MODEL_ALIASES[clean.toLowerCase()];
    if (canonical) {
        return canonical;
    }
    return clean;
}
function summarizeTool(tool) {
    const name = tool?.function?.name || "unknown";
    const description = tool?.function?.description || "";
    const params = tool?.function?.parameters;
    let paramsSummary = "";
    if (params && typeof params === "object") {
        const props = params.properties && typeof params.properties === "object" ? Object.keys(params.properties) : [];
        const required = Array.isArray(params.required) ? params.required : [];
        paramsSummary = `args: { ${props.join(", ")} } required: [${required.join(", ")}]`;
    }
    return `- ${name}${description ? `: ${description}` : ""}${paramsSummary ? ` (${paramsSummary})` : ""}`;
}
function extractPromptFromChatCompletions(body) {
    const model = extractModelFromChatBody(body);
    const stream = body?.stream === true;
    const tools = Array.isArray(body?.tools) ? body.tools : [];
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lines = [];
    for (const message of messages) {
        const role = typeof message.role === "string" ? message.role : "user";
        if (role === "tool") {
            const name = typeof message.name === "string" ? message.name : "tool";
            const toolCallId = typeof message.tool_call_id === "string" ? message.tool_call_id : "";
            const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
            lines.push(`TOOL RESULT (${name}${toolCallId ? `, id=${toolCallId}` : ""}): ${content}`);
            continue;
        }
        if (role === "assistant" && Array.isArray(message.tool_calls)) {
            lines.push(`ASSISTANT TOOL_CALLS: ${JSON.stringify(message.tool_calls)}`);
            continue;
        }
        const content = message.content;
        if (typeof content === "string") {
            lines.push(`${role.toUpperCase()}: ${content}`);
            continue;
        }
        if (Array.isArray(content)) {
            const textParts = content
                .map((part) => {
                if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
                    return part.text;
                }
                return "";
            })
                .filter(Boolean);
            if (textParts.length) {
                lines.push(`${role.toUpperCase()}: ${textParts.join("\n")}`);
            }
            continue;
        }
    }
    return { prompt: lines.join("\n\n"), model, stream, tools };
}
/** Balanced `{...}` starting at `start` (must point at `{`), respecting quoted strings. */
function extractBalancedJsonAt(s, start) {
    if (s[start] !== "{")
        return null;
    let depth = 0;
    let i = start;
    const n = s.length;
    while (i < n) {
        const ch = s[i];
        if (ch === '"' || ch === "'") {
            const q = ch;
            i++;
            while (i < n) {
                if (s[i] === "\\") {
                    i += 2;
                    continue;
                }
                if (s[i] === q)
                    break;
                i++;
            }
            if (i >= n)
                return null;
            i++;
            continue;
        }
        if (ch === "{")
            depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0)
                return s.slice(start, i + 1);
        }
        i++;
    }
    return null;
}
function collectActionJsonCandidates(output) {
    const out = [];
    for (let pos = 0; pos < output.length; pos++) {
        if (output[pos] !== "{")
            continue;
        const chunk = extractBalancedJsonAt(output, pos);
        if (!chunk || !chunk.includes('"action"'))
            continue;
        out.push(chunk);
    }
    return out;
}
function tryParseToolPlanJson(jsonText) {
    try {
        const parsed = JSON.parse(jsonText);
        if (parsed && parsed.action === "final" && typeof parsed.content === "string") {
            return { action: "final", content: parsed.content };
        }
        if (parsed && parsed.action === "tool_call" && Array.isArray(parsed.tool_calls)) {
            return {
                action: "tool_call",
                tool_calls: parsed.tool_calls
                    .filter((t) => t && typeof t.name === "string")
                    .map((t) => ({ name: t.name, arguments: t.arguments ?? {} })),
            };
        }
    }
    catch {
        /* ignore */
    }
    return null;
}
/** Prefer the last valid `action` JSON in stdout (tool plan usually ends the reply). */
function parseToolCallPlan(output) {
    const candidates = collectActionJsonCandidates(output);
    for (let c = candidates.length - 1; c >= 0; c--) {
        const plan = tryParseToolPlanJson(candidates[c]);
        if (plan)
            return plan;
    }
    return null;
}
function buildToolCallingPrompt(conversation, tools, workspaceDirectory) {
    const toolList = tools.length ? tools.map(summarizeTool).join("\n") : "(none)";
    return [
        "You are a tool-calling assistant running inside OpenCode.",
        `Workspace directory: ${workspaceDirectory}`,
        "",
        "Available tools:",
        toolList,
        "",
        "STRICT OUTPUT:",
        "- Output MUST be exactly one JSON object and nothing else.",
        "- If you output anything outside JSON, your answer is discarded.",
        "",
        "RESPONSE FORMAT:",
        "- Call tool(s):",
        '{"action":"tool_call","tool_calls":[{"name":"list","arguments":{"path":"/ABSOLUTE/PATH"}}]}',
        "- Final answer:",
        '{"action":"final","content":"..."}',
        "",
        "Task:",
        conversation,
    ].join("\n");
}
function createChatCompletionResponse(model, content) {
    return {
        id: `cursor-agent-${Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
            {
                index: 0,
                message: { role: "assistant", content },
                finish_reason: "stop",
            },
        ],
    };
}
function createChatCompletionChunk(id, created, model, deltaContent, done = false) {
    return {
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
            {
                index: 0,
                delta: deltaContent ? { content: deltaContent } : {},
                finish_reason: done ? "stop" : null,
            },
        ],
    };
}
function getGlobalKey() {
    return "__opencode_cursor_proxy_server__";
}
function getProxyHub() {
    const g = globalThis;
    const k = getGlobalKey();
    if (!g[k])
        g[k] = { workspaces: new Map() };
    return g[k];
}
let optionalApiKeyEnvPromise = null;
/** If `cursor-agent` has no auth.json, reuse IDE/globalStorage token as `CURSOR_API_KEY` (CLI-supported). */
async function optionalCursorApiKeyEnv() {
    optionalApiKeyEnvPromise ??= (async () => {
        try {
            const r = await getCursorAuth();
            if (r.type === "success" && r.token?.accessToken) {
                return { CURSOR_API_KEY: r.token.accessToken };
            }
        }
        catch {
            /* ignore */
        }
        return {};
    })();
    return optionalApiKeyEnvPromise;
}
function promptFitsArgvByteLimit(prompt) {
    const bytes = Buffer.byteLength(prompt, "utf8");
    if (process.platform === "win32")
        return bytes < 4000;
    return bytes < 900_000;
}
async function runCursorAgentInvocation(bunAny, workspaceDir, selectedModel, effectivePrompt, stream, tools) {
    const baseCmd = [
        "cursor-agent",
        "--print",
        "--force",
        "--trust",
        "--output-format",
        "text",
        "--workspace",
        workspaceDir || ".",
        "--model",
        selectedModel,
    ];
    const env = { ...bunAny.Bun.env };
    if (!env.CURSOR_API_KEY) {
        Object.assign(env, await optionalCursorApiKeyEnv());
    }
    const useStdin = !promptFitsArgvByteLimit(effectivePrompt);
    const cmd = useStdin ? baseCmd : [...baseCmd, effectivePrompt];
    const child = bunAny.Bun.spawn({
        cmd,
        stdin: useStdin ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env,
    });
    if (useStdin) {
        child.stdin.write(effectivePrompt);
        child.stdin.end();
    }
    if (!stream) {
        const [stdoutText, stderrText] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
        ]);
        await child.exited;
        const stdout = (stdoutText || "").trim();
        const stderr = (stderrText || "").trim();
        const plan = tools.length ? parseToolCallPlan(stdout) : null;
        if (plan?.action === "tool_call") {
            const toolCalls = plan.tool_calls.map((tc, i) => ({
                id: `call_${Date.now()}_${i}`,
                type: "function",
                function: {
                    name: tc.name,
                    arguments: JSON.stringify(tc.arguments ?? {}),
                },
            }));
            const payload = {
                id: `cursor-agent-${Date.now()}`,
                object: "chat.completion",
                created: Math.floor(Date.now() / 1000),
                model: selectedModel,
                choices: [
                    {
                        index: 0,
                        message: {
                            role: "assistant",
                            content: "",
                            tool_calls: toolCalls,
                        },
                        finish_reason: "tool_calls",
                    },
                ],
            };
            return new Response(JSON.stringify(payload), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        }
        if (plan?.action === "final") {
            const payload = createChatCompletionResponse(selectedModel, plan.content);
            return new Response(JSON.stringify(payload), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        }
        if (child.exitCode !== 0 && stderr.length > 0) {
            return openAIError(502, "cursor-agent failed.", stderr);
        }
        const payload = createChatCompletionResponse(selectedModel, stdout || stderr);
        return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "Content-Type": "application/json" },
        });
    }
    const encoder = new TextEncoder();
    const id = `cursor-agent-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const sse = new ReadableStream({
        async start(controller) {
            let closed = false;
            try {
                if (tools.length) {
                    const heartbeat = () => {
                        if (closed)
                            return;
                        try {
                            const pingChunk = createChatCompletionChunk(id, created, selectedModel, "", false);
                            controller.enqueue(encoder.encode(`data: ${JSON.stringify(pingChunk)}\n\n`));
                        }
                        catch {
                            /* ignore */
                        }
                    };
                    heartbeat();
                    const interval = setInterval(heartbeat, 1000);
                    const [stdoutText, stderrText] = await Promise.all([
                        new Response(child.stdout).text(),
                        new Response(child.stderr).text(),
                    ]).finally(() => {
                        clearInterval(interval);
                    });
                    await child.exited;
                    const stdout = (stdoutText || "").trim();
                    const stderr = (stderrText || "").trim();
                    const plan = parseToolCallPlan(stdout);
                    if (plan?.action === "tool_call") {
                        const toolCalls = plan.tool_calls.map((tc, i) => ({
                            index: i,
                            id: `call_${Date.now()}_${i}`,
                            type: "function",
                            function: {
                                name: tc.name,
                                arguments: JSON.stringify(tc.arguments ?? {}),
                            },
                        }));
                        const chunk = {
                            id,
                            object: "chat.completion.chunk",
                            created,
                            model: selectedModel,
                            choices: [
                                {
                                    index: 0,
                                    delta: {
                                        role: "assistant",
                                        tool_calls: toolCalls,
                                    },
                                    finish_reason: "tool_calls",
                                },
                            ],
                        };
                        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
                        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                        return;
                    }
                    const content = plan?.action === "final" ? plan.content : stdout;
                    if (child.exitCode !== 0 && !plan) {
                        const msg = stdout || stderr;
                        const finalChunk = createChatCompletionChunk(id, created, selectedModel, msg, true);
                        controller.enqueue(encoder.encode(`data: ${JSON.stringify(finalChunk)}\n\n`));
                        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                        return;
                    }
                    const finalChunk = createChatCompletionChunk(id, created, selectedModel, content, true);
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify(finalChunk)}\n\n`));
                    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                    return;
                }
                const decoder = new TextDecoder();
                const reader = child.stdout.getReader();
                while (true) {
                    const { value, done } = await reader.read();
                    if (done)
                        break;
                    if (!value || value.length === 0)
                        continue;
                    const text = decoder.decode(value, { stream: true });
                    if (!text)
                        continue;
                    const chunk = createChatCompletionChunk(id, created, selectedModel, text, false);
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
                }
                await child.exited;
                if (child.exitCode !== 0) {
                    const stderrText = await new Response(child.stderr).text();
                    const msg = `cursor-agent failed: ${(stderrText || "").trim()}`;
                    const errChunk = createChatCompletionChunk(id, created, selectedModel, msg, true);
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify(errChunk)}\n\n`));
                    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                    return;
                }
                const doneChunk = createChatCompletionChunk(id, created, selectedModel, "", true);
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(doneChunk)}\n\n`));
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            }
            finally {
                closed = true;
                controller.close();
            }
        },
    });
    return new Response(sse, {
        status: 200,
        headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
        },
    });
}
async function healthMatchesWorkspace(res, resolvedRoot) {
    try {
        const data = (await res.json());
        return !!(data?.ok && data.workspace === resolvedRoot);
    }
    catch {
        return false;
    }
}
function createChatHandler(fixedWorkspaceDir) {
    return async (req) => {
        try {
            const url = new URL(req.url);
            if (url.pathname === "/health") {
                return new Response(JSON.stringify({ ok: true, workspace: fixedWorkspaceDir }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            }
            if (url.pathname !== "/v1/chat/completions" && url.pathname !== "/chat/completions") {
                return openAIError(404, `Unsupported path: ${url.pathname}`);
            }
            const body = await req.json().catch(() => ({}));
            const { prompt, model, stream, tools } = extractPromptFromChatCompletions(body);
            const selectedModel = normalizeCursorAgentModel(model);
            const effectivePrompt = tools.length ? buildToolCallingPrompt(prompt, tools, fixedWorkspaceDir) : prompt;
            const bunAny = globalThis;
            if (!bunAny.Bun?.spawn) {
                return openAIError(500, "This provider requires Bun runtime.");
            }
            return await runCursorAgentInvocation(bunAny, fixedWorkspaceDir, selectedModel, effectivePrompt, stream, tools);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return openAIError(500, "Proxy error", message);
        }
    };
}
async function ensureCursorProxyServer(workspaceDirectory) {
    const resolvedRoot = path.resolve(workspaceDirectory);
    const hub = getProxyHub();
    let entry = hub.workspaces.get(resolvedRoot);
    if (!entry) {
        entry = { baseURL: "" };
        hub.workspaces.set(resolvedRoot, entry);
    }
    if (entry.baseURL)
        return entry.baseURL;
    if (entry.bootPromise) {
        await entry.bootPromise;
        return entry.baseURL;
    }
    const preferDefaultPort = hub.workspaces.size === 1;
    entry.bootPromise = (async () => {
        const handler = createChatHandler(resolvedRoot);
        const bunAny = globalThis;
        if (typeof bunAny.Bun === "undefined" || typeof bunAny.Bun.serve !== "function") {
            throw new Error("Cursor proxy server requires Bun runtime");
        }
        const startServer = (port) => bunAny.Bun.serve({
            hostname: CURSOR_PROXY_HOST,
            port,
            fetch: handler,
        });
        if (preferDefaultPort) {
            try {
                const res = await fetch(`http://${CURSOR_PROXY_HOST}:${CURSOR_PROXY_DEFAULT_PORT}/health`).catch(() => null);
                if (res && res.ok && (await healthMatchesWorkspace(res, resolvedRoot))) {
                    entry.baseURL = CURSOR_PROXY_DEFAULT_BASE_URL;
                    return;
                }
            }
            catch {
                /* ignore */
            }
            try {
                const server = startServer(CURSOR_PROXY_DEFAULT_PORT);
                entry.baseURL = `http://${CURSOR_PROXY_HOST}:${server.port}/v1`;
                return;
            }
            catch (error) {
                if (error?.code !== "EADDRINUSE")
                    throw error;
                try {
                    const res = await fetch(`http://${CURSOR_PROXY_HOST}:${CURSOR_PROXY_DEFAULT_PORT}/health`).catch(() => null);
                    if (res && res.ok && (await healthMatchesWorkspace(res, resolvedRoot))) {
                        entry.baseURL = CURSOR_PROXY_DEFAULT_BASE_URL;
                        return;
                    }
                }
                catch {
                    /* ignore */
                }
                const server = startServer(0);
                entry.baseURL = `http://${CURSOR_PROXY_HOST}:${server.port}/v1`;
                return;
            }
        }
        const server = startServer(0);
        entry.baseURL = `http://${CURSOR_PROXY_HOST}:${server.port}/v1`;
    })();
    try {
        await entry.bootPromise;
    }
    finally {
        entry.bootPromise = undefined;
    }
    return entry.baseURL;
}
export const CursorAuthPlugin = async ({ $, directory }) => {
    const proxyBaseURL = await ensureCursorProxyServer(directory);
    return {
        auth: {
            provider: CURSOR_PROVIDER_ID,
            async loader(_getAuth) {
                return {};
            },
            methods: [
                {
                    label: "Login via cursor-agent (opens browser)",
                    type: "api",
                    authorize: async () => {
                        const check = await $ `cursor-agent --version`.quiet().nothrow();
                        if (check.exitCode !== 0) {
                            return { type: "failed" };
                        }
                        const whoami = await $ `cursor-agent whoami --format json`.quiet().nothrow();
                        const whoamiText = whoami.text();
                        let needLogin = false;
                        try {
                            const j = JSON.parse(whoamiText);
                            needLogin = j.isAuthenticated !== true;
                        }
                        catch {
                            needLogin =
                                /not\s+logged\s+in/i.test(whoamiText) ||
                                    whoamiText.includes("未登录");
                        }
                        if (needLogin) {
                            const login = await $ `cursor-agent login`.nothrow();
                            if (login.exitCode !== 0) {
                                return { type: "failed" };
                            }
                        }
                        return {
                            type: "success",
                            key: "cursor-agent",
                        };
                    },
                },
            ],
        },
        async "chat.params"(input, output) {
            if (input.model.providerID !== CURSOR_PROVIDER_ID) {
                return;
            }
            // Always point to the actual proxy base URL (may be dynamically allocated).
            output.options.baseURL = proxyBaseURL;
            output.options.apiKey = output.options.apiKey || "cursor-agent";
        },
    };
};
//# sourceMappingURL=plugin.js.map