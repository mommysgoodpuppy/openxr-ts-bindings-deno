import * as OpenXR from "../mod.ts";

const loaderPath = new URL("../openxr_loader.dll", import.meta.url);
const loader = new OpenXR.OpenXRLoader(OpenXR.commandDefinitions, loaderPath);

function enumerateExtensions(): string[] {
  const count = new Uint32Array(1);
  OpenXR.checkResult(
    loader.call(
      "xrEnumerateInstanceExtensionProperties",
      null,
      null,
      0,
      OpenXR.pointerOf(count),
      null,
    ),
    "xrEnumerateInstanceExtensionProperties(count)",
  );
  if (count[0] === 0) return [];
  const buffer = OpenXR.createStructArrayBuffer(OpenXR.XrExtensionPropertiesLayout, count[0]);
  OpenXR.checkResult(
    loader.call(
      "xrEnumerateInstanceExtensionProperties",
      null,
      null,
      count[0],
      OpenXR.pointerOf(count),
      buffer.pointer,
    ),
    "xrEnumerateInstanceExtensionProperties(data)",
  );
  return buffer.read().map((property) =>
    `${OpenXR.decodeCString(property.extensionName)}@${property.extensionVersion}`
  );
}

function enumerateLayers(): string[] {
  const count = new Uint32Array(1);
  OpenXR.checkResult(
    loader.call("xrEnumerateApiLayerProperties", null, 0, OpenXR.pointerOf(count), null),
    "xrEnumerateApiLayerProperties(count)",
  );
  if (count[0] === 0) return [];
  const buffer = OpenXR.createStructArrayBuffer(OpenXR.XrApiLayerPropertiesLayout, count[0]);
  OpenXR.checkResult(
    loader.call(
      "xrEnumerateApiLayerProperties",
      null,
      count[0],
      OpenXR.pointerOf(count),
      buffer.pointer,
    ),
    "xrEnumerateApiLayerProperties(data)",
  );
  return buffer.read().map((property) => OpenXR.decodeCString(property.layerName));
}

function tryCreateInstance(
  apiVersion: bigint,
  enabledExtensions: readonly string[],
): { result: number; instance: Deno.PointerValue } {
  // Keep this owner alive until xrCreateInstance returns: it owns both the C
  // strings and the pointer array referenced by XrInstanceCreateInfo.
  const extensionNames = new OpenXR.CStringArray(enabledExtensions);
  const createInfo = OpenXR.createStructBuffer(OpenXR.XrInstanceCreateInfoLayout, {
    type: OpenXR.XrStructureType.XR_TYPE_INSTANCE_CREATE_INFO,
    next: null,
    createFlags: 0n,
    applicationInfo: {
      applicationName: OpenXR.fixedCString(
        "OpenXR Deno headless probe",
        OpenXR.XR_MAX_APPLICATION_NAME_SIZE,
      ),
      applicationVersion: 1,
      engineName: OpenXR.fixedCString("openxr-ts-bindings-deno", OpenXR.XR_MAX_ENGINE_NAME_SIZE),
      engineVersion: 1,
      apiVersion,
    },
    enabledApiLayerCount: 0,
    enabledApiLayerNames: null,
    enabledExtensionCount: enabledExtensions.length,
    enabledExtensionNames: extensionNames.pointer,
  });
  const instanceOutput = new BigUint64Array(1);
  const result = loader.call(
    "xrCreateInstance",
    null,
    createInfo.pointer,
    OpenXR.pointerOf(instanceOutput),
  );
  return {
    result,
    instance: instanceOutput[0] === 0n ? null : Deno.UnsafePointer.create(instanceOutput[0]),
  };
}

