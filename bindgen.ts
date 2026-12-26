import { XMLParser } from "fast-xml-parser";

type Node = Record<string, unknown>;
type TypeDef = {
  name: string;
  category: string;
  alias?: string;
  requires?: string;
  bitvalues?: string;
  underlying?: string;
  raw: string;
  members: Member[];
  funcpointer?: Command;
};
type Member = {
  name: string;
  type: string;
  pointerDepth: number;
  arrays: string[];
  optional: boolean;
  values?: string;
};
type Command = { name: string; alias?: string; result?: string; params: Member[] };
type EnumValue = {
  name: string;
  value?: string;
  alias?: string;
  bitpos?: string;
  offset?: string;
  extnumber?: string;
  dir?: string;
  extends?: string;
};

/** The vendored registry the checked-in bindings are generated from. */
const DEFAULT_REGISTRY = new URL("./registry/xr.xml", import.meta.url);

/**
 * Commands that wait on the compositor and may be called off the graphics thread. They also get an
 * `Async` form, so a worker keeps handling messages while it waits.
 */
const ASYNC_COMMANDS = new Set(["xrWaitFrame"]);

function attrs(node: Node): Record<string, string> {
  return (node[":@"] ?? {}) as Record<string, string>;
}
function list(node: unknown): Node[] {
  return Array.isArray(node) ? node as Node[] : [];
}
function text(nodes: unknown): string {
  return list(nodes).map((node) => {
    if (typeof node["#text"] === "string") return node["#text"];
    return Object.entries(node).filter(([key]) => key !== ":@").map(([, value]) => text(value))
      .join("");
  }).join("");
}
function childText(nodes: unknown, key: string): string | undefined {
  const found = list(nodes).find((node) => key in node);
  return found ? text(found[key]) : undefined;
}
function elements(nodes: unknown, key: string): Node[] {
  return list(nodes).filter((node) => key in node);
}

function referenceComment(name: string, details: unknown): string[] {
  return [
    "/*",
    name,
    `Reference: https://registry.khronos.org/OpenXR/specs/1.1/man/html/${name}.html`,
    ...JSON.stringify(details, null, 2).split("\n"),
    "*/",
  ];
}

function parseMember(wrapper: Node, key: "member" | "param"): Member {
  const body = wrapper[key];
  const raw = text(body);
  const name = childText(body, "name")!;
  return {
    name,
    type: childText(body, "type")!,
    pointerDepth: (raw.match(/\*/g) ?? []).length,
    arrays: [...raw.matchAll(/\[([^\]]+)\]/g)].map((match) => match[1].trim()),
    optional: attrs(wrapper)["@_optional"] === "true",
    values: attrs(wrapper)["@_values"],
  };
}

function parseFuncpointer(name: string, raw: string): Command | undefined {
  const declaration = raw.slice(raw.lastIndexOf("typedef "));
  const match = declaration.match(
    /^typedef\s+(.+?)\s+\((?:XRAPI_PTR\s+)?\*\s*\w+\)\s*\(([\s\S]*?)\)\s*;/,
  );
  if (!match) return undefined;
  const result = match[1].trim().split(/\s+/).at(-1)!;
  const rawParams = match[2].trim();
  const params: Member[] = [];
  if (rawParams !== "void" && rawParams !== "") {
    for (const rawParam of rawParams.split(",")) {
      const normalized = rawParam.trim();
      const nameMatch = normalized.match(/([A-Za-z_]\w*)\s*$/);
      if (!nameMatch) return undefined;
      const paramName = nameMatch[1];
      const declaration = normalized.slice(0, nameMatch.index).trim();
      const type = declaration.replace(/\bconst\b|\bstruct\b|\*/g, " ").trim().split(/\s+/).at(-1);
      if (!type) return undefined;
      params.push({
        name: paramName,
        type,
        pointerDepth: (declaration.match(/\*/g) ?? []).length,
        arrays: [],
        optional: false,
      });
    }
  }
  return { name, result, params };
}

