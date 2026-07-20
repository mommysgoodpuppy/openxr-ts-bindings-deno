import * as OpenXR from "../mod.ts";

const extensions = new OpenXR.CStringArray(["XR_KHR_opengl_enable"]);
const [createInfo, instanceOutput] = OpenXR.createStructBuffer(
  OpenXR.XrInstanceCreateInfoLayout,
  {
    applicationInfo: {
      applicationName: OpenXR.fixedCString("PetPlay", OpenXR.XR_MAX_APPLICATION_NAME_SIZE),
      applicationVersion: 1,
      engineName: OpenXR.fixedCString("PetPlay", OpenXR.XR_MAX_ENGINE_NAME_SIZE),
      engineVersion: 1,
      apiVersion: OpenXR.XR_CURRENT_API_VERSION,
    },
    enabledExtensionCount: extensions.strings.length,
    enabledExtensionNames: extensions.pointer,
  },
).withOutput<OpenXR.XrInstance>();
const loader = new OpenXR.OpenXRLoader(OpenXR.commandDefinitions);
const api = new OpenXR.OpenXRApi(loader);
let instance: OpenXR.XrInstance = null;

try {
  OpenXR.check(api.xrCreateInstance(createInfo.pointer, instanceOutput.pointer));
  instance = instanceOutput.read();
  if (instance === null) throw new Error("xrCreateInstance returned a null handle");
  console.log(`Created XrInstance 0x${Deno.UnsafePointer.value(instance).toString(16)}`);
} finally {
  try {
    if (instance !== null) OpenXR.check(api.forInstance(instance).xrDestroyInstance(instance));
  } finally {
    loader.close();
  }
}
