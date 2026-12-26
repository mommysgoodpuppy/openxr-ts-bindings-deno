/** Runtime support shared by the generated OpenXR bindings. */

import { type Options, SizedArrayType, SizedStruct, SizedType } from "@denosaurs/byte-type";

/** The only C primitive absent from byte-type: an aligned native pointer. */
class PointerType extends SizedType<Deno.PointerValue> {
  constructor() {
    super(8, 8);
  }

  readPacked(view: DataView, options: Options = { byteOffset: 0 }): Deno.PointerValue {
    this.rangeCheck(view.byteLength, options.byteOffset);
    const address = view.getBigUint64(options.byteOffset, true);
    this.incrementOffset(options);
    return address === 0n ? null : Deno.UnsafePointer.create(address);
  }

  writePacked(
    value: Deno.PointerValue,
    view: DataView,
    options: Options = { byteOffset: 0 },
  ): void {
    this.rangeCheck(view.byteLength, options.byteOffset);
    view.setBigUint64(
      options.byteOffset,
      value === null ? 0n : Deno.UnsafePointer.value(value),
      true,
    );
    this.incrementOffset(options);
  }
}

export const pointer: SizedType<Deno.PointerValue> = new PointerType();

/** Returns a typed native pointer to an FFI-compatible array or struct view. */
export function pointerOf<T>(value: ArrayBufferView<ArrayBuffer>): Deno.PointerValue<T> {
  return Deno.UnsafePointer.of(value) as Deno.PointerValue<T>;
}

/** Finds the symbolic name for a generated numeric enum value. */
export function enumName(
  values: Readonly<Record<string, number | bigint>>,
  value: number | bigint,
  fallback = String(value),
): string {
  return Object.entries(values).find(([, candidate]) => candidate === value)?.[0] ?? fallback;
}

type NativePointee<T> = T extends (infer Element)[] ? Element : T;

export class StructBuffer<T extends object> {
  readonly view: DataView;
  readonly pointer: Deno.PointerObject<NativePointee<T>>;

  constructor(readonly layout: SizedType<T>, readonly bytes: Uint8Array<ArrayBuffer>) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pointer = Deno.UnsafePointer.of<NativePointee<T>>(bytes);
    if (pointer === null) throw new Error("Could not obtain a pointer for the struct buffer");
    this.pointer = pointer;
  }

  read(): T {
    return this.layout.read(this.view);
  }

  write(value: T): this {
    this.layout.write(value, this.view);
    return this;
  }

  /** Clears reused output memory and reapplies registry-defined struct defaults. */
  reset(): this {
    this.bytes.fill(0);
    if (this.layout instanceof SizedStruct) {
      this.layout.writePartial(this.layout.defaults, this.view);
    } else if (this.layout instanceof SizedArrayType && this.layout.type instanceof SizedStruct) {
      const options: Options = { byteOffset: 0 };
      for (let index = 0; index < this.layout.length; index++) {
        this.layout.type.writePartial(this.layout.type.defaults, this.view, options);
      }
    }
    return this;
  }

  /** Pairs this struct allocation with pointer-sized output storage for the same call. */
  withOutput<Output extends Deno.PointerValue>(): [this, PointerOutput<Output>] {
    return [this, new PointerOutput<Output>()];
  }
}

export function createStructBuffer<T extends object>(
  layout: SizedType<T>,
  value?: NoInfer<T> | Partial<NoInfer<T>>,
): StructBuffer<T> {
  const result = new StructBuffer(layout, new Uint8Array(layout.byteSize));
  if (layout instanceof SizedStruct) {
    layout.writePartial({ ...layout.defaults, ...value } as Partial<T>, result.view);
  } else if (value !== undefined) {
    result.write(value as T);
  }
  return result;
}

/** Allocates a contiguous struct array and partially initializes every element. */
export function createStructArrayBuffer<T extends object>(
  layout: SizedStruct<any, T>,
  length: number,
  value: Partial<T> | ((index: number) => Partial<T>) = {},
): StructBuffer<T[]> {
  const arrayLayout = new SizedArrayType(layout, length);
  const result = new StructBuffer(arrayLayout, new Uint8Array(arrayLayout.byteSize));
  const options: Options = { byteOffset: 0 };
  for (let index = 0; index < length; index++) {
    const overrides = typeof value === "function" ? value(index) : value;
    layout.writePartial({ ...layout.defaults, ...overrides }, result.view, options);
  }
  return result;
}