function parseRegistry(xml: string) {
  const parsed = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    preserveOrder: true,
    trimValues: false,
  }).parse(xml) as Node[];
  const registry = list(parsed.find((node) => "registry" in node)?.registry);
  const typeSection = list(registry.find((node) => "types" in node)?.types);
  const types = new Map<string, TypeDef>();
  for (const wrapper of elements(typeSection, "type")) {
    const a = attrs(wrapper);
    const body = wrapper.type;
    const name = a["@_name"] ?? childText(body, "name");
    if (!name) continue;
    const raw = text(body);
    const category = a["@_category"] ?? "external";
    types.set(name, {
      name,
      category,
      alias: a["@_alias"],
      requires: a["@_requires"],
      bitvalues: a["@_bitvalues"],
      underlying: childText(body, "type"),
      raw,
      members: elements(body, "member").map((node) => parseMember(node, "member")),
      funcpointer: category === "funcpointer" ? parseFuncpointer(name, raw) : undefined,
    });
  }

  const commandSection = elements(registry, "commands").flatMap((section) =>
    list(section.commands)
  );
  const commands = new Map<string, Command>();
  for (const wrapper of elements(commandSection, "command")) {
    const a = attrs(wrapper);
    if (a["@_alias"]) {
      commands.set(a["@_name"], { name: a["@_name"], alias: a["@_alias"], params: [] });
      continue;
    }
    const body = wrapper.command;
    const proto = elements(body, "proto")[0]?.proto;
    const name = childText(proto, "name");
    if (!name) continue;
    commands.set(name, {
      name,
      result: childText(proto, "type")!,
      params: elements(body, "param").map((node) => parseMember(node, "param")),
    });
  }

  const enumGroups = new Map<string, { type?: string; values: EnumValue[] }>();
  for (const wrapper of elements(registry, "enums")) {
    const a = attrs(wrapper);
    const name = a["@_name"];
    if (!name) continue;
    enumGroups.set(name, {
      type: a["@_type"],
      values: elements(wrapper.enums, "enum").map((node) => enumFromNode(node)),
    });
  }

  const requirements: {
    owner: string;
    types: Set<string>;
    commands: Set<string>;
    enums: EnumValue[];
  }[] = [];
  for (const feature of elements(registry, "feature")) {
    if (attrs(feature)["@_api"] !== "openxr") continue;
    requirements.push(readRequirements(attrs(feature)["@_name"], feature.feature));
  }
  const extensionRoot = list(registry.find((node) => "extensions" in node)?.extensions);
  for (const extension of elements(extensionRoot, "extension")) {
    const extensionAttributes = attrs(extension);
    if ((extensionAttributes["@_supported"] ?? "").split(",").includes("openxr")) {
      requirements.push(
        readRequirements(
          extensionAttributes["@_name"],
          extension.extension,
          extensionAttributes["@_number"],
        ),
      );
    }
  }
  return { types, commands, enumGroups, requirements };
}

function enumFromNode(node: Node, defaultExtnumber?: string): EnumValue {
  const a = attrs(node);
  return {
    name: a["@_name"],
    value: a["@_value"],
    alias: a["@_alias"],
    bitpos: a["@_bitpos"],
    offset: a["@_offset"],
    extnumber: a["@_extnumber"] ?? defaultExtnumber,
    dir: a["@_dir"],
    extends: a["@_extends"],
  };
}

function readRequirements(owner: string, body: unknown, extnumber?: string) {
  const result = {
    owner,
    types: new Set<string>(),
    commands: new Set<string>(),
    enums: [] as EnumValue[],
  };
  for (const require of elements(body, "require")) {
    const a = attrs(require);
    if (a["@_api"] && a["@_api"] !== "openxr") continue;
    for (const item of list(require.require)) {
      const ia = attrs(item);
      if ("type" in item && ia["@_name"]) result.types.add(ia["@_name"]);
      if ("command" in item && ia["@_name"]) result.commands.add(ia["@_name"]);
      if ("enum" in item && ia["@_name"]) result.enums.push(enumFromNode(item, extnumber));
    }
  }
  return result;
}

