import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface CapabilityPolicy {
  allow?: string[];
  deny?: string[];
}

export type ToolCapabilityPolicy = CapabilityPolicy;
export type SkillCapabilityPolicy = CapabilityPolicy;

export interface ModelCapabilityPolicy {
  id: string;
  tools?: ToolCapabilityPolicy;
  skills?: SkillCapabilityPolicy;
}

export interface ModelPolicyConfig {
  schemaVersion: 1;
  providers: Record<string, { models: ModelCapabilityPolicy[] }>;
}

type ModelIdentity = { provider: string; id: string };
type ModelPolicyPi = Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "on" | "setActiveTools">;
type LoadResult =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "valid"; config: ModelPolicyConfig };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function validName(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value === value.trim();
}

function parseNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const names: string[] = [];
  const seen = new Set<string>();
  for (const name of value) {
    if (!validName(name) || seen.has(name)) return undefined;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function parseCapabilityPolicy(value: unknown): CapabilityPolicy | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, ["allow", "deny"])) return undefined;
  const hasAllow = Object.hasOwn(value, "allow");
  const hasDeny = Object.hasOwn(value, "deny");
  if (hasAllow === hasDeny) return undefined;
  const names = parseNames(hasAllow ? value.allow : value.deny);
  if (!names) return undefined;
  return hasAllow ? { allow: names } : { deny: names };
}

export function parseConfig(value: unknown): ModelPolicyConfig | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1 || !isRecord(value.providers) ||
      !hasOnlyKeys(value, ["schemaVersion", "providers"])) return undefined;
  const providers: ModelPolicyConfig["providers"] = {};
  for (const [provider, providerValue] of Object.entries(value.providers)) {
    if (!validName(provider) || !isRecord(providerValue) || !Array.isArray(providerValue.models) ||
        !hasOnlyKeys(providerValue, ["models"])) return undefined;
    const models: ModelCapabilityPolicy[] = [];
    const modelIds = new Set<string>();
    for (const modelValue of providerValue.models) {
      if (!isRecord(modelValue) || !validName(modelValue.id) || modelIds.has(modelValue.id) ||
          !hasOnlyKeys(modelValue, ["id", "tools", "skills"])) return undefined;
      const hasTools = Object.hasOwn(modelValue, "tools");
      const hasSkills = Object.hasOwn(modelValue, "skills");
      if (!hasTools && !hasSkills) return undefined;
      const entry: ModelCapabilityPolicy = { id: modelValue.id };
      if (hasTools) {
        const tools = parseCapabilityPolicy(modelValue.tools);
        if (!tools) return undefined;
        entry.tools = tools;
      }
      if (hasSkills) {
        const skills = parseCapabilityPolicy(modelValue.skills);
        if (!skills) return undefined;
        entry.skills = skills;
      }
      modelIds.add(modelValue.id);
      models.push(entry);
    }
    providers[provider] = { models };
  }
  return { schemaVersion: 1, providers };
}

export function defaultConfigPath(): string {
  return path.join(os.homedir(), ".config", "pui", "model-policy.json");
}

