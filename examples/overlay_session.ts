/**
 * An OpenXR overlay session (XR_EXTX_overlay) over whatever scene application is running: one
 * transparent stereo projection layer and one world-placed quad, drawn with OpenGL.
 * Linux only: it renders on a surfaceless EGL context, so it opens no window.
 *
 *   deno run --allow-ffi examples/overlay_session.ts [--frames N] [--scene]
 *
 * `--scene` creates an ordinary session instead, to stand in for the game underneath.
 */
import * as OpenXR from "../mod.ts";

const { check, createStructArrayBuffer, createStructBuffer, pointerOf, XrResult } = OpenXR;
const scene = Deno.args.includes("--scene");
const frameArg = Deno.args.indexOf("--frames");
const frameLimit = frameArg < 0 ? 120 : Number(Deno.args[frameArg + 1]);
const log = (...values: unknown[]) => console.log(scene ? "[scene]" : "[overlay]", ...values);

// -- An OpenGL context without a window ---------------------------------------------------------

const EGL = Deno.dlopen("libEGL.so.1", {
  eglGetProcAddress: { parameters: ["buffer"], result: "pointer" },
  eglGetPlatformDisplay: { parameters: ["u32", "pointer", "pointer"], result: "pointer" },
  eglInitialize: { parameters: ["pointer", "pointer", "pointer"], result: "u32" },
  eglBindAPI: { parameters: ["u32"], result: "u32" },
  eglChooseConfig: {
    parameters: ["pointer", "buffer", "buffer", "i32", "buffer"],
    result: "u32",
  },
  eglCreateContext: { parameters: ["pointer", "pointer", "pointer", "buffer"], result: "pointer" },
  eglMakeCurrent: { parameters: ["pointer", "pointer", "pointer", "pointer"], result: "u32" },
  eglGetError: { parameters: [], result: "u32" },
}).symbols;
const GL = Deno.dlopen("libOpenGL.so.0", {
  glGenFramebuffers: { parameters: ["i32", "buffer"], result: "void" },
  glBindFramebuffer: { parameters: ["u32", "u32"], result: "void" },
  glFramebufferTexture2D: { parameters: ["u32", "u32", "u32", "u32", "i32"], result: "void" },
  glCheckFramebufferStatus: { parameters: ["u32"], result: "u32" },
  glEnable: { parameters: ["u32"], result: "void" },
  glDisable: { parameters: ["u32"], result: "void" },
  glScissor: { parameters: ["i32", "i32", "i32", "i32"], result: "void" },
  glClearColor: { parameters: ["f32", "f32", "f32", "f32"], result: "void" },
  glClear: { parameters: ["u32"], result: "void" },
  glGetError: { parameters: [], result: "u32" },
}).symbols;

const EGL_PLATFORM_SURFACELESS_MESA = 0x31DD, EGL_OPENGL_API = 0x30A2, EGL_NONE = 0x3038;
const GL_FRAMEBUFFER = 0x8D40, GL_COLOR_ATTACHMENT0 = 0x8CE0, GL_TEXTURE_2D = 0x0DE1;
const GL_FRAMEBUFFER_COMPLETE = 0x8CD5, GL_SCISSOR_TEST = 0x0C11, GL_COLOR_BUFFER_BIT = 0x4000;
const GL_SRGB8_ALPHA8 = 0x8C43n, GL_RGBA8 = 0x8058n;

