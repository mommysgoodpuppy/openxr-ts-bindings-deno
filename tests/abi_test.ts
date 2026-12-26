/**
 * Compares every generated struct layout with what the C compiler makes of the Khronos headers:
 * size, and the offset of each field. Skipped without a C compiler and OpenXR headers.
 * `OPENXR_INCLUDE` points at headers outside the default include path.
 */
import { SizedStruct } from "@denosaurs/byte-type";
import { assert, assertEquals } from "@std/assert";
import * as OpenXR from "../mod.ts";

const include = Deno.env.get("OPENXR_INCLUDE");
const CC = ["-x", "c", ...(include ? ["-I", include] : [])];

/** Every platform whose own headers are not needed to lay out its structs on this machine. */
const PRELUDE = `
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <time.h>
typedef struct _XDisplay Display; typedef void* GLXFBConfig; typedef unsigned long GLXDrawable;
typedef void* GLXContext;
typedef struct xcb_connection_t xcb_connection_t; typedef uint32_t xcb_glx_fbconfig_t;
typedef uint32_t xcb_visualid_t; typedef uint32_t xcb_glx_drawable_t; typedef uint32_t xcb_glx_context_t;
struct wl_display;
typedef void* EGLDisplay; typedef void* EGLConfig; typedef void* EGLContext;
typedef unsigned int EGLenum; typedef void (*(*PFNEGLGETPROCADDRESSPROC)(const char*))(void);
typedef struct VkInstance_T* VkInstance; typedef struct VkPhysicalDevice_T* VkPhysicalDevice;
typedef struct VkDevice_T* VkDevice; typedef uint64_t VkImage; typedef int VkResult; typedef int VkFormat;
typedef struct VkInstanceCreateInfo VkInstanceCreateInfo; typedef struct VkDeviceCreateInfo VkDeviceCreateInfo;
typedef struct VkAllocationCallbacks VkAllocationCallbacks;
typedef uint32_t VkImageCreateFlags; typedef uint32_t VkImageUsageFlags; typedef uint32_t VkFilter;
typedef uint32_t VkSamplerMipmapMode; typedef uint32_t VkSamplerAddressMode; typedef uint32_t VkComponentSwizzle;
typedef void (*(*PFN_vkGetInstanceProcAddr)(VkInstance, const char*))(void);
#define XR_USE_TIMESPEC
#define XR_USE_PLATFORM_XLIB
#define XR_USE_PLATFORM_XCB
#define XR_USE_PLATFORM_WAYLAND
#define XR_USE_PLATFORM_EGL
#define XR_USE_GRAPHICS_API_OPENGL
#define XR_USE_GRAPHICS_API_OPENGL_ES
#define XR_USE_GRAPHICS_API_VULKAN
#include <openxr/openxr.h>
#include <openxr/openxr_platform.h>
`;

async function compile(source: string, ...args: string[]): Promise<Deno.CommandOutput | null> {
  const file = await Deno.makeTempFile({ suffix: ".c" });
  try {
    await Deno.writeTextFile(file, source);
    return await new Deno.Command("cc", { args: [...CC, file, ...args], stderr: "piped" }).output();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  } finally {
    await Deno.remove(file);
  }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const probe = await compile(PRELUDE, "-E", "-P");
const missingHeaders = !probe?.success &&
  /No such file/.test(probe ? text(probe.stderr) : "No such file");

Deno.test({
  name: "every generated struct layout matches the C ABI",
  ignore: missingHeaders || Deno.build.os === "windows",
  async fn() {
    assert(probe!.success, text(probe!.stderr));
    const headers = text(probe!.stdout);
    const declared = new Set(
      [...headers.matchAll(/typedef struct (Xr\w+)\s*\{/g)].map((match) => match[1]),
    );
    const layouts = new Map<string, SizedStruct<any, any>>();
    for (const [key, value] of Object.entries(OpenXR)) {
      if (value instanceof SizedStruct && key.endsWith("Layout")) {
        const name = key.slice(0, -"Layout".length);
        if (declared.has(name)) layouts.set(name, value);
      }
    }
    assert(layouts.size > 600, `only ${layouts.size} structs were compared`);

    const lines: string[] = [];
    const expected: string[] = [];
    for (const [name, layout] of layouts) {
      lines.push(`printf("${name} %zu\\n", sizeof(${name}));`);
      expected.push(`${name} ${layout.byteSize}`);
      for (const [field, offset] of Object.entries(layout.getFieldOffsets())) {
        if (field.includes(".")) continue;
        lines.push(`printf("${name}.${field} %zu\\n", offsetof(${name}, ${field}));`);
        expected.push(`${name}.${field} ${offset}`);
      }
    }
    const binary = await Deno.makeTempFile();
    try {
      const built = await compile(`${PRELUDE}int main(void){${lines.join("\n")}}`, "-o", binary);
      assert(built!.success, text(built!.stderr).slice(0, 4000));
      const run = await new Deno.Command(binary).output();
      const actual = text(run.stdout).trim().split("\n");
      const wrong = expected.flatMap((line, i) =>
        line === actual[i] ? [] : [`${line} (C: ${actual[i]})`]
      );
      assertEquals(wrong, []);
      console.log(`${layouts.size} structs, ${expected.length} sizes and offsets`);
    } finally {
      await Deno.remove(binary);
    }
  },
});
