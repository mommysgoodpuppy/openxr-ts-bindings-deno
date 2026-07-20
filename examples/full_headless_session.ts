/**
 * A deliberately low-level OpenXR session lifecycle example.
 *
 * This avoids a user-facing convenience layer so repeated allocation, initialization,
 * enumeration, dispatch, and lifetime patterns remain visible for ergonomics review.
 */

import * as OpenXR from "../mod.ts";

const loaderPath = new URL("../openxr_loader.dll", import.meta.url);
const loader = new OpenXR.OpenXRLoader(OpenXR.commandDefinitions, loaderPath);
let api = new OpenXR.OpenXRApi(loader);

function enumerateExtensions(): Map<string, number> {
  const count = new Uint32Array(1);
  OpenXR.check(
    api.xrEnumerateInstanceExtensionProperties(null, 0, OpenXR.pointerOf(count), null),
  );

  const properties = OpenXR.createStructArrayBuffer(OpenXR.XrExtensionPropertiesLayout, count[0]);
  OpenXR.check(
    api.xrEnumerateInstanceExtensionProperties(
      null,
      count[0],
      OpenXR.pointerOf(count),
      properties.pointer,
    ),
  );
  return new Map(
    properties.read().map((property) => [
      OpenXR.decodeCString(property.extensionName),
      property.extensionVersion,
    ]),
  );
}