function parseArgs(args: string[]) {
  let registry: string | undefined;
  let output = "openxr_bindings.ts";
  const extensions: string[] = [];
  let allExtensions = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") continue;
    else if (arg === "--registry") registry = args[++index];
    else if (arg === "--output") output = args[++index];
    else if (arg === "--extension") extensions.push(args[++index]);
    else if (arg === "--all-extensions") allExtensions = true;
    else if (arg === "--help") {
      console.log(
        "deno task bindgen -- [--registry xr.xml] [--output file] [--extension NAME] [--all-extensions]",
      );
      Deno.exit();
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return { registry, output, extensions, allExtensions };
}

function integerValue(raw: string): number | bigint | undefined {
  let value = raw.trim().replace(/[()]/g, "");
  if (/^~0U(?:L)?$/.test(value)) return 0xffffffff;
  if (/^~0ULL$/.test(value)) return 0xffffffffffffffffn;
  value = value.replace(/(?:ULL|UL|LL|U|L)$/i, "");
  if (/^-?(?:0x[0-9a-f]+|\d+)$/i.test(value)) {
    const big = BigInt(value);
    return big > BigInt(Number.MAX_SAFE_INTEGER) || big < BigInt(Number.MIN_SAFE_INTEGER)
      ? big
      : Number(big);
  }
  return undefined;
}

function enumExpression(value: EnumValue, bigintBits: boolean): string | undefined {
  if (value.alias) return value.alias;
  if (value.bitpos) return bigintBits ? `1n << ${value.bitpos}n` : `2 ** ${value.bitpos}`;
  if (value.offset) {
    const ext = Number(value.extnumber);
    const calculated = 1_000_000_000 + (ext - 1) * 1_000 + Number(value.offset);
    return String(value.dir === "-" ? -calculated : calculated);
  }
  if (!value.value) return undefined;
  const parsed = integerValue(value.value);
  if (typeof parsed === "bigint") return `${parsed}n`;
  if (typeof parsed === "number") return String(parsed);
  if (value.value.startsWith('"')) return value.value;
  if (/^XR_MAKE_VERSION\((\d+),\s*(\d+),\s*(\d+)\)$/.test(value.value)) {
    const [, major, minor, patch] = value.value.match(
      /^XR_MAKE_VERSION\((\d+),\s*(\d+),\s*(\d+)\)$/,
    )!;
    return `makeVersion(${major}, ${minor}, ${patch})`;
  }
  return undefined;
}

const PRIMITIVES: Record<string, { ts: string; ffi: string; layout: string }> = {
  void: { ts: "void", ffi: "void", layout: "" },
  int: { ts: "number", ffi: "i32", layout: "i32" },
  char: { ts: "number", ffi: "i8", layout: "i8" },
  int8_t: { ts: "number", ffi: "i8", layout: "i8" },
  uint8_t: { ts: "number", ffi: "u8", layout: "u8" },
  int16_t: { ts: "number", ffi: "i16", layout: "i16" },
  uint16_t: { ts: "number", ffi: "u16", layout: "u16" },
  int32_t: { ts: "number", ffi: "i32", layout: "i32" },
  uint32_t: { ts: "number", ffi: "u32", layout: "u32" },
  int64_t: { ts: "bigint", ffi: "i64", layout: "i64" },
  uint64_t: { ts: "bigint", ffi: "u64", layout: "u64" },
  float: { ts: "number", ffi: "f32", layout: "f32" },
  double: { ts: "number", ffi: "f64", layout: "f64" },
  size_t: { ts: "bigint", ffi: "usize", layout: "u64" },
};

// Platform typedefs used by the OpenGL graphics bindings on 64-bit targets.
const EXTERNAL_NATIVE_TYPES: Record<string, { ts: string; ffi: string; layout: string }> = {
  AIBinder: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  Display: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  wl_display: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  xcb_connection_t: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  HDC: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  HGLRC: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  GLXFBConfig: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  GLXDrawable: { ts: "bigint", ffi: "u64", layout: "u64" },
  GLXContext: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  xcb_glx_fbconfig_t: { ts: "number", ffi: "u32", layout: "u32" },
  xcb_visualid_t: { ts: "number", ffi: "u32", layout: "u32" },
  xcb_glx_drawable_t: { ts: "number", ffi: "u32", layout: "u32" },
  xcb_glx_context_t: { ts: "number", ffi: "u32", layout: "u32" },
  EGLDisplay: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  EGLConfig: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  EGLContext: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  EGLenum: { ts: "number", ffi: "u32", layout: "u32" },
  ID3D11Device: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  ID3D11Texture2D: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  ID3D12CommandQueue: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  ID3D12Device: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  ID3D12Resource: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  IUnknown: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  D3D_FEATURE_LEVEL: { ts: "number", ffi: "i32", layout: "i32" },
  LUID: { ts: "bigint", ffi: "u64", layout: "u64" },
  PFN_vkGetInstanceProcAddr: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  VkAllocationCallbacks: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  VkDeviceCreateInfo: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  VkInstanceCreateInfo: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  VkInstance: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  VkPhysicalDevice: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  VkDevice: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  VkImage: { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" },
  VkImageCreateFlags: { ts: "number", ffi: "u32", layout: "u32" },
  VkImageUsageFlags: { ts: "number", ffi: "u32", layout: "u32" },
  VkComponentSwizzle: { ts: "number", ffi: "i32", layout: "i32" },
  VkFilter: { ts: "number", ffi: "i32", layout: "i32" },
  VkFormat: { ts: "number", ffi: "i32", layout: "i32" },
  VkSamplerAddressMode: { ts: "number", ffi: "i32", layout: "i32" },
  VkSamplerMipmapMode: { ts: "number", ffi: "i32", layout: "i32" },
  MLCoordinateFrameUID: {
    ts: "Array<bigint>",
    ffi: "struct",
    layout: "new SizedArrayType(u64, 2)",
  },
};

function generate(registry: ReturnType<typeof parseRegistry>, selectedOwners: Set<string>) {
  const selectedTypes = new Set<string>();
  const selectedCommands = new Set<string>();
  const extensionEnums: EnumValue[] = [];
  for (const requirement of registry.requirements) {
    if (!selectedOwners.has(requirement.owner)) continue;
    requirement.types.forEach((name) => selectedTypes.add(name));
    requirement.commands.forEach((name) => selectedCommands.add(name));
    extensionEnums.push(...requirement.enums);
  }

  const visitType = (name: string) => {
    if (selectedTypes.has(name)) return;
    selectedTypes.add(name);
    const type = registry.types.get(name);
    if (!type) return;
    if (type.alias) visitType(type.alias);
    if (type.bitvalues) visitType(type.bitvalues);
    if (type.underlying && registry.types.has(type.underlying)) visitType(type.underlying);
    for (const member of type.members) if (registry.types.has(member.type)) visitType(member.type);
  };
  [...selectedTypes].forEach((name) => {
    const type = registry.types.get(name);
    if (!type) return;
    if (type.alias) visitType(type.alias);
    if (type.bitvalues) visitType(type.bitvalues);
    if (type.underlying && registry.types.has(type.underlying)) visitType(type.underlying);
    for (const member of type.members) if (registry.types.has(member.type)) visitType(member.type);
  });
  for (const name of selectedCommands) {
    const command = registry.commands.get(name);
    if (!command) continue;
    if (command.result) visitType(command.result);
    command.params.forEach((param) => visitType(param.type));
  }

  const constantValues = new Map<string, number | bigint>();
  const apiConstants = registry.enumGroups.get("API Constants")?.values ?? [];
  const registryEnumValues = [...registry.enumGroups.values()].flatMap((group) => group.values);
  for (const value of [...registryEnumValues, ...extensionEnums]) {
    if (!value.value) continue;
    const parsed = integerValue(value.value);
    if (parsed !== undefined) constantValues.set(value.name, parsed);
  }
  for (const type of registry.types.values()) {
    if (type.category !== "define") continue;
    const match = type.raw.match(/#define\s+\w+\s+([^\s/]+)/);
    if (!match) continue;
    const parsed = integerValue(match[1]);
    if (parsed !== undefined) constantValues.set(type.name, parsed);
  }
  const arrayLength = (raw: string): number | undefined => {
    if (/^\d+$/.test(raw)) return Number(raw);
    const value = constantValues.get(raw);
    return typeof value === "number" ? value : undefined;
  };

  const resolveType = (
    name: string,
    seen = new Set<string>(),
  ): { ts: string; ffi: string; layout?: string } => {
    if (PRIMITIVES[name]) return PRIMITIVES[name];
    if (EXTERNAL_NATIVE_TYPES[name]) return EXTERNAL_NATIVE_TYPES[name];
    if (seen.has(name)) return { ts: name, ffi: "pointer" };
    seen.add(name);
    const type = registry.types.get(name);
    if (!type) return { ts: "unknown", ffi: "pointer" };
    if (type.alias) return resolveType(type.alias, seen);
    if (type.category === "handle") return { ts: name, ffi: "pointer", layout: "pointer" };
    if (type.category === "enum") return { ts: name, ffi: "i32", layout: "i32" };
    if (type.category === "bitmask") return { ts: name, ffi: "u64", layout: "u64" };
    if (type.category === "struct" || type.category === "union") {
      return { ts: name, ffi: "struct", layout: `${name}Layout` };
    }
    if (type.category === "funcpointer") {
      return { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" };
    }
    if (type.underlying === "XR_DEFINE_ATOM" || type.underlying === "XR_DEFINE_OPAQUE_64") {
      return { ts: "bigint", ffi: "u64", layout: "u64" };
    }
    if (type.underlying) return resolveType(type.underlying, seen);
    return { ts: "Deno.PointerValue", ffi: "pointer", layout: "pointer" };
  };

  const memberTs = (member: Member): string => {
    const pointerTarget = member.type === "void"
      ? "unknown"
      : PRIMITIVES[member.type]?.ts ?? member.type;
    let result = member.pointerDepth
      ? `Deno.PointerValue<${pointerTarget}>`
      : resolveType(member.type).ts;
    for (let index = member.arrays.length - 1; index >= 0; index--) {
      result = `Array<${result}>`;
    }
    return member.optional && member.pointerDepth ? `${result} | null` : result;
  };
  const memberLayout = (member: Member): string | undefined => {
    let result = member.pointerDepth ? "pointer" : resolveType(member.type).layout;
    if (!result) return undefined;
    for (let index = member.arrays.length - 1; index >= 0; index--) {
      const length = arrayLength(member.arrays[index]);
      if (length === undefined) return undefined;
      result = `new SizedArrayType(${result}, ${length})`;
    }
    return result;
  };
  const ffiNativeExpression = (
    name: string,
    seen = new Set<string>(),
  ): string | undefined => {
    if (PRIMITIVES[name]) return JSON.stringify(PRIMITIVES[name].ffi);
    if (name === "MLCoordinateFrameUID") return '{ struct: ["u64", "u64"] }';
    if (EXTERNAL_NATIVE_TYPES[name]) return JSON.stringify(EXTERNAL_NATIVE_TYPES[name].ffi);
    if (seen.has(name)) return undefined;
    seen.add(name);
    const type = registry.types.get(name);
    if (!type) return undefined;
    if (type.alias) return ffiNativeExpression(type.alias, seen);
    if (type.category === "handle" || type.category === "funcpointer") return '"pointer"';
    if (type.category === "external") return '"pointer"';
    if (type.category === "enum") return '"i32"';
    if (type.category === "bitmask") return '"u64"';
    if (type.underlying === "XR_DEFINE_ATOM" || type.underlying === "XR_DEFINE_OPAQUE_64") {
      return '"u64"';
    }
    if (type.underlying) return ffiNativeExpression(type.underlying, seen);
    if (type.category !== "struct") return undefined;

    const fields: string[] = [];
    for (const member of type.members) {
      let field = member.pointerDepth
        ? '"pointer"'
        : ffiNativeExpression(member.type, new Set(seen));
      if (!field) return undefined;
      for (let index = member.arrays.length - 1; index >= 0; index--) {
        const length = arrayLength(member.arrays[index]);
        if (length === undefined) return undefined;
        field = `{ struct: [${Array.from({ length }, () => field).join(", ")}] }`;
      }
      fields.push(field);
    }
    return `{ struct: [${fields.join(", ")}] }`;
  };

  const lines: string[] = [
    "// Generated by bindgen.ts from the Khronos OpenXR registry. Do not edit by hand.",
    'import { createSizedStruct, f32, f64, i8, i16, i32, i64, SizedArrayType, SizedStruct, u8, u16, u32, u64 } from "@denosaurs/byte-type";',
    'import { enumName, OpenXRLoader, pointer } from "./runtime.ts";',
    "",
    "//#region Constants",
    "export const makeVersion = (major: number, minor: number, patch: number): bigint =>",
    "  (BigInt(major) << 48n) | (BigInt(minor) << 32n) | BigInt(patch);",
    "",
  ];

  for (const value of apiConstants) {
    const expression = enumExpression(value, false);
    if (expression) lines.push(`export const ${value.name} = ${expression} as const;`);
  }
  const allEnumValues = [...registryEnumValues, ...extensionEnums];
  const allEnumsByName = new Map(allEnumValues.map((value) => [value.name, value]));
  const emittedStandaloneConstants = new Set(apiConstants.map((value) => value.name));
  const resolveStandaloneExpression = (
    value: EnumValue,
    seen = new Set<string>(),
  ): string | undefined => {
    if (!value.alias) return enumExpression(value, false);
    if (seen.has(value.name)) return undefined;
    seen.add(value.name);
    const target = allEnumsByName.get(value.alias);
    return target ? resolveStandaloneExpression(target, seen) : undefined;
  };
  for (const value of extensionEnums) {
    if (value.extends || emittedStandaloneConstants.has(value.name)) continue;
    const expression = resolveStandaloneExpression(value);
    if (!expression) continue;
    lines.push(`export const ${value.name} = ${expression} as const;`);
    emittedStandaloneConstants.add(value.name);
  }
  const manuallyGeneratedConstants = new Set([
    "XR_CURRENT_API_VERSION",
    "XR_API_VERSION_1_0",
    "XR_API_VERSION_1_1",
    "XR_NULL_HANDLE",
    "XR_NULL_SYSTEM_ID",
    "XR_NULL_PATH",
    "XR_NO_DURATION",
    "XR_INFINITE_DURATION",
    "XR_MIN_HAPTIC_DURATION",
    "XR_FREQUENCY_UNSPECIFIED",
    "XR_MIN_COMPOSITION_LAYERS_SUPPORTED",
    "XR_MAX_EVENT_DATA_SIZE",
  ]);
  for (const name of selectedTypes) {
    const type = registry.types.get(name);
    if (type?.category !== "define") continue;
    if (manuallyGeneratedConstants.has(name)) continue;
    if (lines.some((line) => line.startsWith(`export const ${name} `))) continue;
    const match = type.raw.match(new RegExp(`#define\\s+${name}\\s+([^\\s/]+)`));
    if (!match) continue;
    const token = match[1];
    const parsed = integerValue(token);
    if (parsed !== undefined) {
      const expression = name.startsWith("XR_NULL_")
        ? `${typeof parsed === "bigint" ? parsed : BigInt(parsed)}n`
        : typeof parsed === "bigint"
        ? `${parsed}n`
        : String(parsed);
      lines.push(`export const ${name} = ${expression} as const;`);
      continue;
    }
    const enumTarget = allEnumsByName.get(token);
    if (enumTarget) {
      const expression = resolveStandaloneExpression(enumTarget);
      if (expression) lines.push(`export const ${name} = ${expression} as const;`);
    }
  }
  const currentVersionRaw = registry.types.get("XR_CURRENT_API_VERSION")?.raw ?? "";
  const currentVersionMatch = currentVersionRaw.match(/XR_MAKE_VERSION\((\d+),\s*(\d+),\s*(\d+)\)/);
  const currentPatch = currentVersionMatch?.[3] ?? "0";
  lines.push(
    `export const XR_CURRENT_API_VERSION = makeVersion(1, 1, ${currentPatch});`,
    `export const XR_API_VERSION_1_0 = makeVersion(1, 0, ${currentPatch});`,
    `export const XR_API_VERSION_1_1 = makeVersion(1, 1, ${currentPatch});`,
    "export const XR_NULL_HANDLE: Deno.PointerValue = null;",
    "export const XR_NULL_SYSTEM_ID = 0n;",
    "export const XR_NULL_PATH = 0n;",
    "export const XR_NO_DURATION = 0n;",
    "export const XR_INFINITE_DURATION = 0x7fffffffffffffffn;",
    "export const XR_MIN_HAPTIC_DURATION = -1n;",
    "export const XR_FREQUENCY_UNSPECIFIED = 0;",
    "export const XR_MIN_COMPOSITION_LAYERS_SUPPORTED = 16;",
    "export const XR_VERSION_MAJOR = (version: bigint): number => Number(version >> 48n);",
    "export const XR_VERSION_MINOR = (version: bigint): number => Number((version >> 32n) & 0xffffn);",
    "export const XR_VERSION_PATCH = (version: bigint): number => Number(version & 0xffffffffn);",
    "export const XR_SUCCEEDED = (result: number): boolean => result >= 0;",
    "export const XR_FAILED = (result: number): boolean => result < 0;",
    "export const XR_UNQUALIFIED_SUCCESS = (result: number): boolean => result === 0;",
  );
  lines.push("//#endregion", "", "//#region Types");

  const types = [...selectedTypes].map((name) => registry.types.get(name)).filter((
    x,
  ): x is TypeDef => !!x);
  for (const type of types) {
    if (PRIMITIVES[type.name]) continue;
    if (type.category === "define" || type.category === "include") continue;
    if (
      type.category === "enum" || type.category === "union" ||
      (type.category === "struct" && !type.alias)
    ) {
      continue;
    }
    lines.push(...referenceComment(type.name, {
      category: type.category,
      alias: type.alias,
      underlying: type.underlying,
    }));
    if (type.alias) {
      lines.push(`export type ${type.name} = ${type.alias};`);
    } else if (type.category === "handle") {
      lines.push(`declare const ${type.name}Brand: unique symbol;`);
      lines.push(
        `export type ${type.name} = Deno.PointerValue<{ readonly [${type.name}Brand]: true }>;`,
      );
    } else if (type.category === "basetype") {
      const resolved = resolveType(type.name);
      lines.push(`export type ${type.name} = ${resolved.ts};`);
    } else if (type.category === "bitmask") {
      lines.push(`export type ${type.name} = bigint;`);
    } else if (type.category === "funcpointer") {
      lines.push(`export type ${type.name} = Deno.PointerValue;`);
    } else {
      lines.push(`export type ${type.name} = ${resolveType(type.name).ts};`);
    }
    lines.push("");
  }
  lines.push("//#endregion", "", "//#region Enums");

  const extraByGroup = new Map<string, EnumValue[]>();
  for (const value of extensionEnums) {
    if (!value.extends) continue;
    const values = extraByGroup.get(value.extends) ?? [];
    values.push(value);
    extraByGroup.set(value.extends, values);
  }
  for (const type of types.filter((type) => type.category === "enum")) {
    const group = registry.enumGroups.get(type.name);
    if (!group) continue;
    const bigintBits = group.type === "bitmask";
    const values = [...group.values, ...(extraByGroup.get(type.name) ?? [])];
    const valuesByName = new Map(values.map((value) => [value.name, value]));
    const resolveEnumExpression = (
      value: EnumValue,
      seen = new Set<string>(),
    ): string | undefined => {
      if (!value.alias) return enumExpression(value, bigintBits);
      if (seen.has(value.name)) return undefined;
      seen.add(value.name);
      const target = valuesByName.get(value.alias);
      return target ? resolveEnumExpression(target, seen) : undefined;
    };
    lines.push(...referenceComment(type.name, values));
    lines.push(`export const ${type.name} = {`);
    const emitted = new Set<string>();
    for (const value of values) {
      if (emitted.has(value.name)) continue;
      const expression = resolveEnumExpression(value);
      if (expression) {
        lines.push(`  ${value.name}: ${expression},`);
        emitted.add(value.name);
      }
    }
    lines.push("} as const;");
    lines.push(`export type ${type.name} = number;`, "");
  }
  lines.push(
    "/** Returns the registry name of an XrResult, including unknown runtime values. */",
    "export function resultName(value: XrResult): string {",
    "  return enumName(XrResult, value, `XrResult(${value})`);",
    "}",
    "",
    "/** Optional throwing policy for users of the raw loader API. */",
    'export function checkResult(value: XrResult, operation = "OpenXR call"): XrResult {',
    "  if (XR_FAILED(value)) throw new Error(`${operation} failed with ${resultName(value)}`);",
    "  return value;",
    "}",
    "",
  );
  lines.push("//#endregion", "", "//#region Structs");

  const structs = types.filter((type) => type.category === "struct" && !type.alias);
  const pending = new Map(structs.map((type) => [type.name, type]));
  const emittedLayouts = new Set<string>();
  const unsupportedLayouts = new Set<string>();
  const valueStructDependency = (member: Member): string | undefined => {
    if (member.pointerDepth) return undefined;
    let dependency = registry.types.get(member.type);
    const seen = new Set<string>();
    while (dependency?.alias && !seen.has(dependency.name)) {
      seen.add(dependency.name);
      dependency = registry.types.get(dependency.alias);
    }
    return dependency?.category === "struct" ? dependency.name : undefined;
  };
  while (pending.size) {
    let progressed = false;
    for (const [name, type] of [...pending]) {
      const dependencies = type.members.map(valueStructDependency).filter((value) => value);
      if (dependencies.some((dependency) => pending.has(dependency!))) continue;
      const layouts = type.members.map(memberLayout);
      lines.push(...referenceComment(type.name, type.members));
      lines.push(`export interface ${type.name} {`);
      type.members.forEach((member) => lines.push(`  ${member.name}: ${memberTs(member)};`));
      lines.push("}", "");
      if (
        layouts.some((layout) => layout === undefined) ||
        dependencies.some((dependency) => unsupportedLayouts.has(dependency!))
      ) {
        unsupportedLayouts.add(name);
      } else {
        lines.push(`export const ${name}Layout = createSizedStruct<${name}>({`);
        type.members.forEach((member, index) => lines.push(`  ${member.name}: ${layouts[index]},`));
        const typeMember = type.members.find((member) => member.name === "type" && member.values);
        if (typeMember) {
          lines.push(`}, { type: XrStructureType.${typeMember.values} });`, "");
        } else {
          lines.push("});", "");
        }
        emittedLayouts.add(name);
      }
      pending.delete(name);
      progressed = true;
    }
    if (!progressed) {
      pending.forEach((_, name) => unsupportedLayouts.add(name));
      break;
    }
  }
  if (unsupportedLayouts.size) {
    lines.push(
      `export const unsupportedStructLayouts = ${
        JSON.stringify([...unsupportedLayouts])
      } as const;`,
      "",
    );
  }
  if (emittedLayouts.has("XrEventDataBuffer")) {
    lines.push(
      "export const XR_MAX_EVENT_DATA_SIZE: number = XrEventDataBufferLayout.byteSize;",
      "",
    );
  }
  lines.push("//#endregion", "", "//#region Function pointers");

  for (const type of types.filter((type) => type.category === "funcpointer" && !type.alias)) {
    const definition = type.funcpointer;
    if (!definition?.result) continue;
    const parameters = definition.params.map((param) => {
      if (param.pointerDepth || param.arrays.length) return '"pointer"';
      const expression = ffiNativeExpression(param.type);
      if (!expression) throw new Error(`Unsupported callback parameter ${type.name}.${param.name}`);
      return expression;
    });
    const result = ffiNativeExpression(definition.result);
    if (!result) throw new Error(`Unsupported callback result for ${type.name}`);
    lines.push(...referenceComment(type.name, {
      parameters: definition.params,
      result: definition.result,
    }));
    lines.push(
      `export const ${type.name}Definition = { parameters: [${
        parameters.join(", ")
      }], result: ${result} } as const satisfies Deno.ForeignFunction;`,
      "",
    );
  }
  lines.push("//#endregion", "", "//#region Commands");

  lines.push("export const commandDefinitions = {");
  for (const name of selectedCommands) {
    const command = registry.commands.get(name);
    if (!command) continue;
    const actual = command.alias ? registry.commands.get(command.alias) : command;
    if (!actual?.result) continue;
    const parameters = actual.params.map((param) => {
      if (param.pointerDepth || param.arrays.length) return '"pointer"';
      const expression = ffiNativeExpression(param.type);
      if (!expression) throw new Error(`Unsupported by-value FFI parameter ${name}.${param.name}`);
      return expression;
    });
    const result = ffiNativeExpression(actual.result);
    if (!result) throw new Error(`Unsupported by-value FFI result for ${name}`);
    lines.push(
      ...referenceComment(name, {
        alias: command.alias,
        parameters: actual.params,
        result: actual.result,
      }).map((line) => `  ${line}`),
    );
    lines.push(
      `  ${name}: { parameters: [${parameters.join(", ")}], result: ${result} },`,
    );
  }
  lines.push(
    "} as const;",
    "",
    "export type OpenXRCommandName = keyof typeof commandDefinitions;",
    "",
    "//#endregion",
    "",
    "//#region Type-safe command API",
    "export interface OpenXRCallResult<C extends OpenXRCommandName = OpenXRCommandName> {",
    "  readonly command: C;",
    "  readonly code: XrResult;",
    "}",
    "",
    "export class OpenXRCallError<C extends OpenXRCommandName = OpenXRCommandName> extends Error {",
    "  constructor(readonly call: OpenXRCallResult<C>) {",
    "    super(`${call.command} failed with ${resultName(call.code)}`);",
    '    this.name = "OpenXRCallError";',
    "  }",
    "}",
    "",
    "/** Applies the usual failure policy while retaining the generated command name. */",
    "export function check<C extends OpenXRCommandName>(call: OpenXRCallResult<C>): XrResult {",
    "  if (XR_FAILED(call.code)) throw new OpenXRCallError(call);",
    "  return call.code;",
    "}",
    "",
    "export class OpenXRApi {",
    "  constructor(",
    "    readonly loader: OpenXRLoader<typeof commandDefinitions>,",
    "    readonly instance: XrInstance = null,",
    "  ) {}",
    "",
    "  forInstance(instance: XrInstance): OpenXRApi {",
    '    if (instance === null) throw new TypeError("Cannot bind a null XrInstance");',
    "    return new OpenXRApi(this.loader, instance);",
    "  }",
    "",
  );
  const reservedIdentifiers = new Set([
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "export",
    "extends",
    "finally",
    "for",
    "function",
    "if",
    "import",
    "in",
    "instanceof",
    "let",
    "new",
    "return",
    "super",
    "switch",
    "this",
    "throw",
    "try",
    "typeof",
    "var",
    "void",
    "while",
    "with",
    "yield",
  ]);
  const safeParameterName = (name: string): string =>
    reservedIdentifiers.has(name) ? `${name}_` : name;
  const commandParameterType = (parameter: Member): string => {
    if (parameter.pointerDepth || parameter.arrays.length) {
      const target = parameter.type === "void" ? "unknown" : PRIMITIVES[parameter.type]?.ts ??
        (registry.types.has(parameter.type) ? parameter.type : resolveType(parameter.type).ts);
      return `Deno.PointerValue<${target}>`;
    }
    const type = registry.types.get(parameter.type);
    if (type?.category === "struct" || type?.category === "union") {
      return "Uint8Array<ArrayBuffer>";
    }
    return PRIMITIVES[parameter.type]?.ts ??
      (registry.types.has(parameter.type) ? parameter.type : resolveType(parameter.type).ts);
  };
  const commandResultType = (name: string): string =>
    PRIMITIVES[name]?.ts ?? (registry.types.has(name) ? name : resolveType(name).ts);
  const handleCategory = (name: string): string | undefined => {
    let type = registry.types.get(name);
    const seen = new Set<string>();
    while (type?.alias && !seen.has(type.name)) {
      seen.add(type.name);
      type = registry.types.get(type.alias);
    }
    return type?.category;
  };
  for (const name of selectedCommands) {
    const command = registry.commands.get(name);
    if (!command) continue;
    const actual = command.alias ? registry.commands.get(command.alias) : command;
    if (!actual?.result) continue;
    const parameters = actual.params.map((parameter) => ({
      ...parameter,
      safeName: safeParameterName(parameter.name),
    }));
    const first = parameters[0];
    const firstIsHandle = first && !first.pointerDepth && handleCategory(first.type) === "handle";
    const dispatch = first?.type === "XrInstance" && !first.pointerDepth
      ? first.safeName
      : firstIsHandle
      ? "this.instance"
      : "null";
    lines.push(
      `  /** [OpenXR reference](https://registry.khronos.org/OpenXR/specs/1.1/man/html/${name}.html) */`,
      `  ${name}(${
        parameters.map((parameter) => `${parameter.safeName}: ${commandParameterType(parameter)}`)
          .join(", ")
      }): OpenXRCallResult<${JSON.stringify(name)}> {`,
    );
    if (firstIsHandle && first.type !== "XrInstance") {
      lines.push(
        `    if (this.instance === null) throw new Error("${name} requires OpenXRApi.forInstance(instance)");`,
      );
    }
    const callArguments = `(${JSON.stringify(name)}, ${dispatch}${
      parameters.length ? `, ${parameters.map((parameter) => parameter.safeName).join(", ")}` : ""
    })`;
    lines.push(
      `    return { command: ${JSON.stringify(name)}, code: this.loader.call${callArguments} };`,
      "  }",
      "",
    );
    if (ASYNC_COMMANDS.has(name)) {
      lines.push(
        `  /** \`${name}\` on a Deno blocking thread. Keep the pointed-to buffers referenced until it resolves. */`,
        `  async ${name}Async(${
          parameters.map((parameter) => `${parameter.safeName}: ${commandParameterType(parameter)}`)
            .join(", ")
        }): Promise<OpenXRCallResult<${JSON.stringify(name)}>> {`,
        `    if (this.instance === null) throw new Error("${name} requires OpenXRApi.forInstance(instance)");`,
        `    return { command: ${
          JSON.stringify(name)
        }, code: await this.loader.callAsync${callArguments} };`,
        "  }",
        "",
      );
    }
  }
  lines.push(
    "}",
    "//#endregion",
    "",
    "//#region Generation metadata",
  );
  lines.push(
    `export const generatedExtensions = ${
      JSON.stringify(
        [...selectedOwners].filter((name) =>
          name.startsWith("XR_") && !name.startsWith("XR_VERSION_")
        ),
      )
    } as const;`,
    "//#endregion",
  );
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  const options = parseArgs(Deno.args);
  const registryPath = options.registry ?? DEFAULT_REGISTRY;
  const registry = parseRegistry(await Deno.readTextFile(registryPath));
  const owners = new Set(
    registry.requirements.filter((item) => item.owner.startsWith("XR_VERSION_")).map((item) =>
      item.owner
    ),
  );
  for (const extension of options.extensions) owners.add(extension);
  if (options.allExtensions || options.extensions.length === 0) {
    registry.requirements.filter((item) => !item.owner.startsWith("XR_VERSION_")).forEach((item) =>
      owners.add(item.owner)
    );
  }
  const knownOwners = new Set(registry.requirements.map((item) => item.owner));
  const unknown = [...owners].filter((name) => !knownOwners.has(name));
  if (unknown.length) throw new Error(`Unknown OpenXR feature/extension: ${unknown.join(", ")}`);
  await Deno.writeTextFile(options.output, generate(registry, owners));
  const formatted = await new Deno.Command(Deno.execPath(), {
    args: ["fmt", options.output],
    stdout: "null",
    stderr: "piped",
  }).output();
  if (!formatted.success) {
    console.warn(new TextDecoder().decode(formatted.stderr));
  }
  console.log(`Generated ${options.output} from ${options.registry ?? "registry/xr.xml"}`);
}

export { generate, parseRegistry };