function eglCheck(ok: unknown, operation: string) {
  if (!ok) throw new Error(`${operation} failed: 0x${EGL.eglGetError().toString(16)}`);
}
const display = EGL.eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA, null, null);
eglCheck(display && EGL.eglInitialize(display, null, null), "eglInitialize");
eglCheck(EGL.eglBindAPI(EGL_OPENGL_API), "eglBindAPI");
const configOut = new BigUint64Array(1);
// EGL_SURFACE_TYPE 0 (no surface needed), EGL_RENDERABLE_TYPE EGL_OPENGL_BIT
const configAttributes = new Int32Array([0x3033, 0, 0x3040, 0x0008, EGL_NONE]);
eglCheck(
  EGL.eglChooseConfig(display, configAttributes, configOut, 1, new Int32Array(1)),
  "eglChooseConfig",
);
const config = Deno.UnsafePointer.create(configOut[0]);
// EGL_CONTEXT_MAJOR_VERSION 4, EGL_CONTEXT_MINOR_VERSION 5
const context = EGL.eglCreateContext(
  display,
  config,
  null,
  new Int32Array([0x3098, 4, 0x30FB, 5, EGL_NONE]),
);
eglCheck(context, "eglCreateContext");
eglCheck(EGL.eglMakeCurrent(display, null, null, context), "eglMakeCurrent");

// -- Instance and session -------------------------------------------------------------------------

let api = new OpenXR.OpenXRApi(new OpenXR.OpenXRLoader(OpenXR.commandDefinitions));
const wanted = [
  OpenXR.XR_KHR_OPENGL_ENABLE_EXTENSION_NAME,
  OpenXR.XR_MNDX_EGL_ENABLE_EXTENSION_NAME,
  ...(scene ? [] : [OpenXR.XR_EXTX_OVERLAY_EXTENSION_NAME]),
];
const count = new Uint32Array(1);
check(api.xrEnumerateInstanceExtensionProperties(null, 0, pointerOf(count), null));
const properties = createStructArrayBuffer(OpenXR.XrExtensionPropertiesLayout, count[0]);
check(
  api.xrEnumerateInstanceExtensionProperties(
    null,
    count[0],
    pointerOf(count),
    properties.pointer,
  ),
);
const available = new Set(
  properties.read().map((property) => OpenXR.decodeCString(property.extensionName)),
);
const missing = wanted.filter((name) => !available.has(name));
if (missing.length) throw new Error(`The active OpenXR runtime lacks ${missing.join(", ")}`);

const names = new OpenXR.CStringArray(wanted);
const [instanceInfo, instanceOut] = createStructBuffer(OpenXR.XrInstanceCreateInfoLayout, {
  applicationInfo: {
    applicationName: OpenXR.fixedCString(
      scene ? "Deno scene example" : "Deno overlay example",
      OpenXR.XR_MAX_APPLICATION_NAME_SIZE,
    ),
    applicationVersion: 1,
    engineName: OpenXR.fixedCString("openxr-ts-bindings-deno", OpenXR.XR_MAX_ENGINE_NAME_SIZE),
    engineVersion: 1,
    apiVersion: OpenXR.makeVersion(1, 0, 0),
  },
  enabledExtensionCount: wanted.length,
  enabledExtensionNames: names.pointer,
}).withOutput<OpenXR.XrInstance>();
check(api.xrCreateInstance(instanceInfo.pointer, instanceOut.pointer));
const instance = instanceOut.read();
api = api.forInstance(instance);

const runtime = createStructBuffer(OpenXR.XrInstancePropertiesLayout);
check(api.xrGetInstanceProperties(instance, runtime.pointer));
log("runtime:", OpenXR.decodeCString(runtime.read().runtimeName));

const systemInfo = createStructBuffer(OpenXR.XrSystemGetInfoLayout, {
  formFactor: OpenXR.XrFormFactor.XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY,
});
const systemOut = new BigUint64Array(1);
check(api.xrGetSystem(instance, systemInfo.pointer, pointerOf(systemOut)));
const systemId = systemOut[0];
const stereo = OpenXR.XrViewConfigurationType.XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
const viewSizes = createStructArrayBuffer(OpenXR.XrViewConfigurationViewLayout, 2);
check(
  api.xrEnumerateViewConfigurationViews(
    instance,
    systemId,
    stereo,
    2,
    pointerOf(count),
    viewSizes.pointer,
  ),
);
const requirements = createStructBuffer(OpenXR.XrGraphicsRequirementsOpenGLKHRLayout);
check(api.xrGetOpenGLGraphicsRequirementsKHR(instance, systemId, requirements.pointer));

