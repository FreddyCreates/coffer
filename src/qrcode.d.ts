// Declaration for the vendored QR generator (src/qrcode.js —
// kazuhikoarase qrcode-generator, MIT; the same vendored copy
// Sendapay's pay pages ship).
declare const qrcode: (typeNumber: number, errorCorrectionLevel: string) => {
  addData(data: string, mode?: string): void;
  make(): void;
  isDark(row: number, col: number): boolean;
  getModuleCount(): number;
  createSvgTag(cellSize?: number, margin?: number, alt?: string, title?: string): string;
};
export default qrcode;