function loadConfig(configPath: string): LoadResult {
  try {
    if (!fs.existsSync(configPath)) return { status: "missing" };
    const config = parseConfig(JSON.parse(fs.readFileSync(configPath, "utf8")));
    return config ? { status: "valid", config } : { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
}

export function policyForModel(config: ModelPolicyConfig, model: ModelIdentity): ModelCapabilityPolicy | undefined {
  return config.providers[model.provider]?.models.find((candidate) => candidate.id === model.id);
}

function capabilityProhibited(policy: CapabilityPolicy | undefined, name: string): boolean {
  if (!policy) return false;
  if (policy.allow) return !policy.allow.includes(name);
  return policy.deny?.includes(name) === true;
}

function toolProhibited(policy: ModelCapabilityPolicy | undefined, toolName: string): boolean {
  return capabilityProhibited(policy?.tools, toolName);
}

export function skillProhibited(policy: ModelCapabilityPolicy | undefined, skillName: string): boolean {
  return capabilityProhibited(policy?.skills, skillName);
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

const SKILL_BLOCK_PATTERN = /[ \t]*<skill>\s*<name>([^<]+)<\/name>[\s\S]*?<\/skill>[ \t]*\r?\n?/g;

export function filterSkillCatalogText(text: string, isProhibited: (name: string) => boolean): string | null {
  const opening = text.indexOf("<available_skills>");
  const closing = opening < 0 ? -1 : text.indexOf("</available_skills>", opening);
  if (opening < 0 || closing < 0) return text;
  const innerStart = opening + "<available_skills>".length;
  const inner = text.slice(innerStart, closing);
  let kept = 0;
  let removed = 0;
  const filteredInner = inner.replace(SKILL_BLOCK_PATTERN, (match, rawName: string) => {
    const name = unescapeXml(rawName.trim());
    if (isProhibited(name)) {
      removed += 1;
      return "";
    }
    kept += 1;
    return match;
  });
  if (removed === 0) return text;
  if (kept === 0) return null;
  return `${text.slice(0, innerStart)}${filteredInner}${text.slice(closing)}`;
}

function stripAvailableSkillsFromPrompt(prompt: string): string {
  const opening = prompt.indexOf("<available_skills>");
  const closing = opening < 0 ? -1 : prompt.indexOf("</available_skills>", opening);
  if (opening < 0 || closing < 0) return prompt;
  const wrapper = "<skills>\n";
  const wrapperStart = prompt.lastIndexOf(wrapper, opening);
  const wrapperEnd = wrapperStart >= 0 ? prompt.indexOf("</skills>", closing) : -1;
  if (wrapperStart >= 0 && wrapperEnd >= 0) {
    const before = prompt.slice(0, wrapperStart).trimEnd();
    const after = prompt.slice(wrapperEnd + "</skills>".length).replace(/^\r?\n+/, "");
    return after ? `${before}\n\n${after}` : before;
  }
  const heading = prompt.lastIndexOf("\n\nAvailable skills:", opening);
  const headingEnd = heading < 0 ? -1 : heading + "\n\nAvailable skills:".length;
  const stockIntro = prompt.lastIndexOf("\n\nThe following skills provide specialized instructions for specific tasks.", opening);
  let start = opening;
  if (heading >= 0 && prompt.slice(headingEnd, opening).trim().length === 0) {
    start = heading;
  } else if (stockIntro >= 0) {
    start = stockIntro;
  }
  const before = prompt.slice(0, start).trimEnd();
  const after = prompt.slice(closing + "</available_skills>".length).replace(/^\r?\n+/, "");
  return after ? `${before}\n\n${after}` : before;
}

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

export function registerPuiModelPolicy(
  pi: ModelPolicyPi,
  options: { configPath?: string } = {},
): void {
  const configPath = options.configPath || defaultConfigPath();
  const removedByPolicy = new Set<string>();
  let promptGuidelines: string[] = [];
  let invalidNotified = false;

  const apply = (model: ModelIdentity | undefined, context?: ExtensionContext): void => {
    const loaded = loadConfig(configPath);
    const current = pi.getActiveTools();
    const configuredNames = pi.getAllTools().map((tool) => tool.name);
    const restorable = new Set([...current, ...removedByPolicy].filter((name) => configuredNames.includes(name)));
    const baseline = configuredNames.filter((name) => restorable.has(name));
    removedByPolicy.clear();

    let next = baseline;
    if (loaded.status === "invalid") {
      next = [];
      for (const name of baseline) removedByPolicy.add(name);
      if (!invalidNotified) {
        context?.ui.notify(`Invalid PUI model policy; tools are disabled until ${configPath} is fixed`, "error");
        invalidNotified = true;
      }
    } else {
      invalidNotified = false;
      const policy = loaded.status === "valid" && model ? policyForModel(loaded.config, model) : undefined;
      next = baseline.filter((name) => {
        const prohibited = toolProhibited(policy, name);
        if (prohibited) removedByPolicy.add(name);
        return !prohibited;
      });
    }
    if (!sameNames(current, next)) pi.setActiveTools(next);
  };

  const skillRestrictionFor = (model: ModelIdentity | undefined, loaded = loadConfig(configPath)): ((name: string) => boolean) | undefined => {
    if (loaded.status === "invalid") return () => true;
    if (loaded.status !== "valid" || !model) return undefined;
    const policy = policyForModel(loaded.config, model);
    if (!policy?.skills) return undefined;
    return (name: string) => skillProhibited(policy, name);
  };

  (globalThis as Record<symbol, unknown>)[Symbol.for("pui.model-policy.v1")] = {
    isSkillProhibited(model: ModelIdentity | undefined, name: string): boolean {
      const check = skillRestrictionFor(model);
      return check ? check(name) : false;
    },
  };

  pi.on("session_start", (event, context) => {
    // A restored session has its own active loadout, independent of the previous model.
    if (event.reason === "resume" || event.reason === "new" || event.reason === "fork") removedByPolicy.clear();
    apply(context.model, context);
  });
  pi.on("model_select", (event, context) => apply(event.model, context));
  pi.on("before_agent_start", (event: any, context) => {
    apply(context.model, context);
    promptGuidelines = event.systemPromptOptions?.promptGuidelines ?? [];
    const isProhibited = skillRestrictionFor(context.model);
    if (!isProhibited) return;
    if (Array.isArray(event?.systemPromptOptions?.skills)) {
      const list = event.systemPromptOptions.skills as Array<{ name?: string }>;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const name = list[i]?.name;
        if (typeof name === "string" && isProhibited(name)) list.splice(i, 1);
      }
    }
    if (typeof event?.systemPrompt === "string" && (!event.systemPromptOptions?.sections || event.systemPromptOptions.forceSystemPrompt !== undefined)) {
      const filtered = filterSkillCatalogText(event.systemPrompt, isProhibited);
      if (filtered === null) return { systemPrompt: stripAvailableSkillsFromPrompt(event.systemPrompt) };
      if (filtered !== event.systemPrompt) return { systemPrompt: filtered };
    }
  });
  // Native MCP can activate discovery or register direct tools after before_agent_start.
  // Pi has already prepared this turn's declaration deltas, so filter the request too.
  pi.on("turn_start", (_event, context) => apply(context.model, context));
  pi.on("context_with_system", (event: ContextWithSystemEvent, context: ExtensionContext) => {
    const loaded = loadConfig(configPath);
    const isProhibited = skillRestrictionFor(context.model, loaded);
    const policy = loaded.status === "valid" && context.model ? policyForModel(loaded.config, context.model) : undefined;
    const restrictTools = loaded.status === "invalid" || !!policy?.tools;
    if (!isProhibited && !restrictTools) return;
    const denied = (name: string) => loaded.status === "invalid" || toolProhibited(policy, name);
    const deniedRules = new Set<string>();
    if (restrictTools) {
      const shared = new Set(promptGuidelines.map((rule) => rule.trim()));
      // The skill loader restores this stock rule for pi-fff in prompt options
      // only. Replayed turns can contain it even when getAllTools() does not.
      if (denied("read")) deniedRules.add("Use read to examine files instead of cat or sed.");
      for (const tool of pi.getAllTools()) {
        const rules = denied(tool.name) ? deniedRules : shared;
        for (const rule of tool.promptGuidelines ?? []) rules.add(rule.trim());
      }
      for (const rule of shared) deniedRules.delete(rule);
    }
    let changed = false;
    const messages = event.messages.map((message) => {
      if (message.role !== "system") return message;
      const next = { ...message };
      if (restrictTools) {
        const added = message.toolsAdded?.filter((tool) => !denied(tool.name));
        const removed = message.toolsRemoved?.filter((tool) => !denied(tool.name));
        if (added?.length !== message.toolsAdded?.length || removed?.length !== message.toolsRemoved?.length) {
          changed = true;
          if (added?.length) next.toolsAdded = added;
          else delete next.toolsAdded;
          if (removed?.length) next.toolsRemoved = removed;
          else delete next.toolsRemoved;
        }
      }
      if (!message.sections) return next;
      const sections = { ...message.sections };
      if (restrictTools) {
        if (sections.tools?.startsWith("<tools>\n")) {
          sections.tools = sections.tools.split("\n").filter((line) => {
            const name = /^- (.+?): /.exec(line)?.[1];
            return !name || !denied(name);
          }).join("\n").replace("<tools>\n\nAdditional tools", "<tools>\n(none)\n\nAdditional tools");
        }
        if (sections.rules?.startsWith("<rules>\n")) {
          for (const rule of deniedRules) {
            sections.rules = sections.rules.replaceAll(`\n- ${rule}\n`, "\n");
          }
        }
        if (denied("codemode")) delete sections.codemode;
      }
      if (isProhibited && typeof sections.skills === "string") {
        const filtered = filterSkillCatalogText(sections.skills, isProhibited);
        if (filtered === null) delete sections.skills;
        else sections.skills = filtered;
      }
      if (Object.keys(message.sections).some((key) => sections[key] !== message.sections?.[key])) changed = true;
      return { ...next, sections };
    });
    if (changed) return { messages };
  });
  pi.on("tool_result", (_event, context) => apply(context.model, context));
  pi.on("tool_call", (event, context) => {
    const loaded = loadConfig(configPath);
    if (loaded.status === "invalid") {
      return { block: true, reason: "PUI model policy is invalid; tool execution is disabled" };
    }
    const model = context.model;
    if (!model || loaded.status !== "valid") return;
    const policy = policyForModel(loaded.config, model);
    if (toolProhibited(policy, event.toolName)) {
      return {
        block: true,
        reason: `PUI model policy prohibits ${model.provider}/${model.id} from using ${event.toolName}`,
      };
    }
    if (event.toolName === "load_skill" && isRecord(event.input) && typeof event.input.name === "string" &&
        skillProhibited(policy, event.input.name)) {
      return {
        block: true,
        reason: `PUI model policy prohibits ${model.provider}/${model.id} from using skill ${event.input.name}`,
      };
    }
  });
}