const overlayInfo = createStructBuffer(OpenXR.XrSessionCreateInfoOverlayEXTXLayout, {
  sessionLayersPlacement: 1,
});
const binding = createStructBuffer(OpenXR.XrGraphicsBindingEGLMNDXLayout, {
  next: scene ? null : overlayInfo.pointer,
  getProcAddress: EGL.eglGetProcAddress(OpenXR.cString("eglGetProcAddress")),
  display,
  config,
  context,
});
const [sessionInfo, sessionOut] = createStructBuffer(OpenXR.XrSessionCreateInfoLayout, {
  next: binding.pointer,
  systemId,
}).withOutput<OpenXR.XrSession>();
check(api.xrCreateSession(instance, sessionInfo.pointer, sessionOut.pointer));
const session = sessionOut.read();

const identity = { orientation: { x: 0, y: 0, z: 0, w: 1 }, position: { x: 0, y: 0, z: 0 } };
const [spaceInfo, spaceOut] = createStructBuffer(OpenXR.XrReferenceSpaceCreateInfoLayout, {
  referenceSpaceType: OpenXR.XrReferenceSpaceType.XR_REFERENCE_SPACE_TYPE_LOCAL,
  poseInReferenceSpace: identity,
}).withOutput<OpenXR.XrSpace>();
check(api.xrCreateReferenceSpace(session, spaceInfo.pointer, spaceOut.pointer));
const space = spaceOut.read();

// -- Swapchains -------------------------------------------------------------------------------------

check(api.xrEnumerateSwapchainFormats(session, 0, pointerOf(count), null));
const formats = new BigInt64Array(count[0]);
check(
  api.xrEnumerateSwapchainFormats(session, formats.length, pointerOf(count), pointerOf(formats)),
);
const format = [GL_SRGB8_ALPHA8, GL_RGBA8].find((candidate) => formats.includes(candidate));
if (format === undefined) throw new Error("No RGBA8 swapchain format");

const framebuffer = new Uint32Array(1);
GL.glGenFramebuffers(1, framebuffer);
GL.glBindFramebuffer(GL_FRAMEBUFFER, framebuffer[0]);

