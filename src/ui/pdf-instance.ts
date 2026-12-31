// SPDX-License-Identifier: MPL-2.0
// Pin variable TrueType faces before subsetting. A PDF reader otherwise draws
// the font's default instance, even when the designer selected another weight.
interface Subsetter {
  memory: WebAssembly.Memory;
  malloc(size: number): number;
  free(ptr: number): void;
  hb_blob_create(ptr: number, length: number, mode: number, data: number, release: number): number;
  hb_blob_get_length(blob: number): number;
  hb_blob_get_data(blob: number, size: number): number;
  hb_blob_destroy(blob: number): void;
  hb_face_create(blob: number, index: number): number;
  hb_face_destroy(face: number): void;
  hb_face_reference_blob(face: number): number;
  hb_subset_input_create_or_fail(): number;
  hb_subset_input_keep_everything(input: number): void;
  hb_subset_input_pin_all_axes_to_default(input: number, face: number): number;
  hb_subset_input_pin_axis_location(input: number, face: number, tag: number, value: number): number;
  hb_subset_input_destroy(input: number): void;
  hb_subset_or_fail(face: number, input: number): number;
}

let compiled: Promise<WebAssembly.Module> | undefined;
async function loadSubsetter(): Promise<WebAssembly.Module> {
  const url = new URL('../../node_modules/harfbuzzjs/dist/harfbuzz-subset.wasm', import.meta.url);
  const response = await fetch(url);
  if (!response.ok) throw new Error('Cannot load the variable font converter.');
  return WebAssembly.compile(await response.arrayBuffer());
}

export async function staticInstance(bytes: Uint8Array, variations: string[]): Promise<Uint8Array> {
  compiled ??= loadSubsetter().catch(e => { compiled = undefined; throw e; });
  const wasm = (await WebAssembly.instantiate(await compiled)).exports as unknown as Subsetter;
  const ptr = wasm.malloc(bytes.length);
  if (!ptr) throw new Error('Cannot allocate the variable font.');
  let blob = 0, face = 0, input = 0, result = 0, data = 0;
  try {
    new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
    // HB_MEMORY_MODE_READONLY. The allocation lives until both faces are gone.
    blob = wasm.hb_blob_create(ptr, bytes.length, 1, 0, 0);
    face = wasm.hb_face_create(blob, 0);
    input = wasm.hb_subset_input_create_or_fail();
    if (!input) throw new Error('Cannot initialise font conversion.');
    wasm.hb_subset_input_keep_everything(input);
    if (!wasm.hb_subset_input_pin_all_axes_to_default(input, face)) throw new Error('Cannot read font axes.');
    for (const setting of variations) {
      const [axis, raw] = setting.split('=');
      if (axis?.length !== 4 || !Number.isFinite(Number(raw))) throw new Error('Unsupported font axis.');
      const tag = Array.from(axis).reduce((n, c) => (n << 8) | c.charCodeAt(0), 0);
      if (!wasm.hb_subset_input_pin_axis_location(input, face, tag, Number(raw))) throw new Error('Cannot apply ' + setting);
    }
    result = wasm.hb_subset_or_fail(face, input);
    if (!result) throw new Error('Cannot fix the selected weight.');
    data = wasm.hb_face_reference_blob(result);
    const size = wasm.hb_blob_get_length(data);
    const start = wasm.hb_blob_get_data(data, 0);
    if (!size || !start) throw new Error('Cannot read the selected weight.');
    return new Uint8Array(wasm.memory.buffer, start, size).slice();
  } finally {
    if (data) wasm.hb_blob_destroy(data);
    if (result) wasm.hb_face_destroy(result);
    if (input) wasm.hb_subset_input_destroy(input);
    if (face) wasm.hb_face_destroy(face);
    if (blob) wasm.hb_blob_destroy(blob);
    wasm.free(ptr);
  }
}
