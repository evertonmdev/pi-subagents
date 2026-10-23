import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installExtensionToolScope,
  resolveToolRoutingExtension,
  runAgent,
} from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { getChildSessionInfo, inChildSessionContext, runInChildSessionContext } from "../src/child-context.js";

const {
  createAgentSession,
  defaultResourceLoaderCtor,
  loaderExtensionsRef,
  loadedChildInfo,
} = vi.hoisted(() => ({
  loadedChildInfo: vi.fn(),
  createAgentSession: vi.fn(),
  defaultResourceLoaderCtor: vi.fn(),
  loaderExtensionsRef: {
    current: { extensions: [], errors: [], runtime: {} } as {
      extensions: Array<{ path: string; tools: Map<string, unknown> }>;
      errors: Array<{ path: string; error: string }>;
      runtime: Record<string, unknown>;
    },
  },
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
  createAgentSession,
  createMcpExtension: () => ({ name: "mcp", factory: () => {} }),
  createCodemodeExtension: () => ({ name: "codemode", factory: () => {} }),
  createToolSearchExtension: () => ({ name: "tool-search", factory: () => {} }),
  DefaultResourceLoader: class {
    opts: any;
    constructor(options: any) {
      this.opts = options;
      defaultResourceLoaderCtor(options);
    }

    async reload() {
      loadedChildInfo(getChildSessionInfo());
      if (this.opts.noExtensions) {
        loaderExtensionsRef.current = { extensions: [], errors: [], runtime: {} };
        return;
      }
      if (this.opts.extensionsOverride) {
        loaderExtensionsRef.current = this.opts.extensionsOverride(loaderExtensionsRef.current);
      }
    }

    getExtensions() {
      return loaderExtensionsRef.current;
    }
  },
  getAgentDir: () => "/mock/agent-dir",
  createCodingTools: () => [{ name: "read" }, { name: "write" }, { name: "bash" }, { name: "edit" }],
  createReadOnlyTools: () => [{ name: "read" }, { name: "grep" }, { name: "find" }, { name: "ls" }],
  SessionManager: {
    inMemory: () => ({ kind: "memory-session-manager" }),
    create: () => ({ kind: "persistent-session-manager" }),
    open: () => ({ kind: "reopened-session-manager" }),
  },
  SettingsManager: {
    create: () => ({ kind: "settings-manager", getSessionDir: () => undefined }),
  },
}));