function createInstance(enabledExtensions: readonly string[]): NonNullable<OpenXR.XrInstance> {
  const extensionNames = new OpenXR.CStringArray(enabledExtensions);
  const apiVersions = [
    ...new Set([
      OpenXR.XR_CURRENT_API_VERSION,
      OpenXR.XR_API_VERSION_1_0,
      OpenXR.makeVersion(1, 0, 0),
    ]),
  ];
  let lastResult: OpenXR.OpenXRCallResult<"xrCreateInstance"> = {
    command: "xrCreateInstance",
    code: OpenXR.XrResult.XR_ERROR_API_VERSION_UNSUPPORTED,
  };

  for (const apiVersion of apiVersions) {
    const [createInfo, output] = OpenXR.createStructBuffer(OpenXR.XrInstanceCreateInfoLayout, {
      createFlags: 0n,
      applicationInfo: {
        applicationName: OpenXR.fixedCString(
          "OpenXR Deno full headless example",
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
    }).withOutput<OpenXR.XrInstance>();
    lastResult = api.xrCreateInstance(createInfo.pointer, output.pointer);
    console.log(`xrCreateInstance(${apiVersion}): ${OpenXR.resultName(lastResult.code)}`);
    if (!OpenXR.XR_FAILED(lastResult.code)) {
      const instance = output.read();
      if (instance === null) throw new Error("xrCreateInstance returned a null handle");
      return instance;
    }
    if (lastResult.code !== OpenXR.XrResult.XR_ERROR_API_VERSION_UNSUPPORTED) break;
  }

  OpenXR.check(lastResult);
  throw new Error("unreachable");
}

const identityPose = {
  orientation: { x: 0, y: 0, z: 0, w: 1 },
  position: { x: 0, y: 0, z: 0 },
};

let instance: OpenXR.XrInstance = null;
let session: OpenXR.XrSession = null;
let referenceSpace: OpenXR.XrSpace = null;
let sessionRunning = false;

try {
  const extensions = enumerateExtensions();
  const enabledExtensions = extensions.has("XR_MND_headless") ? ["XR_MND_headless"] : [];
  console.log(`Extensions: ${extensions.size}; enabling:`, enabledExtensions);
  instance = createInstance(enabledExtensions);
  api = api.forInstance(instance);

  const instanceProperties = OpenXR.createStructBuffer(OpenXR.XrInstancePropertiesLayout);
  OpenXR.check(
    api.xrGetInstanceProperties(instance, instanceProperties.pointer),
  );
  console.log("Runtime:", OpenXR.decodeCString(instanceProperties.read().runtimeName));

  const systemInfo = OpenXR.createStructBuffer(OpenXR.XrSystemGetInfoLayout, {
    formFactor: OpenXR.XrFormFactor.XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY,
  });
  const systemIdOutput = new BigUint64Array(1);
  OpenXR.check(
    api.xrGetSystem(instance, systemInfo.pointer, OpenXR.pointerOf(systemIdOutput)),
  );
  const systemId = systemIdOutput[0];

  const viewTypeCount = new Uint32Array(1);
  OpenXR.check(
    api.xrEnumerateViewConfigurations(
      instance,
      systemId,
      0,
      OpenXR.pointerOf(viewTypeCount),
      null,
    ),
  );
  const viewTypes = new Int32Array(viewTypeCount[0]);
  OpenXR.check(
    api.xrEnumerateViewConfigurations(
      instance,
      systemId,
      viewTypes.length,
      OpenXR.pointerOf(viewTypeCount),
      OpenXR.pointerOf(viewTypes),
    ),
  );
  console.log(
    "View configurations:",
    [...viewTypes].map((value) => OpenXR.enumName(OpenXR.XrViewConfigurationType, value)),
  );
  const viewConfigurationType = viewTypes.includes(
      OpenXR.XrViewConfigurationType.XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO,
    )
    ? OpenXR.XrViewConfigurationType.XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO
    : viewTypes[0];

  const viewProperties = OpenXR.createStructBuffer(OpenXR.XrViewConfigurationPropertiesLayout);
  OpenXR.check(
    api.xrGetViewConfigurationProperties(
      instance,
      systemId,
      viewConfigurationType,
      viewProperties.pointer,
    ),
  );

  const viewCount = new Uint32Array(1);
  OpenXR.check(
    api.xrEnumerateViewConfigurationViews(
      instance,
      systemId,
      viewConfigurationType,
      0,
      OpenXR.pointerOf(viewCount),
      null,
    ),
  );
  const views = OpenXR.createStructArrayBuffer(OpenXR.XrViewConfigurationViewLayout, viewCount[0]);
  OpenXR.check(
    api.xrEnumerateViewConfigurationViews(
      instance,
      systemId,
      viewConfigurationType,
      viewCount[0],
      OpenXR.pointerOf(viewCount),
      views.pointer,
    ),
  );
  console.log("View recommendations:", views.read());

  const blendModeCount = new Uint32Array(1);
  OpenXR.check(
    api.xrEnumerateEnvironmentBlendModes(
      instance,
      systemId,
      viewConfigurationType,
      0,
      OpenXR.pointerOf(blendModeCount),
      null,
    ),
  );
  const blendModes = new Int32Array(blendModeCount[0]);
  OpenXR.check(
    api.xrEnumerateEnvironmentBlendModes(
      instance,
      systemId,
      viewConfigurationType,
      blendModes.length,
      OpenXR.pointerOf(blendModeCount),
      OpenXR.pointerOf(blendModes),
    ),
  );
  const environmentBlendMode = blendModes[0] ??
    OpenXR.XrEnvironmentBlendMode.XR_ENVIRONMENT_BLEND_MODE_OPAQUE;
  console.log(
    "Blend modes:",
    [...blendModes].map((value) => OpenXR.enumName(OpenXR.XrEnvironmentBlendMode, value)),
  );

  const [sessionInfo, sessionOutput] = OpenXR.createStructBuffer(OpenXR.XrSessionCreateInfoLayout, {
    systemId,
  }).withOutput<OpenXR.XrSession>();
  OpenXR.check(
    api.xrCreateSession(
      instance,
      sessionInfo.pointer,
      sessionOutput.pointer,
    ),
  );
  session = sessionOutput.read();
  if (session === null) throw new Error("xrCreateSession returned a null handle");

  const referenceSpaceCount = new Uint32Array(1);
  OpenXR.check(
    api.xrEnumerateReferenceSpaces(
      session,
      0,
      OpenXR.pointerOf(referenceSpaceCount),
      null,
    ),
  );
  const referenceSpaceTypes = new Int32Array(referenceSpaceCount[0]);
  OpenXR.check(
    api.xrEnumerateReferenceSpaces(
      session,
      referenceSpaceTypes.length,
      OpenXR.pointerOf(referenceSpaceCount),
      OpenXR.pointerOf(referenceSpaceTypes),
    ),
  );
  console.log(
    "Reference spaces:",
    [...referenceSpaceTypes].map((value) => OpenXR.enumName(OpenXR.XrReferenceSpaceType, value)),
  );
  const referenceSpaceType =
    referenceSpaceTypes.includes(OpenXR.XrReferenceSpaceType.XR_REFERENCE_SPACE_TYPE_LOCAL)
      ? OpenXR.XrReferenceSpaceType.XR_REFERENCE_SPACE_TYPE_LOCAL
      : referenceSpaceTypes[0];
  const [referenceSpaceInfo, referenceSpaceOutput] = OpenXR.createStructBuffer(
    OpenXR.XrReferenceSpaceCreateInfoLayout,
    {
      referenceSpaceType,
      poseInReferenceSpace: identityPose,
    },
  ).withOutput<OpenXR.XrSpace>();
  OpenXR.check(
    api.xrCreateReferenceSpace(
      session,
      referenceSpaceInfo.pointer,
      referenceSpaceOutput.pointer,
    ),
  );
  referenceSpace = referenceSpaceOutput.read();
  if (referenceSpace === null) throw new Error("xrCreateReferenceSpace returned a null handle");

  const event = OpenXR.createStructBuffer(OpenXR.XrEventDataBufferLayout);
  const beginInfo = OpenXR.createStructBuffer(OpenXR.XrSessionBeginInfoLayout, {
    primaryViewConfigurationType: viewConfigurationType,
  });
  const waitInfo = OpenXR.createStructBuffer(OpenXR.XrFrameWaitInfoLayout);
  const frameState = OpenXR.createStructBuffer(OpenXR.XrFrameStateLayout);
  const frameBeginInfo = OpenXR.createStructBuffer(OpenXR.XrFrameBeginInfoLayout);
  const spaceLocation = OpenXR.createStructBuffer(OpenXR.XrSpaceLocationLayout);

  let frames = 0;
  let exitRequested = false;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    let stateChanged = false;
    while (true) {
      event.reset();
      const pollResult = api.xrPollEvent(instance, event.pointer);
      if (pollResult.code === OpenXR.XrResult.XR_EVENT_UNAVAILABLE) break;
      OpenXR.check(pollResult);
      const header = event.read();
      console.log("Event:", OpenXR.enumName(OpenXR.XrStructureType, header.type));
      if (header.type !== OpenXR.XrStructureType.XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED) continue;

      const changed = OpenXR.XrEventDataSessionStateChangedLayout.read(event.view);
      console.log("Session state:", OpenXR.enumName(OpenXR.XrSessionState, changed.state));
      stateChanged = true;
      if (changed.state === OpenXR.XrSessionState.XR_SESSION_STATE_READY && !sessionRunning) {
        OpenXR.check(
          api.xrBeginSession(session, beginInfo.pointer),
        );
        sessionRunning = true;
      } else if (
        changed.state === OpenXR.XrSessionState.XR_SESSION_STATE_STOPPING && sessionRunning
      ) {
        OpenXR.check(api.xrEndSession(session));
        sessionRunning = false;
      } else if (
        changed.state === OpenXR.XrSessionState.XR_SESSION_STATE_EXITING ||
        changed.state === OpenXR.XrSessionState.XR_SESSION_STATE_LOSS_PENDING
      ) {
        exitRequested = true;
      }
    }

    if (sessionRunning && frames < 3) {
      frameState.reset();
      OpenXR.check(
        api.xrWaitFrame(session, waitInfo.pointer, frameState.pointer),
      );
      OpenXR.check(api.xrBeginFrame(session, frameBeginInfo.pointer));
      const state = frameState.read();
      console.log("Frame state:", state);
      if (state.predictedDisplayTime !== 0n) {
        OpenXR.check(
          api.xrLocateSpace(
            referenceSpace,
            referenceSpace,
            state.predictedDisplayTime,
            spaceLocation.pointer,
          ),
        );
      } else {
        console.log("Skipping xrLocateSpace: runtime returned predictedDisplayTime=0");
      }
      const endInfo = OpenXR.createStructBuffer(OpenXR.XrFrameEndInfoLayout, {
        displayTime: state.predictedDisplayTime,
        environmentBlendMode,
      });
      OpenXR.check(api.xrEndFrame(session, endInfo.pointer));
      console.log(`Frame ${++frames}:`, { state, space: spaceLocation.read() });
    } else if (sessionRunning && !exitRequested) {
      OpenXR.check(api.xrRequestExitSession(session));
      exitRequested = true;
    }

    if (exitRequested && !sessionRunning) break;
    if (!stateChanged && !sessionRunning) await new Promise((resolve) => setTimeout(resolve, 10));
  }
} finally {
  if (referenceSpace !== null && instance !== null) {
    console.log(
      "xrDestroySpace:",
      OpenXR.resultName(api.xrDestroySpace(referenceSpace).code),
    );
  }
  if (session !== null && instance !== null) {
    console.log(
      "xrDestroySession:",
      OpenXR.resultName(api.xrDestroySession(session).code),
    );
  }
  if (instance !== null) {
    console.log(
      "xrDestroyInstance:",
      OpenXR.resultName(api.xrDestroyInstance(instance).code),
    );
  }
  loader.close();
}
