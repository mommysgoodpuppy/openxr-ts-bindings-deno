import { assertEquals, assertThrows } from "@std/assert";
import { SizedArrayType } from "@denosaurs/byte-type";
import * as OpenXR from "../mod.ts";
import {
  createStructArrayBuffer,
  createStructBuffer,
  cString,
  CStringArray,
  decodeCString,
  defaultOpenXRLoaderPath,
  fixedCString,
  makeVersion,
  XR_MAX_EXTENSION_NAME_SIZE,
  XR_VERSION_MAJOR,
  XR_VERSION_MINOR,
  XR_VERSION_PATCH,
  XrApplicationInfoLayout,
  XrEventDataBufferLayout,
  XrExtensionPropertiesLayout,
  XrGraphicsBindingOpenGLXcbKHRLayout,
  XrGraphicsBindingOpenGLXlibKHRLayout,
  XrInstanceCreateInfoLayout,
  XrSpaceLocationLayout,
  XrStructureType,
  XrViewConfigurationViewLayout,
} from "../mod.ts";

declare const TestHandleBrand: unique symbol;
type TestHandle = Deno.PointerValue<{ readonly [TestHandleBrand]: true }>;

Deno.test("OpenXR namespace facade exposes generated and runtime helpers", () => {
  assertEquals(
    OpenXR.enumName(OpenXR.XrSessionState, OpenXR.XrSessionState.XR_SESSION_STATE_READY),
    "XR_SESSION_STATE_READY",
  );
  assertEquals(
    OpenXR.resultName(OpenXR.XrResult.XR_ERROR_RUNTIME_FAILURE),
    "XR_ERROR_RUNTIME_FAILURE",
  );
  assertEquals(OpenXR.resultName(-123456), "XrResult(-123456)");
  assertEquals(OpenXR.checkResult(OpenXR.XrResult.XR_SUCCESS), OpenXR.XrResult.XR_SUCCESS);
  assertThrows(
    () => OpenXR.checkResult(OpenXR.XrResult.XR_ERROR_RUNTIME_FAILURE, "xrTest"),
    Error,
    "xrTest failed with XR_ERROR_RUNTIME_FAILURE",
  );
});

Deno.test("known OpenXR x64 ABI layouts match the C headers", () => {
  assertEquals(XrApplicationInfoLayout.byteSize, 272);
  assertEquals(XrInstanceCreateInfoLayout.byteSize, 328);
  assertEquals(XrEventDataBufferLayout.byteSize, 4016);
  assertEquals(XrGraphicsBindingOpenGLXlibKHRLayout.byteSize, 56);
  assertEquals(XrGraphicsBindingOpenGLXcbKHRLayout.byteSize, 48);
  const offsets = XrInstanceCreateInfoLayout.getFieldOffsets();
  assertEquals(offsets.type, 0);
  assertEquals(offsets.next, 8);
  assertEquals(offsets.createFlags, 16);
  assertEquals(offsets.applicationInfo, 24);
  assertEquals(offsets["applicationInfo.apiVersion"], 288);
  assertEquals(offsets.enabledApiLayerCount, 296);
  assertEquals(offsets.enabledApiLayerNames, 304);
  assertEquals(offsets.enabledExtensionCount, 312);
  assertEquals(offsets.enabledExtensionNames, 320);
});

Deno.test("struct initialization and reset preserve defaults over zero-filled output fields", () => {
  const location = createStructBuffer(XrSpaceLocationLayout);
  location.bytes.fill(0xff);
  location.reset();
  assertEquals(location.read(), {
    type: XrStructureType.XR_TYPE_SPACE_LOCATION,
    next: null,
    locationFlags: 0n,
    pose: {
      orientation: { x: 0, y: 0, z: 0, w: 0 },
      position: { x: 0, y: 0, z: 0 },
    },
  });
});

Deno.test("generated struct arrays initialize every element header", () => {
  const views = createStructArrayBuffer(XrViewConfigurationViewLayout, 2);
  assertEquals(views.read().map(({ type, next }) => ({ type, next })), [
    { type: XrStructureType.XR_TYPE_VIEW_CONFIGURATION_VIEW, next: null },
    { type: XrStructureType.XR_TYPE_VIEW_CONFIGURATION_VIEW, next: null },
  ]);
});

Deno.test("pointer outputs preserve opaque handle brands and null state", () => {
  const [location, output] = createStructBuffer(XrSpaceLocationLayout).withOutput<TestHandle>();
  const pointer: Deno.PointerValue<TestHandle> = output.pointer;
  if (pointer === null) throw new Error("output storage unexpectedly has no address");
  assertEquals(location.read().type, XrStructureType.XR_TYPE_SPACE_LOCATION);
  assertEquals(output.read(), null);
});

Deno.test("version and C string helpers retain native-ready storage", () => {
  const version = makeVersion(1, 2, 345);
  assertEquals(XR_VERSION_MAJOR(version), 1);
  assertEquals(XR_VERSION_MINOR(version), 2);
  assertEquals(XR_VERSION_PATCH(version), 345);
  assertEquals(decodeCString(cString("PetPlay")), "PetPlay");
  assertEquals(fixedCString("XR", 5), [88, 82, 0, 0, 0]);
  assertThrows(() => fixedCString("too long", 3), RangeError);

  const strings = new CStringArray(["XR_KHR_opengl_enable"]);
  assertEquals(strings.strings.length, 1);
  assertEquals(strings.addresses.length, 1);
});

Deno.test("byte-type advances across arrays of generated OpenXR structs", () => {
  const layout = new SizedArrayType(XrExtensionPropertiesLayout, 2);
  const values = [
    {
      type: XrStructureType.XR_TYPE_EXTENSION_PROPERTIES,
      next: null,
      extensionName: fixedCString("XR_TEST_one", XR_MAX_EXTENSION_NAME_SIZE),
      extensionVersion: 11,
    },
    {
      type: XrStructureType.XR_TYPE_EXTENSION_PROPERTIES,
      next: null,
      extensionName: fixedCString("XR_TEST_two", XR_MAX_EXTENSION_NAME_SIZE),
      extensionVersion: 22,
    },
  ];

  const decoded = createStructBuffer(layout, values).read();
  assertEquals(decoded.map((value) => decodeCString(value.extensionName)), [
    "XR_TEST_one",
    "XR_TEST_two",
  ]);
  assertEquals(decoded.map((value) => value.extensionVersion), [11, 22]);
});

Deno.test("loader names are platform-correct", () => {
  assertEquals(defaultOpenXRLoaderPath("windows"), "openxr_loader.dll");
  assertEquals(defaultOpenXRLoaderPath("linux"), "libopenxr_loader.so.1");
  assertEquals(defaultOpenXRLoaderPath("darwin"), "libopenxr_loader.dylib");
});

Deno.test("a runtime library that is none is refused, not called", () => {
  assertThrows(() =>
    new OpenXR.OpenXRLoader(OpenXR.commandDefinitions, "libc.so.6", { runtime: true })
  );
});