describe("subagent tool routing resolution and inheritance", () => {
  let tmp: string;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "subagent-routing-"));
    loaderExtensionsRef.current = { extensions: [], errors: [], runtime: {} };
    defaultResourceLoaderCtor.mockClear();
    loadedChildInfo.mockClear();
    createAgentSession.mockReset();
    createAgentSession.mockResolvedValue({
      session: {
        messages: [],
        getActiveToolNames: () => ["read", "write"],
        getToolDefinition: () => undefined,
        getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "bash" }],
        setActiveToolsByName: vi.fn(),
        subscribe: vi.fn(() => () => {}),
        bindExtensions: vi.fn(async () => {}),
        setSessionName: vi.fn(),
        agent: { beforeToolCall: undefined },
        prompt: vi.fn(async () => {}),
      },
    });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {}
  });

  it("resolveToolRoutingExtension resolves from HARNESS_RUNTIME_MANIFEST", () => {
    const manifestDir = join(tmp, "runtime");
    const manifestPath = join(manifestDir, "runtime-manifest.json");
    const routerPath = join(manifestDir, "extensions", "tool-routing", "index.ts");
    mkdirSync(join(manifestDir, "extensions", "tool-routing"), { recursive: true });
    writeFileSync(manifestPath, "{}");
    writeFileSync(routerPath, "// router");

    process.env.HARNESS_RUNTIME_MANIFEST = manifestPath;
    expect(resolveToolRoutingExtension(tmp)).toBe(routerPath);
  });

  it("resolveToolRoutingExtension resolves from HARNESS_CORE_OVERRIDES", () => {
    const customRouter = join(tmp, "custom-router.ts");
    writeFileSync(customRouter, "// custom");
    process.env.HARNESS_CORE_OVERRIDES = JSON.stringify({ "tool-routing": `local:${customRouter}` });

    expect(resolveToolRoutingExtension(tmp)).toBe(customRouter);
  });

  it("resolveToolRoutingExtension resolves from HARNESS_PROJECT_ROOT", () => {
    const projectRoot = join(tmp, "proj");
    const routerPath = join(projectRoot, ".pi", "extensions", "tool-routing", "index.ts");
    mkdirSync(join(projectRoot, ".pi", "extensions", "tool-routing"), { recursive: true });
    writeFileSync(routerPath, "// router");

    process.env.HARNESS_PROJECT_ROOT = projectRoot;
    expect(resolveToolRoutingExtension(tmp)).toBe(routerPath);
  });

  it("runAgent injects tool-routing when running under harness", async () => {
    const routerPath = join(tmp, "router.ts");
    writeFileSync(routerPath, "// router");
    process.env.HARNESS_CORE_OVERRIDES = JSON.stringify({ "tool-routing": routerPath });

    registerAgents(
      new Map([
        [
          "frontend",
          {
            name: "frontend",
            description: "Frontend agent",
            tools: "read, write",
            extensions: true,
          },
        ],
      ])
    );

    const ctx = {
      cwd: tmp,
      isProjectTrusted: () => true,
      getSystemPrompt: () => "system",
      model: { id: "test", provider: "test" },
      modelRegistry: { find: () => undefined },
    } as any;

    await runAgent(ctx, "frontend", "inspect frontend", {
      pi: { exec: async () => ({ code: 0, stdout: "", stderr: "" }) } as any,
      agentId: "agent-123",
    });

    const ctorArgs = defaultResourceLoaderCtor.mock.calls[0][0];
    expect(ctorArgs.additionalExtensionPaths).toContain(routerPath);
  });

  it("keeps the profile scope and parent workflow envelope through child startup and prompt", async () => {
    const manifestDir = join(tmp, "runtime");
    const manifestPath = join(manifestDir, "runtime-manifest.json");
    const projectPath = join(manifestDir, "extensions", "project-intelligence", "index.ts");
    mkdirSync(join(manifestDir, "extensions", "project-intelligence"), { recursive: true });
    writeFileSync(manifestPath, "{}");
    writeFileSync(projectPath, "// project extension");
    loaderExtensionsRef.current.extensions = [{ path: projectPath, tools: new Map() }];
    process.env.HARNESS_RUNTIME_MANIFEST = manifestPath;
    process.env.HARNESS_PROJECT_TASK = "11111111-1111-1111-1111-111111111111";
    registerAgents(new Map([["backend", {
      name: "backend", description: "Backend writer", builtinToolNames: ["read", "edit", "write"],
      extensions: true, excludeExtensions: ["pi-permission-system"],
      skills: false, systemPrompt: "implement", promptMode: "replace",
    }]]));
    const contexts: unknown[] = [];
    const session = {
      messages: [], getActiveToolNames: () => ["read", "edit", "write"],
      getAllTools: () => ["read", "edit", "write"].map(name => ({ name })),
      setActiveToolsByName: vi.fn(), subscribe: vi.fn(() => () => {}),
      bindExtensions: vi.fn(async () => { contexts.push(getChildSessionInfo()); }),
      setSessionName: vi.fn(), agent: { beforeToolCall: undefined },
      prompt: vi.fn(async () => { contexts.push(getChildSessionInfo()); }),
    };
    createAgentSession.mockResolvedValue({ session });
    await runAgent({ cwd: tmp, isProjectTrusted: () => true, getSystemPrompt: () => "system",
      model: { id: "test", provider: "test" }, modelRegistry: { find: () => undefined },
    } as any, "backend", "implement", {
      pi: { exec: async () => ({ code: 0, stdout: "", stderr: "" }) } as any,
      agentId: "writer-1",
    });
    expect(defaultResourceLoaderCtor.mock.calls[0][0].additionalExtensionPaths).toContain(projectPath);
    for (const info of contexts as any[]) {
      expect(info?.projectTaskId).toBe(process.env.HARNESS_PROJECT_TASK);
      expect(info?.allowedTools()).toEqual(new Set(["read", "edit", "write"]));
    }
    expect(contexts).toHaveLength(2);
  });

  it("passes resolved Markdown permissions to extension loading without leaking to root", async () => {
    const sourcePath = join(tmp, ".pi/agents/db.md");
    loaderExtensionsRef.current = {
      extensions: [{ path: join(tmp, "supabase", "index.ts"), tools: new Map([["supabase_get_tables", {}]]) }],
      errors: [], runtime: {},
    };
    registerAgents(new Map([["db", {
      name: "db", description: "database", sourcePath,
      builtinToolNames: ["read"], extSelectors: ["ext:supabase"],
      disallowedTools: ["supabase_run_readonly_query"], extensions: true,
      skills: false, systemPrompt: "inspect", promptMode: "replace",
    }]]));
    await runAgent({ cwd: tmp, isProjectTrusted: () => true, getSystemPrompt: () => "system",
      model: { id: "test", provider: "test" }, modelRegistry: { find: () => undefined },
    } as any, "db", "inspect", {
      pi: { exec: async () => ({ code: 0, stdout: "", stderr: "" }) } as any,
      agentId: "database-child",
    });
    expect(loadedChildInfo).toHaveBeenCalledWith({
      isChild: true, agentId: "database-child", type: "db",
      allowedTools: expect.any(Function),
      toolDeclaration: { sourcePath, selectors: ["ext:supabase"], denied: ["supabase_run_readonly_query"] },
    });
    expect(getChildSessionInfo()).toBeUndefined();
  });

  it("runAgent does NOT inject tool-routing when isolated: true", async () => {
    const routerPath = join(tmp, "router.ts");
    writeFileSync(routerPath, "// router");
    process.env.HARNESS_CORE_OVERRIDES = JSON.stringify({ "tool-routing": routerPath });

    registerAgents(
      new Map([
        [
          "isolated-agent",
          {
            name: "isolated-agent",
            description: "Isolated agent",
            builtinToolNames: ["read"],
            extensions: true,
            skills: true,
            systemPrompt: "system",
            promptMode: "replace",
          },
        ],
      ])
    );

    const ctx = {
      cwd: tmp,
      isProjectTrusted: () => true,
      getSystemPrompt: () => "system",
      model: { id: "test", provider: "test" },
      modelRegistry: { find: () => undefined },
    } as any;

    await runAgent(ctx, "isolated-agent", "run isolated", {
      pi: { exec: async () => ({ code: 0, stdout: "", stderr: "" }) } as any,
      agentId: "agent-456",
      isolated: true,
    });

    const ctorArgs = defaultResourceLoaderCtor.mock.calls[0][0];
    expect(ctorArgs.noExtensions).toBe(true);
    expect(ctorArgs.additionalExtensionPaths).toBeUndefined();
  });

  it("runAgent does NOT inject tool-routing when exclude_extensions includes tool-routing", async () => {
    const routerPath = join(tmp, "router.ts");
    writeFileSync(routerPath, "// router");
    process.env.HARNESS_CORE_OVERRIDES = JSON.stringify({ "tool-routing": routerPath });

    registerAgents(
      new Map([
        [
          "no-router-agent",
          {
            name: "no-router-agent",
            description: "Agent excluding router",
            builtinToolNames: ["read", "write"],
            extensions: true,
            excludeExtensions: ["tool-routing"],
            skills: true,
            systemPrompt: "system",
            promptMode: "replace",
          },
        ],
      ])
    );

    const ctx = {
      cwd: tmp,
      isProjectTrusted: () => true,
      getSystemPrompt: () => "system",
      model: { id: "test", provider: "test" },
      modelRegistry: { find: () => undefined },
    } as any;

    await runAgent(ctx, "no-router-agent", "run without router", {
      pi: { exec: async () => ({ code: 0, stdout: "", stderr: "" }) } as any,
      agentId: "agent-789",
    });

    const ctorArgs = defaultResourceLoaderCtor.mock.calls[0][0];
    expect(ctorArgs.additionalExtensionPaths).toBeUndefined();
  });
});