let instance: Deno.PointerValue = null;
let session: Deno.PointerValue = null;
try {
  const extensions = enumerateExtensions();
  const layers = enumerateLayers();
  console.log(`Loader extensions (${extensions.length}):`, extensions);
  console.log(`API layers (${layers.length}):`, layers);

  const advertisedExtensionNames = new Set(extensions.map((value) => value.split("@", 1)[0]));
  const enabledExtensions = advertisedExtensionNames.has("XR_MND_headless")
    ? ["XR_MND_headless"]
    : [];
  console.log("Enabled extensions:", enabledExtensions);

  // A 1.0 runtime must reject a 1.1 application version. Keep the generated
  // registry patch first, then try the oldest legal 1.0 version for strict runtimes.
  const apiVersions = [
    ...new Set([
      OpenXR.XR_CURRENT_API_VERSION,
      OpenXR.XR_API_VERSION_1_0,
      OpenXR.makeVersion(1, 0, 0),
    ]),
  ];
  let createResult: number = OpenXR.XrResult.XR_ERROR_API_VERSION_UNSUPPORTED;
  for (const apiVersion of apiVersions) {
    const attempt = tryCreateInstance(apiVersion, enabledExtensions);
    createResult = attempt.result;
    console.log(
      `xrCreateInstance(apiVersion=${apiVersion}): ${OpenXR.resultName(createResult)}`,
    );
    if (!OpenXR.XR_FAILED(createResult)) {
      instance = attempt.instance;
      break;
    }
    if (createResult !== OpenXR.XrResult.XR_ERROR_API_VERSION_UNSUPPORTED) break;
  }
  OpenXR.checkResult(createResult, "xrCreateInstance");
  if (instance === null) throw new Error("xrCreateInstance returned a null instance");

  const properties = OpenXR.createStructBuffer(OpenXR.XrInstancePropertiesLayout, {
    type: OpenXR.XrStructureType.XR_TYPE_INSTANCE_PROPERTIES,
    next: null,
    runtimeVersion: 0n,
    runtimeName: new Array(128).fill(0),
  });
  OpenXR.checkResult(
    loader.call("xrGetInstanceProperties", instance, instance, properties.pointer),
    "xrGetInstanceProperties",
  );
  const runtime = properties.read();
  console.log(`Runtime: ${OpenXR.decodeCString(runtime.runtimeName)} (${runtime.runtimeVersion})`);

  const systemInfo = OpenXR.createStructBuffer(OpenXR.XrSystemGetInfoLayout, {
    type: OpenXR.XrStructureType.XR_TYPE_SYSTEM_GET_INFO,
    next: null,
    formFactor: OpenXR.XrFormFactor.XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY,
  });
  const systemId = new BigUint64Array(1);
  const systemResult = loader.call(
    "xrGetSystem",
    instance,
    instance,
    systemInfo.pointer,
    OpenXR.pointerOf(systemId),
  );
  console.log(
    `HMD system query: ${OpenXR.resultName(systemResult)}; systemId=${systemId[0]}`,
  );
  if (!OpenXR.XR_FAILED(systemResult)) {
    const sessionInfo = OpenXR.createStructBuffer(OpenXR.XrSessionCreateInfoLayout, {
      type: OpenXR.XrStructureType.XR_TYPE_SESSION_CREATE_INFO,
      next: null,
      createFlags: 0n,
      systemId: systemId[0],
    });
    const sessionOutput = new BigUint64Array(1);
    OpenXR.checkResult(
      loader.call(
        "xrCreateSession",
        instance,
        instance,
        sessionInfo.pointer,
        OpenXR.pointerOf(sessionOutput),
      ),
      "xrCreateSession(headless)",
    );
    session = sessionOutput[0] === 0n ? null : Deno.UnsafePointer.create(sessionOutput[0]);
    if (session === null) throw new Error("xrCreateSession returned a null session");
    console.log("Headless session: XR_SUCCESS");
  }
} finally {
  if (session !== null && instance !== null) {
    const result = loader.call("xrDestroySession", instance, session);
    console.log(`Destroy session: ${OpenXR.resultName(result)}`);
  }
  if (instance !== null) {
    const result = loader.call("xrDestroyInstance", instance, instance);
    console.log(`Destroy instance: ${OpenXR.resultName(result)}`);
  }
  loader.close();
}