class Swapchain {
  readonly handle: OpenXR.XrSwapchain;
  readonly textures: number[];
  readonly #index = new Uint32Array(1);
  readonly #acquire = createStructBuffer(OpenXR.XrSwapchainImageAcquireInfoLayout);
  readonly #wait = createStructBuffer(OpenXR.XrSwapchainImageWaitInfoLayout, {
    timeout: OpenXR.XR_INFINITE_DURATION,
  });
  readonly #release = createStructBuffer(OpenXR.XrSwapchainImageReleaseInfoLayout);

  constructor(readonly width: number, readonly height: number) {
    const usage = OpenXR.XrSwapchainUsageFlagBits;
    const [info, out] = createStructBuffer(OpenXR.XrSwapchainCreateInfoLayout, {
      usageFlags: usage.XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT |
        usage.XR_SWAPCHAIN_USAGE_SAMPLED_BIT,
      format,
      sampleCount: 1,
      width,
      height,
      faceCount: 1,
      arraySize: 1,
      mipCount: 1,
    }).withOutput<OpenXR.XrSwapchain>();
    check(api.xrCreateSwapchain(session, info.pointer, out.pointer));
    this.handle = out.read();
    check(api.xrEnumerateSwapchainImages(this.handle, 0, pointerOf(count), null));
    const images = createStructArrayBuffer(OpenXR.XrSwapchainImageOpenGLKHRLayout, count[0]);
    const base = Deno.UnsafePointer.create<OpenXR.XrSwapchainImageBaseHeader>(
      Deno.UnsafePointer.value(images.pointer),
    );
    check(api.xrEnumerateSwapchainImages(this.handle, count[0], pointerOf(count), base));
    this.textures = images.read().map((image) => image.image);
  }

  /** Clears the next image, with a solid centre square when a second colour is given. */
  draw(clear: number[], square?: number[]) {
    check(
      api.xrAcquireSwapchainImage(this.handle, this.#acquire.pointer, pointerOf(this.#index)),
    );
    check(api.xrWaitSwapchainImage(this.handle, this.#wait.pointer));
    GL.glFramebufferTexture2D(
      GL_FRAMEBUFFER,
      GL_COLOR_ATTACHMENT0,
      GL_TEXTURE_2D,
      this.textures[this.#index[0]],
      0,
    );
    const status = GL.glCheckFramebufferStatus(GL_FRAMEBUFFER);
    if (status !== GL_FRAMEBUFFER_COMPLETE) throw new Error(`Framebuffer 0x${status.toString(16)}`);
    const [r, g, b, a] = clear;
    GL.glClearColor(r, g, b, a);
    GL.glClear(GL_COLOR_BUFFER_BIT);
    if (square) {
      const [w, h] = [this.width >> 2, this.height >> 2];
      GL.glEnable(GL_SCISSOR_TEST);
      GL.glScissor((this.width - w) >> 1, (this.height - h) >> 1, w, h);
      GL.glClearColor(square[0], square[1], square[2], square[3]);
      GL.glClear(GL_COLOR_BUFFER_BIT);
      GL.glDisable(GL_SCISSOR_TEST);
    }
    const error = GL.glGetError();
    if (error) throw new Error(`GL error 0x${error.toString(16)}`);
    check(api.xrReleaseSwapchainImage(this.handle, this.#release.pointer));
  }

  get subImage(): OpenXR.XrSwapchainSubImage {
    return {
      swapchain: this.handle,
      imageRect: {
        offset: { x: 0, y: 0 },
        extent: { width: this.width, height: this.height },
      },
      imageArrayIndex: 0,
    };
  }
}

const eyes = viewSizes.read().map((view) =>
  new Swapchain(view.recommendedImageRectWidth, view.recommendedImageRectHeight)
);
const panel = new Swapchain(512, 256);
log(
  "eyes:",
  eyes.map((eye) => `${eye.width}x${eye.height}`),
  "format:",
  `0x${format.toString(16)}`,
);

// -- Frame loop --------------------------------------------------------------------------------------

const event = createStructBuffer(OpenXR.XrEventDataBufferLayout);
const beginSession = createStructBuffer(OpenXR.XrSessionBeginInfoLayout, {
  primaryViewConfigurationType: stereo,
});
const waitInfo = createStructBuffer(OpenXR.XrFrameWaitInfoLayout);
const frameState = createStructBuffer(OpenXR.XrFrameStateLayout);
const beginFrame = createStructBuffer(OpenXR.XrFrameBeginInfoLayout);
const views = createStructArrayBuffer(OpenXR.XrViewLayout, 2);
const viewState = createStructBuffer(OpenXR.XrViewStateLayout);
const flags = OpenXR.XrCompositionLayerFlagBits;

let running = false, exiting = false, done = false, frames = 0;
let waitedMs = 0, timerTicks = 0;
const timer = setInterval(() => timerTicks++, 1);

while (!done) {
  while (true) {
    event.reset();
    const poll = api.xrPollEvent(instance, event.pointer);
    if (poll.code === XrResult.XR_EVENT_UNAVAILABLE) break;
    check(poll);
    const { type } = event.read();
    if (type === OpenXR.XrStructureType.XR_TYPE_EVENT_DATA_MAIN_SESSION_VISIBILITY_CHANGED_EXTX) {
      const { visible } = OpenXR.XrEventDataMainSessionVisibilityChangedEXTXLayout.read(event.view);
      log("main session visible:", Boolean(visible));
    }
    if (type !== OpenXR.XrStructureType.XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED) continue;
    const { state } = OpenXR.XrEventDataSessionStateChangedLayout.read(event.view);
    log("state:", OpenXR.enumName(OpenXR.XrSessionState, state));
    if (state === OpenXR.XrSessionState.XR_SESSION_STATE_READY) {
      check(api.xrBeginSession(session, beginSession.pointer));
      running = true;
    } else if (state === OpenXR.XrSessionState.XR_SESSION_STATE_STOPPING) {
      check(api.xrEndSession(session));
      running = false;
    } else if (
      state === OpenXR.XrSessionState.XR_SESSION_STATE_EXITING ||
      state === OpenXR.XrSessionState.XR_SESSION_STATE_LOSS_PENDING
    ) done = true;
  }
  if (!running) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    continue;
  }

  const waitStart = performance.now();
  frameState.reset();
  check(await api.xrWaitFrameAsync(session, waitInfo.pointer, frameState.pointer));
  waitedMs += performance.now() - waitStart;
  check(api.xrBeginFrame(session, beginFrame.pointer));
  const { predictedDisplayTime, shouldRender } = frameState.read();

  const locate = createStructBuffer(OpenXR.XrViewLocateInfoLayout, {
    viewConfigurationType: stereo,
    displayTime: predictedDisplayTime,
    space,
  });
  check(
    api.xrLocateViews(
      session,
      locate.pointer,
      viewState.pointer,
      2,
      pointerOf(count),
      views.pointer,
    ),
  );
  const located = views.read();

  let layers = new BigUint64Array(0);
  // Referenced until xrEndFrame returns: the layer list only holds their addresses.
  const keepAlive: unknown[] = [];
  if (shouldRender) {
    // Premultiplied alpha, the OpenXR default: transparent everywhere but the square.
    for (const eye of eyes) eye.draw(scene ? [0, 0, 0.3, 1] : [0, 0, 0, 0], [0.5, 0, 0, 0.5]);
    const projectionViews = createStructArrayBuffer(
      OpenXR.XrCompositionLayerProjectionViewLayout,
      2,
      (index) => ({
        pose: located[index].pose,
        fov: located[index].fov,
        subImage: eyes[index].subImage,
      }),
    );
    const projection = createStructBuffer(OpenXR.XrCompositionLayerProjectionLayout, {
      layerFlags: scene ? 0n : flags.XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT,
      space,
      viewCount: 2,
      views: projectionViews.pointer,
    });
    panel.draw([0, 0.6, 0.2, 1]);
    const quad = createStructBuffer(OpenXR.XrCompositionLayerQuadLayout, {
      layerFlags: flags.XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT,
      space,
      eyeVisibility: OpenXR.XrEyeVisibility.XR_EYE_VISIBILITY_BOTH,
      subImage: panel.subImage,
      pose: { ...identity, position: { x: 0, y: 0, z: -1.5 } },
      size: { width: 1, height: 0.5 },
    });
    keepAlive.push(projectionViews, projection, quad);
    layers = new BigUint64Array(
      (scene ? [projection] : [projection, quad]).map((layer) =>
        Deno.UnsafePointer.value(layer.pointer)
      ),
    );
  }
  const endFrame = createStructBuffer(OpenXR.XrFrameEndInfoLayout, {
    displayTime: predictedDisplayTime,
    environmentBlendMode: OpenXR.XrEnvironmentBlendMode.XR_ENVIRONMENT_BLEND_MODE_OPAQUE,
    layerCount: layers.length,
    layers: layers.length ? pointerOf(layers) : null,
  });
  check(api.xrEndFrame(session, endFrame.pointer));
  if (++frames === 1) log("first frame:", { layers: layers.length, fov: located[0].fov });
  if (keepAlive.length && frames >= frameLimit && !exiting) {
    exiting = true;
    check(api.xrRequestExitSession(session));
  }
}
clearInterval(timer);
log(
  `${frames} frames, ${(waitedMs / frames).toFixed(1)} ms average xrWaitFrame,`,
  `${timerTicks} timer callbacks ran meanwhile`,
);

for (const swapchain of [...eyes, panel]) check(api.xrDestroySwapchain(swapchain.handle));
check(api.xrDestroySpace(space));
check(api.xrDestroySession(session));
check(api.xrDestroyInstance(instance));
log("clean exit");