/** Owns pointer-sized output storage for opaque handles returned through `T*`. */
export class PointerOutput<T extends Deno.PointerValue> {
  readonly storage = new BigUint64Array(1);
  readonly pointer = Deno.UnsafePointer.of(this.storage) as Deno.PointerValue<T>;

  read(): T {
    return (this.storage[0] === 0n ? null : Deno.UnsafePointer.create(this.storage[0])) as T;
  }
}

export function createPointerOutput<T extends Deno.PointerValue>(): PointerOutput<T> {
  return new PointerOutput<T>();
}

export function cString(value: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${value}\0`);
}

export function fixedCString(value: string, length: number): number[] {
  const encoded = cString(value);
  if (encoded.length > length) {
    throw new RangeError(
      `C string needs ${encoded.length} bytes but the field only holds ${length}`,
    );
  }
  const result = new Uint8Array(length);
  result.set(encoded);
  return Array.from(result);
}

/** Owns both the UTF-8 strings and the native char-pointer array passed to OpenXR. */
export class CStringArray {
  readonly strings: readonly Uint8Array<ArrayBuffer>[];
  readonly addresses: BigUint64Array<ArrayBuffer>;
  readonly pointer: Deno.PointerValue<number>;

  constructor(values: readonly string[]) {
    this.strings = values.map(cString);
    this.addresses = new BigUint64Array(
      this.strings.map((value) => {
        const pointer = Deno.UnsafePointer.of(value);
        if (pointer === null) throw new Error("Could not obtain a C string pointer");
        return Deno.UnsafePointer.value(pointer);
      }),
    );
    this.pointer = values.length === 0
      ? null
      : Deno.UnsafePointer.of(this.addresses) as Deno.PointerValue<number>;
  }
}

export function decodeCString(value: ArrayLike<number>): string {
  const bytes = Uint8Array.from(value);
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
}

export type CommandDefinition = {
  readonly parameters: readonly Deno.NativeType[];
  readonly result: Deno.NativeResultType;
};

const ENTRYPOINT_DEFINITION = {
  parameters: ["pointer", "pointer", "pointer"],
  result: "i32",
} as const;

export const XR_SUCCESS = 0;

export function defaultOpenXRLoaderPath(os: typeof Deno.build.os = Deno.build.os): string {
  switch (os) {
    case "windows":
      return "openxr_loader.dll";
    case "darwin":
      return "libopenxr_loader.dylib";
    default:
      return "libopenxr_loader.so.1";
  }
}

type Callable = {
  call(...args: any[]): any;
};

type Entrypoint = {
  call(
    instance: Deno.PointerValue,
    name: Deno.PointerValue,
    output: Deno.PointerValue,
  ): number;
  close(): void;
};

function openLoader(path: string | URL): Entrypoint {
  const library = Deno.dlopen(path, { xrGetInstanceProcAddr: ENTRYPOINT_DEFINITION });
  return {
    call: (instance, name, output) =>
      library.symbols.xrGetInstanceProcAddr(instance, name, output),
    close: () => library.close(),
  };
}

/** The loader's side of `xrNegotiateLoaderRuntimeInterface`, interface version 1. */
function openRuntime(path: string | URL): Entrypoint {
  const library = Deno.dlopen(path, {
    xrNegotiateLoaderRuntimeInterface: { parameters: ["pointer", "pointer"], result: "i32" },
  });
  // XrNegotiateLoaderInfo: type, struct version, size, interface min/max, API min/max.
  const info = new DataView(new ArrayBuffer(40));
  info.setInt32(0, 1, true);
  info.setUint32(4, 1, true);
  info.setBigUint64(8, 40n, true);
  info.setUint32(16, 1, true);
  info.setUint32(20, 1, true);
  info.setBigUint64(24, 1n << 48n, true);
  info.setBigUint64(32, (1n << 48n) | (0x3ffn << 32n) | 0xffffffffn, true);
  // XrNegotiateRuntimeRequest: type, struct version, size, interface, API, entry point.
  const request = new DataView(new ArrayBuffer(40));
  request.setInt32(0, 3, true);
  request.setUint32(4, 1, true);
  request.setBigUint64(8, 40n, true);
  const result = library.symbols.xrNegotiateLoaderRuntimeInterface(
    Deno.UnsafePointer.of(info),
    Deno.UnsafePointer.of(request),
  );
  const address = request.getBigUint64(32, true);
  if (result !== XR_SUCCESS || address === 0n) {
    library.close();
    throw new Error(`${path} refused the OpenXR loader interface (XrResult ${result})`);
  }
  const entrypoint = new Deno.UnsafeFnPointer(
    Deno.UnsafePointer.create(address) as Deno.PointerObject<any>,
    ENTRYPOINT_DEFINITION,
  );
  return {
    call: (instance, name, output) => entrypoint.call(instance, name, output),
    close: () => library.close(),
  };
}

/** Dynamic OpenXR dispatcher. Commands are resolved through xrGetInstanceProcAddr. */
export class OpenXRLoader<C extends Record<string, CommandDefinition>> {
  readonly #entrypoint: Entrypoint;
  readonly #cache = new Map<string, Callable>();

  constructor(
    readonly commands: C,
    path: string | URL = defaultOpenXRLoaderPath(),
    /**
     * `path` is a runtime's own library, the `library_path` of its manifest, for systems without
     * an OpenXR loader. No API layers are loaded then.
     */
    options: { runtime?: boolean } = {},
  ) {
    this.#entrypoint = options.runtime ? openRuntime(path) : openLoader(path);
  }

  getProcAddress(name: keyof C & string, instance: Deno.PointerValue = null): Deno.PointerObject {
    const encoded = cString(name);
    const output = new BigUint64Array(1);
    const result = this.#entrypoint.call(
      instance,
      Deno.UnsafePointer.of(encoded),
      Deno.UnsafePointer.of(output),
    );
    if (result !== XR_SUCCESS || output[0] === 0n) {
      throw new Error(`xrGetInstanceProcAddr(${name}) failed with XrResult ${result}`);
    }
    return Deno.UnsafePointer.create(output[0])!;
  }

  get<K extends keyof C & string>(
    name: K,
    instance: Deno.PointerValue = null,
  ): Deno.UnsafeFnPointer<C[K]> {
    const key = `${instance === null ? 0n : Deno.UnsafePointer.value(instance)}:${name}`;
    let fn = this.#cache.get(key);
    if (fn === undefined) {
      fn = new Deno.UnsafeFnPointer(
        this.getProcAddress(name, instance) as Deno.PointerObject<any>,
        this.commands[name] as Deno.ForeignFunction,
      );
      this.#cache.set(key, fn);
    }
    return fn as Deno.UnsafeFnPointer<C[K]>;
  }

  call<K extends keyof C & string>(
    name: K,
    instance: Deno.PointerValue,
    ...args: Parameters<Deno.UnsafeFnPointer<C[K]>["call"]>
  ): ReturnType<Deno.UnsafeFnPointer<C[K]>["call"]> {
    return (this.get(name, instance) as unknown as Callable).call(...args) as ReturnType<
      Deno.UnsafeFnPointer<C[K]>["call"]
    >;
  }

  /**
   * Like `call`, on a Deno blocking thread, for commands that wait (`xrWaitFrame`). The caller must
   * keep every pointed-to buffer referenced until the promise settles, and must not `close()` first.
   * Never use it for commands that touch the graphics context: that is current on one thread only.
   */
  callAsync<K extends keyof C & string>(
    name: K,
    instance: Deno.PointerValue,
    ...args: Parameters<Deno.UnsafeFnPointer<C[K]>["call"]>
  ): Promise<ReturnType<Deno.UnsafeFnPointer<C[K]>["call"]>> {
    const address = instance === null ? 0n : Deno.UnsafePointer.value(instance);
    const key = `${address}:${name}:async`;
    let fn = this.#cache.get(key);
    if (fn === undefined) {
      fn = new Deno.UnsafeFnPointer(
        this.getProcAddress(name, instance) as Deno.PointerObject<any>,
        { ...this.commands[name], nonblocking: true } as Deno.ForeignFunction,
      ) as unknown as Callable;
      this.#cache.set(key, fn);
    }
    return fn.call(...args);
  }

  close(): void {
    this.#cache.clear();
    this.#entrypoint.close();
  }
}