describe("installExtensionToolScope coordination with tool-routing", () => {
  it("exposes late MCP registrations to the router without widening the declaration", () => {
    const tools = new Map();
    const session: any = { getAllTools: () => [{ name: "read" }], getActiveToolNames: () => ["read"],
      setActiveToolsByName: vi.fn(), subscribe: vi.fn(), agent: {} };
    const allowed = installExtensionToolScope(session, {
      loader: { getExtensions: () => ({ extensions: [{ path: "/ext/mcp.ts", tools }] }) } as any,
      toolNames: ["read"], disallowedSet: new Set(["forbidden"]), extNames: new Set(["mcp"]),
      narrowing: new Map(), readmitToolNames: new Set(), nestedCallGate: {},
    });
    tools.set("mcp_query", {}); tools.set("forbidden", {});
    expect(allowed()).toEqual(new Set(["read", "mcp_query"]));
  });
  it("initial renarrow sets all allowed tools, and turn_end preserves router narrowing", () => {
    let activeTools = ["read", "write", "bash"];
    let turnEndCallback: ((event: any) => void) | undefined;

    const session: any = {
      getActiveToolNames: () => activeTools,
      getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "bash" }],
      setActiveToolsByName: vi.fn((names: string[]) => {
        activeTools = names;
      }),
      subscribe: vi.fn((cb: (event: any) => void) => {
        turnEndCallback = cb;
        return () => {};
      }),
      agent: {},
    };

    const loader: any = {
      getExtensions: () => ({
        extensions: [
          {
            path: "/path/to/extensions/tool-routing/index.ts",
            tools: new Map(),
          },
        ],
      }),
    };

    // Agent has read and write, but disallowed bash
    installExtensionToolScope(session, {
      loader,
      toolNames: ["read", "write"],
      disallowedSet: new Set(["bash"]),
      extNames: new Set(),
      narrowing: new Map(),
      readmitToolNames: new Set(), nestedCallGate: {},
    });

    // 1. Initial renarrow activated allowed tools ['read', 'write']
    expect(session.setActiveToolsByName).toHaveBeenCalledWith(["read", "write"]);
    expect(activeTools).toEqual(["read", "write"]);

    // 2. Simulate Jev router narrowing the active tools to just ['read']
    activeTools = ["read"];

    // 3. Fire turn_end
    session.setActiveToolsByName.mockClear();
    turnEndCallback?.({ type: "turn_end" });

    // Because ['read'] is a valid subset of allowed ['read', 'write'],
    // renarrow must NOT overwrite ['read'] back to ['read', 'write']!
    expect(session.setActiveToolsByName).not.toHaveBeenCalled();
    expect(activeTools).toEqual(["read"]);

    // 4. If an unallowed tool somehow leaks into active tools (e.g. bash)
    activeTools = ["read", "bash"];
    turnEndCallback?.({ type: "turn_end" });

    // renarrow intervenes and removes bash, leaving ['read']
    expect(session.setActiveToolsByName).toHaveBeenCalledWith(["read"]);
  });
});

describe("child session context metadata", () => {
  it("getChildSessionInfo exposes agentId and type during child execution", async () => {
    expect(inChildSessionContext()).toBe(false);
    expect(getChildSessionInfo()).toBeUndefined();

    await runInChildSessionContext({ isChild: true, agentId: "agent-run-1", type: "frontend" }, async () => {
      expect(inChildSessionContext()).toBe(true);
      const info = getChildSessionInfo();
      expect(info?.agentId).toBe("agent-run-1");
      expect(info?.type).toBe("frontend");
    });

    expect(inChildSessionContext()).toBe(false);
    expect(getChildSessionInfo()).toBeUndefined();
  });
});
