declare module 'heic-decode' {
  export interface DecodedHeic {
    width: number;
    height: number;
    /** RGBA8 pixels. */
    data: Uint8ClampedArray;
  }
  /** Decode the first image of a HEIC/HEIF buffer to RGBA. */
  function decode(opts: { buffer: ArrayBuffer | Uint8Array }): Promise<DecodedHeic>;
  export default decode;
}
