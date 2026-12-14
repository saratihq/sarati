declare module "qrcode" {
  /** A symbol's modules, `size` by `size`, row by row: 1 for a dark one. */
  export interface QRCodeModules {
    size: number;
    data: Uint8Array;
  }

  /** An encoded QR code. */
  export interface QRCodeSymbol {
    modules: QRCodeModules;
    version: number;
  }

  /** Encode `text` at `errorCorrectionLevel`, in the smallest version that holds it. */
  export function create(text: string, options: { errorCorrectionLevel: "L" | "M" | "Q" | "H" }): QRCodeSymbol;
}
