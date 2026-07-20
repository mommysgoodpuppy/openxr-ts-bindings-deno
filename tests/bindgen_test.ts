import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { generate, parseRegistry } from "../bindgen.ts";

const REGISTRY = "research/OpenXR-SDK/specification/registry/xr.xml";

Deno.test("registry parser finds core and extension commands", async () => {
  const registry = parseRegistry(await Deno.readTextFile(REGISTRY));
  assert(registry.commands.has("xrCreateInstance"));
  assert(registry.commands.has("xrGetOpenGLGraphicsRequirementsKHR"));
  assert(registry.types.has("XrCompositionLayerCylinderKHR"));
  assert(registry.requirements.some((item) => item.owner === "XR_VERSION_1_0"));
  assert(registry.requirements.some((item) => item.owner === "XR_KHR_opengl_enable"));
});

Deno.test("all registered extensions generate without duplicate alias declarations", async () => {
  const registry = parseRegistry(await Deno.readTextFile(REGISTRY));
  const selectedOwners = new Set(registry.requirements.map((requirement) => requirement.owner));
  const generated = generate(
    registry,
    selectedOwners,
  );
  assertEquals((generated.match(/export type XrGraphicsBindingVulkan2KHR =/g) ?? []).length, 1);
  assertEquals((generated.match(/interface XrGraphicsBindingVulkan2KHR/g) ?? []).length, 0);
  assert(!generated.includes("readonly readonly"));
  assert(!generated.includes("NaN"));
  assert(!generated.includes("unsupportedStructLayouts"));
  assertStringIncludes(
    generated,
    'export const XR_KHR_OPENGL_ENABLE_EXTENSION_NAME = "XR_KHR_opengl_enable"',
  );
  assertStringIncludes(generated, "export const XR_FACE_TRACKING_VISEME_COUNT_META = 15");
  assertStringIncludes(generated, "export const XR_HAND_JOINT_COUNT_EXT = 26");
  assertStringIncludes(generated, "XR_VIEW_STATE_ORIENTATION_VALID_BIT: 1n << 0n");
  assertStringIncludes(generated, "XR_SPACE_LOCATION_POSITION_TRACKED_BIT: 1n << 3n");
  assertStringIncludes(generated, "export const XR_NULL_RENDER_MODEL_KEY_FB = 0n");
  assertStringIncludes(
    generated,
    "export const PFN_xrDebugUtilsMessengerCallbackEXTDefinition = {",
  );
  assert(!generated.includes("type PFN_xrDebugUtilsMessengerCallbackEXT = unknown"));
  assertStringIncludes(generated, "export class OpenXRApi {");
  assertStringIncludes(
    generated,
    "}, { type: XrStructureType.XR_TYPE_SPACE_LOCATION });",
  );
  assert(!generated.includes("export function createXrSpaceLocation("));
  assertStringIncludes(
    generated,
    'xrCreateInstance(createInfo: Deno.PointerValue<XrInstanceCreateInfo>, instance: Deno.PointerValue<XrInstance>): OpenXRCallResult<"xrCreateInstance">',
  );
  assertStringIncludes(
    generated,
    'xrWaitFrame(session: XrSession, frameWaitInfo: Deno.PointerValue<XrFrameWaitInfo>, frameState: Deno.PointerValue<XrFrameState>): OpenXRCallResult<"xrWaitFrame">',
  );
  assertStringIncludes(generated, "export function check<C extends OpenXRCommandName>");
  assertStringIncludes(generated, "export function resultName(value: XrResult): string");
  assertStringIncludes(generated, "export function checkResult(");
  assertStringIncludes(
    generated,
    'return { command: "xrCreateInstance", code: this.loader.call("xrCreateInstance"',
  );
  const vectorInterface = generated.indexOf("export interface XrVector2f {");
  const vectorLayout = generated.indexOf("export const XrVector2fLayout =", vectorInterface);
  assert(vectorInterface >= 0 && vectorLayout > vectorInterface);
  assert(vectorLayout - vectorInterface < 500);
  assertStringIncludes(
    generated.slice(Math.max(0, vectorInterface - 500), vectorInterface),
    "Reference: https://registry.khronos.org/OpenXR/specs/1.1/man/html/XrVector2f.html",
  );

  const requiredCommands = new Set(
    registry.requirements.flatMap((requirement) => [...requirement.commands]),
  );
  for (const command of requiredCommands) {
    assertStringIncludes(generated, `  ${command}: {`);
  }

  const primitiveTypes = new Set([
    "void",
    "char",
    "int",
    "float",
    "double",
    "int8_t",
    "uint8_t",
    "int16_t",
    "uint16_t",
    "int32_t",
    "uint32_t",
    "int64_t",
    "uint64_t",
    "size_t",
  ]);
  const requiredTypes = new Set(
    registry.requirements.flatMap((requirement) => [...requirement.types]),
  );
  for (const name of requiredTypes) {
    if (primitiveTypes.has(name)) continue;
    const type = registry.types.get(name);
    if (!type || type.category === "define" || type.category === "include") continue;
    if (type.category === "struct" && !type.alias) {
      assertStringIncludes(generated, `export interface ${name} {`);
      assertStringIncludes(generated, `export const ${name}Layout =`);
    } else if (type.category === "enum") {
      assertStringIncludes(generated, `export const ${name} = {`);
    } else {
      assertStringIncludes(generated, `export type ${name} =`);
    }
  }

  const standaloneConstants = new Set(
    registry.requirements.flatMap((requirement) => requirement.enums)
      .filter((value) => !value.extends)
      .map((value) => value.name),
  );
  for (const name of standaloneConstants) {
    assertStringIncludes(generated, `export const ${name} =`);
  }

  const expectedExtensions =
    registry.requirements.filter((requirement) => !requirement.owner.startsWith("XR_VERSION_"))
      .length;
  const extensionList = generated.match(/export const generatedExtensions = (\[[^;]+\])/s);
  assert(extensionList);
  assertEquals(JSON.parse(extensionList[1]).length, expectedExtensions);
});

Deno.test("generation follows feature selection", async () => {
  const registry = parseRegistry(await Deno.readTextFile(REGISTRY));
  const core = generate(registry, new Set(["XR_VERSION_1_0", "XR_VERSION_1_1"]));
  assertStringIncludes(core, "xrCreateInstance:");
  assert(!core.includes("xrGetOpenGLGraphicsRequirementsKHR:"));

  const withOpenGl = generate(
    registry,
    new Set(["XR_VERSION_1_0", "XR_VERSION_1_1", "XR_KHR_opengl_enable"]),
  );
  assertStringIncludes(withOpenGl, "xrGetOpenGLGraphicsRequirementsKHR:");
  assertStringIncludes(withOpenGl, "interface XrGraphicsBindingOpenGLWaylandKHR");
  assertEquals((withOpenGl.match(/xrCreateInstance:/g) ?? []).length, 1);
});
